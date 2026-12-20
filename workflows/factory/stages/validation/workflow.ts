// Stage 03 · Pruebas (`validation`): deterministic diff verification + local checks.
import { gitBuf, gitTry, listUntrackedPaths } from "../../shared/git.ts";
import { appendEventOnce, scopedArtifactPath, writeArtifact } from "../../shared/telemetry.ts";
import { runChecks } from "./checks.ts";
import { computeWorkspaceFingerprint, verifyDiff } from "./verify-diff.ts";

// Pure, testable review-patch builder including both tracked changes and untracked new files.
export function capturePatch(worktreePath, diffBase, untrackedPaths = []) {
  const warnings = [];
  let patch = gitBuf(worktreePath, ["diff", "--binary", diffBase, "--"], 15000, 20 * 1024 * 1024).toString("utf8");
  for (const rel of untrackedPaths) {
    const res = gitTry(
      worktreePath,
      ["diff", "--no-index", "--binary", "--", "/dev/null", rel],
      15000,
      20 * 1024 * 1024,
    );
    // `git diff --no-index` exits 1 when files differ (expected for new files)
    if (!res.ok && res.status === 1 && res.stdout) {
      patch += (patch && !patch.endsWith("\n") ? "\n" : "") + res.stdout;
    } else if (!res.ok) {
      warnings.push(`No se pudo incluir "${rel}" en changes.patch: ${res.stderr}`);
    }
  }
  return { patch, warnings };
}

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
      const iteration = payload.iteration ?? 1;
      const diffBase = payload.diffBase || implementation.checkout.baseSha;
      const expectedHead = payload.expectedHead === undefined ? implementation.checkout.baseSha : payload.expectedHead;
      const ticket = politica.taskId || politica.branch;
      yield* title(`Pruebas [local]: ${ticket}${iteration > 1 ? ` (iter ${iteration})` : ""}`);
      yield* tags(["factory", "validation", `R${politica.riskLevel}`]);

      // 3a. Verify real git diff against closed scope, compute fingerprint, and capture complete patch (incl. untracked)
      const diff = yield* step(
        "verify-diff",
        { returns: schemas.DiffResultSchema },
        Effect.sync(() => {
          const result = verifyDiff(implementation.checkout, politica, implementation.worker, {
            diffBase,
            expectedHead,
          });
          const { patch, warnings: patchWarnings } = capturePatch(
            implementation.checkout.path,
            diffBase,
            result.untrackedPaths,
          );
          result.warnings.push(...patchWarnings);
          if (patch) {
            writeArtifact(rootRunId, scopedArtifactPath("changes.patch", { iteration }), patch);
          } else if (result.changedPaths.length > 0) {
            result.warnings.push("changes.patch quedó vacío pese a haber archivos modificados.");
          }
          writeArtifact(rootRunId, scopedArtifactPath("diff.json", { iteration }), result);
          appendEventOnce(rootRunId, `${run.id}:validation.diff`, "validation.diff", {
            iteration,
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
          runChecks(implementation.checkout.path, politica, {
            rootRunId,
            iteration,
            baseSha: implementation.checkout.baseSha,
          }),
        ),
      );
      yield* Effect.sync(() => {
        appendEventOnce(rootRunId, `${run.id}:validation.checks`, "validation.checks", {
          iteration,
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
      const fpCheck = yield* step(
        "fingerprint-after",
        {
          returns: ctx.Schema.Struct({
            ok: ctx.Schema.Boolean,
            fingerprint: ctx.Schema.String,
            expected: ctx.Schema.String,
          }),
        },
        Effect.sync(() => {
          const fingerprint = computeWorkspaceFingerprint(
            implementation.checkout.path,
            diffBase,
            listUntrackedPaths(implementation.checkout.path),
          );
          return {
            ok: fingerprint === diff.fingerprint,
            fingerprint,
            expected: diff.fingerprint,
          };
        }),
      );
      if (!fpCheck.ok) {
        return yield* stop("El árbol de trabajo cambió durante la ejecución de los checks.");
      }

      return {
        status: "local_validation_passed",
        diff,
        checks,
        fingerprintAfter: fpCheck.fingerprint,
      };
    }),
  );
}
