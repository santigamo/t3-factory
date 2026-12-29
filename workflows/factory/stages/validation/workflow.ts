// Stage 03 · Pruebas (`validation`): deterministic diff verification + local checks.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { git, gitBuf, gitTry, listUntrackedPaths } from "../../shared/git.ts";
import { readRunJson } from "../../shared/final.ts";
import { getWorktreesRoot } from "../../shared/paths.ts";
import { appendEventOnce, keepArtifact, scopedArtifactPath, updateManifest, writeArtifact } from "../../shared/telemetry.ts";
import { evaluateCi, readPr, requiredChecksOf } from "./ci.ts";
import { failureOf, runChecks } from "./checks.ts";
import { buildCleanupPrompt, cleanedFiles, cleanupProblem, planCleanup, settleIndex, restorePhoto } from "./cleanup.ts";
import { checkProtection } from "./protection.ts";
import { assertSamePr, bodyHash, buildPrBody, changedSince, commitVerifiedChange, ensureDraftPr, ghRunner, publishedTextFindings, pushBranch, refreshPrBody, remoteBranchSha } from "./publish.ts";
import { publishableText } from "../../shared/delivery.ts";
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

// T3 finds the project by its absolute workspace root.
export function projectPath(p) {
  const raw = String(p || "");
  return resolve(raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw).replace(/\/+$/, "") || "/";
}

// Rounds of "wait for CI, then read it": a round ends early when only some checks exist yet.
export const CI_MAX_ROUNDS = 6;

export function ciStopReason(ci, pr) {
  const where = pr?.prUrl ? ` (${pr.prUrl})` : "";
  if (ci.verdict === "failing") return `CI en rojo${where}: ${ci.failing.map((c) => c.name).join(", ")}`;
  if (ci.verdict === "closed") return `El PR se cerró o se fusionó mientras esperaba la CI${where}.`;
  if (ci.verdict === "moved") return `Alguien empujó otro commit a la rama mientras esperaba la CI${where}.`;
  if (ci.verdict === "timeout" || ci.verdict === "pending") {
    const left = ci.missing.length ? `; sin aparecer: ${ci.missing.join(", ")}` : "";
    return `La CI no terminó a tiempo${where}${left}.`;
  }
  return null;
}

// Compact copy for final.json, which cannot see the step's result if the stage stops or pauses.
export function writeChecksSummary(rootRunId, iteration, res) {
  writeArtifact(rootRunId, scopedArtifactPath("checks.json", { iteration }), {
    ok: res.ok,
    results: res.results.map((r) => ({
      command: r.command,
      ok: r.ok,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      ...(r.kind ? { kind: r.kind } : {}),
      ...(r.retried ? { retried: true } : {}),
      ...(r.flaky ? { flaky: true } : {}),
      ...(r.wrapped ? { wrapped: true } : {}),
    })),
  });
}

// Failures that are not the change's pause the run instead of ending it: the machine could not run the
// check, it ran out of time after a long run, or the Taller judged it not its doing and it failed again.
// \`ajeno\` is the Taller's judgment on one command; it only counts for that command.
export function pauseReason(res, { ajeno = null } = {}) {
  if (res.ok) return null;
  const f = res.results.find((r) => !r.ok);
  if (f?.kind === "infra") return `infraestructura: el check \`${f.command}\` no pudo correr (exit ${f.exitCode ?? "sin arrancar"}). Reanuda el run cuando la máquina esté libre.`;
  if (f?.kind === "outside") return `el check \`${f.command}\` agotó su tiempo tras una ejecución larga: parece lentitud de la máquina. Revisa el log y reanuda el run.`;
  if (f?.kind === "failed" && ajeno && f.command === ajeno.command) return `el check \`${f.command}\` sigue fallando y el Taller juzgó que no lo causa este cambio: revisa el log y el informe del arreglo, y reanuda o cancela el run.`;
  return null;
}

const undoneBy = (command) => `con ella fallaba \`${command}\``;

