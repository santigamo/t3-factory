// Stage 04 · Inspección (`review`): a blind panel reads the published commit, a verifier checks the
// serious findings in the code and a deterministic filter decides what is open. It changes nothing: the
// result goes to final.json, where open findings block the merge.
import { join } from "node:path";
import { git, gitTry } from "../../shared/git.ts";
import { appendEventOnce, getRunDir, scopedArtifactPath, writeArtifact } from "../../shared/telemetry.ts";
import { loadRepoPolicy } from "../preflight/apply-policy.ts";
import { chooseLevel, DEFAULT_REVIEW_TIMEOUT } from "./config.ts";
import { batches, commitReader, dropReasons, isSerious, mergeVerdicts, numberFindings, reviewVerdict, splitFindings, unreadParts } from "./findings.ts";
import { readLens } from "./lenses.ts";
import { buildFacts, buildSeatPrompt, buildVerifierPrompt } from "./prompts.ts";

export function numstat(cwd, base, head) {
  return git(cwd, ["-c", "core.quotepath=off", "diff", "--numstat", "--no-renames", base, head])
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [added, removed, ...path] = l.split("\t");
      // Binary files say "-": count them as one line each way.
      return { path: path.join("\t"), added: added === "-" ? 1 : Number(added), removed: removed === "-" ? 1 : Number(removed) };
    });
}

// Level, seats and the files they read. Throws (the run pauses, resumable) when a lens cannot be read:
// a panel that silently skips one would pass for a full review.
export function prepareReview({ project, task, politica, checkout, publish, changedPaths, decisiones, rootRunId, iteration }) {
  const { review } = loadRepoPolicy(project).policy;
  if (!review) throw new Error("La política del repo ya no tiene `review`: restáurala y reanuda el run.");
  const files = numstat(checkout.path, checkout.baseSha, publish.commitSha);
  const changedLines = files.reduce((n, f) => n + f.added + f.removed, 0);
  const { nivel, motivos } = chooseLevel(review, { propuesto: politica.nivelRevision ?? null, riskLevel: politica.riskLevel, changedPaths, changedLines, ampliados: (politica.scopeExpansions || []).length });
  const seats = review.levels[String(nivel)].seats;
  const at = (name) => scopedArtifactPath(`review/${name}`, { iteration });
  const abs = (rel) => join(getRunDir(rootRunId), "artifacts", rel);
  const lensPaths = {};
  for (const lens of new Set(seats.flatMap((s) => s.lenses))) {
    const text = readLens(project, checkout.baseSha, lens);
    if (!text?.trim()) throw new Error(`No se pudo leer la lente "${lens}" de la política.`);
    const rel = at(`lente-${Object.keys(lensPaths).length + 1}.md`);
    writeArtifact(rootRunId, rel, text);
    lensPaths[lens] = abs(rel);
  }
  writeArtifact(rootRunId, at("hechos.md"), buildFacts({ task, decisiones, checkout, publish, politica, files }));
  return { nivel, motivos, seats, verifier: review.verifier, timeout: review.timeout || DEFAULT_REVIEW_TIMEOUT, factsPath: abs(at("hechos.md")), lensPaths };
}

