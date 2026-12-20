// Stage 03 · Pruebas (`validation`): deterministic diff verification + local checks.
// Incremento B will add `cleanup` (deslop), `verify-diff-2`, `draft-pr`, and `wait-ci`.
import { execFileSync } from "node:child_process";
import { appendEventOnce, writeArtifact } from "../../shared/telemetry.ts";
import { runChecks } from "./checks.ts";
import { computeWorkspaceFingerprint, verifyDiff } from "./verify-diff.ts";

export function defineValidationWorkflow(ctx) {
  const { T3, Effect, schemas } = ctx;
  const { workflow, step, stop, title, tags } = T3;

  return workflow(
    "validation",
    {
      version: 1,
      payload: schemas.ValidationPayloadSchema,
      returns: schemas.ValidationResultSchema,
    },
    Effect.fn(function* (payload, run) {
      const { politica, implementation } = payload;
      const rootRunId = payload.rootRunId || run.id;
      const ticket = politica.taskId || politica.branch;
      yield* title(`Pruebas [local]: ${ticket}`);
      yield* tags(["factory", "validation", `R${politica.riskLevel}`]);

      // 3a. Verify real git diff against closed scope, compute fingerprint, and capture complete patch (incl. untracked) inside the step (replay-safe)
      const diff = yield* step(
        "verify-diff",
        { returns: schemas.DiffResultSchema },
        Effect.sync(() => {
          const result = verifyDiff(implementation.checkout, politica, implementation.worker);
          writeArtifact(rootRunId, "diff.json", result);
          let patch = execFileSync(
            "git",
            ["diff", "--binary", implementation.checkout.baseSha, "--"],
            {
              cwd: implementation.checkout.path,
              encoding: "utf8",
              timeout: 15000,
              maxBuffer: 20 * 1024 * 1024,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          for (const rel of result.untrackedPaths || []) {
            try {
              execFileSync(
                "git",
                ["diff", "--no-index", "--binary", "--", "/dev/null", rel],
                {
                  cwd: implementation.checkout.path,
                  encoding: "utf8",
                  timeout: 15000,
                  maxBuffer: 20 * 1024 * 1024,
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
            } catch (err) {
              // `git diff --no-index` exits 1 when files differ (expected for new files)
              if (err?.status === 1 && typeof err.stdout === "string") {
                patch += (patch && !patch.endsWith("\n") ? "\n" : "") + err.stdout;
              } else {
                result.warnings.push(`No se pudo incluir "${rel}" en changes.patch: ${err?.message || err}`);
              }
            }
          }
          if (patch) writeArtifact(rootRunId, "changes.patch", patch);
          else if (result.changedPaths.length > 0) {
            result.warnings.push("changes.patch quedó vacío pese a haber archivos modificados.");
          }
          writeArtifact(rootRunId, "diff.json", result);
          appendEventOnce(rootRunId, `${run.id}:validation.diff`, "validation.diff", {
            ok: result.ok,
            changedPaths: result.changedPaths,
            violations: result.violations.length,
            warnings: result.warnings.length,
            negativeTestStatus: result.negativeTestStatus,
            fingerprint: result.fingerprint.slice(0, 16),
          });
          return result;
        }),
      );
      if (!diff.ok) {
        return yield* stop(`verify-diff falló: ${diff.violations.join(" | ")}`);
      }

      // 3b. Run required policy checks asynchronously with bounded tails
      const checks = yield* step(
        "checks",
        { returns: schemas.ChecksResultSchema },
        Effect.promise(() =>
          runChecks(implementation.checkout.path, politica, { rootRunId }),
        ),
      );
      yield* Effect.sync(() => {
        appendEventOnce(rootRunId, `${run.id}:validation.checks`, "validation.checks", {
          ok: checks.ok,
          commands: checks.results.map((r) => ({
            command: r.command,
            ok: r.ok,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            durationMs: r.durationMs,
          })),
        });
      });
      if (!checks.ok) {
        const failed = checks.results.find((r) => !r.ok);
        return yield* stop(
          `Check falló (${failed?.command || "desconocido"}): ${failed?.timedOut ? "timeout" : `exit ${failed?.exitCode}`}`,
        );
      }

      // Re-enumerate untracked files & verify tree was not mutated unexpectedly during checks
      const fingerprintAfter = yield* step(
        "fingerprint-after",
        { returns: ctx.Schema.String },
        Effect.sync(() => {
          const currentUntracked = execFileSync(
            "git",
            ["ls-files", "--others", "--exclude-standard", "-z"],
            { cwd: implementation.checkout.path, timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
          )
            .toString("utf8")
            .split("\0")
            .filter((s) => s.length > 0);
          return computeWorkspaceFingerprint(
            implementation.checkout.path,
            implementation.checkout.baseSha,
            currentUntracked,
          );
        }),
      );
      if (fingerprintAfter !== diff.fingerprint) {
        return yield* stop("El árbol de trabajo cambió durante la ejecución de los checks.");
      }

      return {
        status: "local_validation_passed",
        diff,
        checks,
        fingerprintAfter,
      };
    }),
  );
}