export function defineValidationWorkflow(ctx) {
  const { T3, Effect, Option, Schema, schemas } = ctx;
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

      const attempt = payload.attempt ?? 1;
      // The diff as it is now, checked against the plan, with its patch and report on disk. The names always
      // have the latest; what the first pass saw stays next to it.
      const takeDiff = () => {
        if (attempt > 1) for (const name of ["changes.patch", "diff.json"]) keepArtifact(rootRunId, scopedArtifactPath(name, { iteration }), scopedArtifactPath(`a1-${name}`, { iteration }));
        const result = verifyDiff(implementation.checkout, politica, implementation.worker, { diffBase, expectedHead });
        const { patch, warnings: patchWarnings } = capturePatch(implementation.checkout.path, diffBase, result.untrackedPaths);
        result.warnings.push(...patchWarnings);
        if (patch) {
          writeArtifact(rootRunId, scopedArtifactPath("changes.patch", { iteration }), patch);
        } else if (result.changedPaths.length > 0) {
          result.warnings.push("changes.patch quedó vacío pese a haber archivos modificados.");
        }
        writeArtifact(rootRunId, scopedArtifactPath("diff.json", { iteration }), result);
        return result;
      };

      // 3a. Verify real git diff against closed scope, compute fingerprint, and capture complete patch (incl. untracked)
      let diff = yield* step(
        "verify-diff",
        { returns: schemas.DiffResultSchema },
        Effect.sync(() => {
          const result = takeDiff();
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

      // 3a'. Limpieza, once, on the change as the Taller first left it: never on a fix (of a check or of the
      // review), which must stay as small as what it fixes.
      const cwd = implementation.checkout.path;
      const limpiezaPath = scopedArtifactPath("limpieza.json", { iteration });
      let limpieza = null;
      let foto = null;
      if (politica.cleanup && attempt === 1 && (expectedHead || diffBase) === diffBase) {
        const plan = yield* step(
          "preparar-limpieza",
          { returns: schemas.CleanupPlanSchema },
          Effect.try({
            try: () => {
              const p = planCleanup(cwd, { diffBase, changedPaths: diff.changedPaths, politica });
              if (!p.hacer) writeArtifact(rootRunId, limpiezaPath, { estado: "omitida", motivo: p.motivo, archivos: [], resumen: null });
              return p;
            },
            catch: (err) => new Error(String(err?.message || err)),
          }),
        );
        limpieza = { estado: "omitida", motivo: plan.motivo, archivos: [], resumen: null };
        if (plan.hacer) {
          foto = plan.foto;
          const res = yield* T3.agent.try("cleanup", {
            project: payload.project,
            workspace: { type: "existing_worktree", worktreePath: cwd, branch: implementation.checkout.branch },
            model: politica.cleanup.model,
            title: `Limpieza · ${ticket}`,
            timeout: politica.cleanup.timeout,
            brief: buildCleanupPrompt({ task: payload.task, checkout: implementation.checkout, diffBase, archivos: plan.archivos }),
            returns: schemas.CleanupReportSchema,
          });
          const done = yield* step(
            "aplicar-limpieza",
            { returns: Schema.Struct({ limpieza: schemas.CleanupOutcomeSchema, diff: schemas.DiffResultSchema }) },
            Effect.try({
              try: () => {
                const answered = res.outcome === "done";
                const resumen = answered ? String(res.value.resumen).slice(0, 600) : null;
                const record = (o, intento) => writeArtifact(rootRunId, limpiezaPath, { ...o, cambios: answered ? res.value.cambios : [], intento });
                // Written down before undoing it: after a crash the worktree no longer tells why.
                const prior = readRunJson(rootRunId, join("artifacts", limpiezaPath));
                const undoing = prior?.estado === "descartada" ? prior : null;
                let problem = undoing ? undoing.motivo : cleanupProblem(cwd, { diffBase, foto, archivos: plan.archivos, answered });
                const archivos = undoing ? undoing.intento : cleanedFiles(cwd, foto);
                let after = null;
                if (!problem) {
                  settleIndex(cwd, foto, archivos);
                  after = takeDiff();
                  if (!after.ok) problem = `el diff dejó de ser válido: ${after.violations.join(" | ").slice(0, 300)}`;
                }
                const estado = problem ? "descartada" : archivos.length ? "aplicada" : "sin_cambios";
                const outcome = { estado, motivo: problem, archivos: problem ? [] : archivos, resumen };
                record(outcome, archivos);
                if (problem) {
                  restorePhoto(cwd, foto);
                  after = takeDiff();
                }
                appendEventOnce(rootRunId, `${run.id}:validation.cleanup`, "validation.cleanup", { iteration, estado, motivo: problem, archivos: archivos.length });
                return { limpieza: outcome, diff: after };
              },
              catch: (err) => new Error(String(err?.message || err)),
            }),
          );
          limpieza = done.limpieza;
          diff = done.diff;
          if (!diff.ok) return yield* stop(`verify-diff falló tras la limpieza: ${diff.violations.join(" | ")}`);
        }
      }

      // 3b. Run required policy checks asynchronously with bounded tails. A failure that is not the
      // change's (infrastructure, a timeout after a long run, or one the Taller judged foreign) fails the
      // step: T3 pauses the run and `t3 workflow resume` runs the checks again. Otherwise the result is
      // journaled and a failure goes back to the Taller (first attempt) or stops the run.
      // The Taller's "not my doing" counts only if it really left the worktree as it was.
      const ajeno = payload.ajeno && payload.ajeno.fingerprint === diff.fingerprint ? payload.ajeno : null;
      const checks = yield* step(
        "checks",
        { returns: schemas.ChecksResultSchema },
        Effect.tryPromise({
          try: async () => {
            const go = () =>
              runChecks(cwd, politica, { rootRunId, iteration, baseSha: implementation.checkout.baseSha, logPrefix: attempt > 1 ? `a${attempt}-` : "" });
            // What the cleanup file says, not the journal: undoing it is written down before touching
            // anything, so a crash half way, or a pause and its resume, goes on from there.
            let saved = limpieza?.estado === "aplicada" ? readRunJson(rootRunId, join("artifacts", limpiezaPath)) : null;
            let res = null;
            if (saved?.estado !== "deshecha") {
              res = await go();
              const failed = res.results.find((r) => !r.ok);
              // Hanging can be its fault too. Then the run pauses as always, but without it: resuming goes on.
              const hung = failed?.kind === "outside";
              if (saved && (failed?.kind === "failed" || hung)) {
                saved = { ...saved, estado: "deshecha", motivo: undoneBy(failed.command), comando: failed.command, archivos: [], log: failureOf(failed).log };
                writeArtifact(rootRunId, limpiezaPath, saved);
                if (hung) restorePhoto(cwd, foto);
              }
              if (hung) saved = null;
            }
            if (saved?.estado === "deshecha") {
              // The Taller did not write what broke it: without the cleanup the change gets its own checks.
              restorePhoto(cwd, foto);
              const without = takeDiff();
              if (!without.ok) throw new Error(`No se pudo deshacer la limpieza: ${without.violations.join(" | ")}`);
              res = { ...(await go()), sinLimpieza: { command: saved.comando, diff: without } };
            }
            writeChecksSummary(rootRunId, iteration, res);
            const pause = pauseReason(res, { ajeno });
            if (pause) throw new Error(pause);
            return res;
          },
          catch: (err) => new Error(String(err?.message || err)),
        }),
      );
      if (checks.sinLimpieza) {
        diff = checks.sinLimpieza.diff;
        limpieza = { ...limpieza, estado: "deshecha", motivo: undoneBy(checks.sinLimpieza.command), archivos: [] };
      }
      const conLimpieza = limpieza ? { limpieza } : {};
      yield* Effect.sync(() => {
        appendEventOnce(rootRunId, `${run.id}:validation.checks`, "validation.checks", {
          iteration,
          ...(attempt > 1 ? { attempt } : {}),
          ok: checks.ok,
          ...(checks.sinLimpieza ? { sinLimpieza: checks.sinLimpieza.command } : {}),
          commands: checks.results.map((r) => ({
            command: r.command,
            ok: r.ok,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            durationMs: r.durationMs,
            ...(r.kind ? { kind: r.kind } : {}),
            ...(r.retried ? { retried: true } : {}),
            ...(r.flaky ? { flaky: true } : {}),
            ...(r.wrapped ? { wrapped: true } : {}),
          })),
        });
      });
      if (!checks.ok) {
        const failed = checks.results.find((r) => !r.ok);
        // Failed twice: the factory sends it back to the Taller once, to fix it or say it is not its doing.
        if (failed?.kind === "failed" && attempt === 1) {
          const f = failureOf(failed);
          return { status: "checks_failed", diff, checks, fingerprintAfter: diff.fingerprint, arreglar: { command: f.command, log: f.log }, ...conLimpieza };
        }
        return yield* stop(
          `Check falló (${failed?.command || "desconocido"}): ${failed?.timedOut ? "timeout" : `exit ${failed?.exitCode}`}${attempt > 1 ? " tras un arreglo del Taller" : ""}`,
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

      const base = { diff, checks, fingerprintAfter: fpCheck.fingerprint, ...conLimpieza };
      // A check that failed and then passed on its retry is a flaky or slow test: worth telling.
      const flaky = checks.results
        .filter((r) => r.flaky)
        .map((r) => `El check \`${r.command}\` falló y pasó al reintentarlo: posible test inestable o máquina cargada.`);
      const prText = payload.pr;
      if (!prText?.titulo) {
        // Runs planned before the Tech Lead wrote PR texts: stop where the factory used to.
        return { status: "local_validation_passed", ...base, avisos: [...flaky, "Sin título de PR del Tech Lead: no se publicó nada."] };
      }

      // 3c. draft-pr: commit exactly what was verified, push without force, open a draft PR.
      const forge = politica.forge || "github";
      const published = yield* step(
        "draft-pr",
        {
          returns: Schema.Struct({
            ok: Schema.Boolean,
            error: Schema.NullOr(Schema.String),
            publish: Schema.NullOr(schemas.PublishResultSchema),
          }),
        },
        Effect.sync(() => {
          try {
            const branch = implementation.checkout.branch;
            const baseBranch = implementation.checkout.baseBranch;
            const build = (pr, entrega) => buildPrBody({
              summary: pr.resumen,
              changedPaths: diff.changedPaths,
              checks,
              negativeTestStatus: diff.negativeTestStatus,
              riskLevel: politica.riskLevel,
              rootRunId,
              iteration,
              secciones: pr.secciones || null,
              seccionChecks: pr.seccionChecks || null,
              ampliaciones: politica.scopeExpansions || [],
              entrega,
            });
            const { pr: texto, body, aviso } = publishableText({ pr: prText, ...(payload.entrega || {}) }, build, (pr, b) =>
              publishedTextFindings({ title: pr.titulo, summary: pr.resumen, branch, body: b }),
            );
            const onTop = expectedHead || diffBase;
            const previo = payload.prPrevio?.number || null;
            if (forge === "github" && previo) assertSamePr({ gh: ghRunner(cwd), prNumber: previo, branch, base: baseBranch, shas: [onTop, git(cwd, ["rev-parse", "HEAD"])] });
            // On a fix round the diff is checked whole against the base, and only the fix is committed.
            const toCommit = onTop === diffBase ? diff.changedPaths : changedSince(cwd, onTop);
            if (onTop !== diffBase && !toCommit.length) throw new Error(`el Taller no cambió nada en la vuelta (sus razones, en artifacts/${scopedArtifactPath("worker.json", { iteration })})`);
            const commit = commitVerifiedChange({
              cwd,
              expectedHead: onTop,
              changedPaths: toCommit,
              title: prText.titulo,
              summary: texto.resumen,
              branch,
              body,
              rootRunId,
              iteration,
              fingerprint: fpCheck.fingerprint,
              currentFingerprint: () => computeWorkspaceFingerprint(cwd, diffBase, listUntrackedPaths(cwd)),
            });
            let publish = {
              commitSha: commit.commitSha,
              commitReused: commit.reused,
              branch,
              baseBranch,
              pushed: false,
              prNumber: null,
              prUrl: null,
              draft: null,
              prReused: false,
              title: prText.titulo,
              bodySha: bodyHash(body),
              ...(aviso ? { aviso } : {}),
            };
            if (forge === "github") {
              // On an open PR the push is the delivery: written down at once, so a failure after it (or not
              // knowing whether it landed) never passes for "the fix did not get there".
              const landed = () => {
                if (!previo) return;
                const there = { ...publish, pushed: true, prNumber: previo, prUrl: payload.prPrevio.url || null, prReused: true };
                writeArtifact(rootRunId, scopedArtifactPath("pr.json", { iteration }), there);
                updateManifest(rootRunId, { pr: { number: there.prNumber, url: there.prUrl, commitSha: there.commitSha, branch } });
              };
              let push;
              try {
                push = pushBranch({ cwd, branch, commitSha: commit.commitSha });
              } catch (err) {
                if (!err?.notPushed) landed();
                throw err;
              }
              landed();
              const pr = ensureDraftPr({
                branch,
                base: baseBranch,
                commitSha: commit.commitSha,
                title: prText.titulo,
                body,
                gh: ghRunner(cwd),
                remoteSha: () => remoteBranchSha(cwd, branch),
                mustExist: previo,
              });
              if (previo && !refreshPrBody({ gh: ghRunner(cwd), prNumber: previo, previousHash: payload.prPrevio.bodySha, body })) {
                // Left as it was: keep the hash of what we last wrote.
                publish = { ...publish, ...(payload.prPrevio.bodySha ? { bodySha: payload.prPrevio.bodySha } : {}) };
              }
              publish = { ...publish, pushed: push.pushed, prNumber: pr.number, prUrl: pr.url, draft: pr.draft, prReused: pr.reused };
            }
            writeArtifact(rootRunId, scopedArtifactPath("pr.json", { iteration }), publish);
            updateManifest(rootRunId, { pr: { number: publish.prNumber, url: publish.prUrl, commitSha: publish.commitSha, branch } });
            appendEventOnce(rootRunId, `${run.id}:validation.published`, "validation.published", publish);
            return { ok: true, error: null, publish };
          } catch (err) {
            return { ok: false, error: String(err?.message || err), publish: null };
          }
        }),
      );
      if (!published.ok) {
        return yield* stop(`draft-pr: ${published.error}`);
      }
      const publish = published.publish;
      if (!publish.prUrl) {
        return { status: "committed_local", ...base, publish, avisos: [...flaky, "El repo no usa forge: commit local, sin push ni PR."] };
      }
      if (typeof T3.subject === "function") yield* T3.subject(publish.prUrl);

      // 3c'. What do the tests of the change protect? Looked at while GitHub runs its CI, only where the plan asks for
      // a negative test. It stops nothing: the reviewers of 04 get what no test missed.
      let conProteccion = {};
      if (politica.protection && politica.requiresNegativeTest) {
        const proteccion = yield* step(
          "probar-trozos",
          { returns: schemas.ProtectionResultSchema },
          Effect.tryPromise({
            try: async () => {
              const result = await checkProtection({
                cwd,
                // On a fix round, only the fix is undone; any test of the whole change may miss it.
                base: expectedHead || diffBase,
                head: publish.commitSha,
                changedPaths: diff.changedPaths,
                protection: politica.protection,
                pruebaNegativa: implementation.worker?.pruebaNegativa || null,
                copiesRoot: join(getWorktreesRoot(), ".copias"),
                name: `${rootRunId.replace(/[^a-zA-Z0-9-]+/g, "-").slice(0, 60)}-${iteration}`,
              });
              writeArtifact(rootRunId, scopedArtifactPath("proteccion.json", { iteration }), result);
              appendEventOnce(rootRunId, `${run.id}:validation.protection`, "validation.protection", { iteration, estado: result.estado, motivo: result.motivo, partes: result.partes, detectadas: result.detectadas, sinDetectar: result.sinDetectarTotal, sinCargar: result.sinCargar.length, sinProbar: result.sinProbar });
              return result;
            },
            catch: (err) => new Error(String(err?.message || err)),
          }),
        );
        conProteccion = { proteccion };
      }

      // 3d. wait-ci: T3 watches the PR (0 tokens) until no check is pending; then GitHub is read on
      // the exact commit. A round that finds required checks still missing waits again.
      const timeout = politica.ciTimeout || "45 minutes";
      const requiredFor = (gh) => [...new Set([...requiredChecksOf(gh, publish.baseBranch), ...(politica.ciRequiredChecks || [])])];
      let ci = null;
      for (let round = 1; round <= CI_MAX_ROUNDS; round++) {
        const sfx = round === 1 ? "" : `-${round}`;
        let timedOut = false;
        if (T3.pullRequests?.wait) {
          const standing = yield* T3.pullRequests.wait(`wait-ci${sfx}`, { project: projectPath(payload.project), url: publish.prUrl }, { until: "checks", timeout });
          timedOut = Option.isOption(standing) ? Option.isNone(standing) : standing == null;
        } else {
          yield* T3.sleep(`wait-ci${sfx}`, "2 minutes");
        }
        ci = yield* step(
          `ci-result${sfx}`,
          { returns: schemas.CiResultSchema },
          Effect.sync(() => {
            const gh = ghRunner(cwd);
            let required = [];
            let ev;
            try {
              // Not knowing the required checks is not "none required": read again next round.
              required = requiredFor(gh);
              ev = evaluateCi({ pr: readPr(gh, publish.prNumber), expectedSha: publish.commitSha, required });
            } catch {
              // gh or GitHub hiccup: count it as not finished yet, the next round reads again.
              ev = { verdict: "pending", checks: [], missing: [], failing: [] };
            }
            const last = round === CI_MAX_ROUNDS;
            const verdict = ev.verdict === "pending" && (timedOut || last) ? "timeout" : ev.verdict;
            const result = { verdict, commitSha: publish.commitSha, required, missing: ev.missing, checks: ev.checks, failing: ev.failing, rounds: round };
            writeArtifact(rootRunId, scopedArtifactPath("ci.json", { iteration }), result);
            return result;
          }),
        );
        if (ci.verdict !== "pending") break;
        yield* T3.sleep(`ci-pausa${sfx}`, "1 minute");
      }
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${run.id}:validation.ci`, "validation.ci", { verdict: ci.verdict, rounds: ci.rounds, failing: ci.failing.map((c) => c.name) }),
      );
      const reason = ciStopReason(ci, publish);
      if (reason) return yield* stop(reason);
      if (ci.verdict === "none") {
        return { status: "pr_ready", ...base, ...conProteccion, publish, ci, avisos: [...flaky, "El repo no corre CI en este PR."] };
      }
      return { status: "ci_passed", ...base, ...conProteccion, publish, ci, avisos: flaky };
    }),
  );
}