export function defineReviewWorkflow(ctx) {
  const { T3, Effect, schemas } = ctx;
  const { agent, workflow, step, title, tags } = T3;

  return workflow(
    "review",
    { version: 1, payload: schemas.ReviewPayloadSchema, returns: schemas.ReviewResultSchema },
    Effect.fn(function* (payload, run) {
      const { politica, checkout, publish } = payload;
      const rootRunId = payload.rootRunId || run.id;
      const iteration = payload.iteration ?? 1;
      yield* title(`Inspección: ${politica.taskId || politica.branch}${iteration > 1 ? ` (iter ${iteration})` : ""}`);
      yield* tags(["factory", "review", `R${politica.riskLevel}`]);

      const plan = yield* step(
        "preparar-inspeccion",
        { returns: schemas.ReviewPlanSchema },
        Effect.try({ try: () => prepareReview({ ...payload, rootRunId, iteration }), catch: (err) => new Error(String(err?.message || err)) }),
      );

      const change = { checkout, publish };
      // One more try for an agent that fails, under another name (T3 journals agents by name).
      const askTwice = (name, retry, spec) =>
        Effect.gen(function* () {
          const res = yield* agent.try(name, spec);
          return res.outcome === "done" ? res : yield* agent.try(retry, spec);
        });

      // 4a. The panel, in parallel. They run from the repo, not the worktree: the PR's own agent
      // instructions must not load as theirs.
      const reports = yield* Effect.all(
        plan.seats.map((seat) =>
          Effect.gen(function* () {
            const res = yield* askTwice(`revisor-${seat.id}`, `reintento-${seat.id}`, {
              project: payload.project,
              model: seat.model,
              title: `Inspección N${plan.nivel} · ${seat.id}`,
              timeout: plan.timeout,
              brief: buildSeatPrompt(plan, seat, change),
              returns: schemas.SeatReportSchema,
            });
            const ok = res.outcome === "done";
            return { id: seat.id, model: seat.model.model, ok, error: ok ? null : String(res.reason || "sin respuesta"), hallazgos: ok ? res.value.hallazgos : [], sinRevisar: ok ? unreadParts(res.value.sinRevisar) : [] };
          }),
        ),
        { concurrency: 4 },
      );
      const asientos = reports.map(({ hallazgos: _, ...a }) => a);
      const items = numberFindings(reports);
      // Journaled: the batches of the verifier hang on it, so a replay must not decide it again.
      const panel = yield* step(
        "review-panel",
        { returns: schemas.PanelSchema },
        Effect.try({
          try: () => ({
            asientos: reports.map((r) => ({ ...r, hallazgos: r.hallazgos.length })),
            hallazgos: items.length,
            descartados: dropReasons(items, {
              read: commitReader(payload.project),
              baseSha: checkout.baseSha,
              commitSha: publish.commitSha,
              changedPaths: payload.changedPaths,
              worktree: checkout.path,
            }),
          }),
          catch: (err) => new Error(String(err?.message || err)),
        }),
      );
      const { hallazgos, descartados } = splitFindings(items, panel.descartados);

      // 4b. Blockers and majors are checked in the code by someone who did not find them.
      const serious = hallazgos.filter(isSerious);
      const lots = batches(serious);
      const checked = yield* Effect.all(
        lots.map((batch, i) =>
          askTwice(`verificar-hallazgos-${i + 1}`, `reverificar-hallazgos-${i + 1}`, {
            project: payload.project,
            model: plan.verifier,
            title: `Verificar hallazgos (${batch.length})`,
            timeout: plan.timeout,
            brief: buildVerifierPrompt(plan, batch, serious.filter((h) => !batch.includes(h)), change),
            returns: schemas.VerdictsSchema,
          }),
        ),
        { concurrency: 3 },
      );

      // 4c. What stays open. A verifier's word counts only for its own batch.
      return yield* step(
        "filter-findings",
        { returns: schemas.ReviewResultSchema },
        Effect.sync(() => {
          const verdicts = checked.flatMap((r, i) => (r.outcome === "done" ? r.value.veredictos.filter((v) => lots[i].some((h) => h.id === v.id)) : []));
          const merged = mergeVerdicts(hallazgos, verdicts);
          // Reviewers are told not to write: if one did, what they read may not be what was published.
          const head = gitTry(checkout.path, ["rev-parse", "HEAD"]);
          const status = gitTry(checkout.path, ["status", "--porcelain"]);
          const arbolIntacto = head.ok && status.ok && head.stdout === publish.commitSha && status.stdout.trim() === "";
          const whole = {
            veredicto: reviewVerdict({ asientos, ...merged, arbolIntacto }),
            nivel: plan.nivel,
            motivos: plan.motivos,
            commitSha: publish.commitSha,
            asientos,
            ...merged,
            descartados: [...descartados, ...merged.descartados],
            arbolIntacto,
          };
          writeArtifact(rootRunId, scopedArtifactPath("review.json", { iteration }), whole);
          const { duplicados: _, ...rest } = whole;
          const result = { ...rest, rebajados: whole.menores.filter((h) => h.rebajado), menores: whole.menores.length, descartados: whole.descartados.length };
          appendEventOnce(rootRunId, `${run.id}:review.done`, "review.done", {
            iteration,
            nivel: result.nivel,
            veredicto: result.veredicto,
            confirmados: result.confirmados.length,
            sinComprobar: result.sinComprobar.length,
            rebajados: result.rebajados.length,
            menores: result.menores,
            descartados: result.descartados,
          });
          return result;
        }),
      );
    }),
  );
}
