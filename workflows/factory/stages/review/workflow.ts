// Stage 04 · Inspección (`review`): a blind panel reads the published commit, a verifier checks the
// serious findings in the code and a deterministic filter decides what is open. It changes nothing: open
// findings block the merge in final.json. With `fixRounds: 1` it also says what goes back to the Taller,
// asking a person about what touches the design or nobody could check; after that round it runs again
// over the fix alone (`segunda`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freezeOnce } from "../../shared/archive.ts";
import { beyondDependencies } from "../../shared/dependencies.ts";
import { git, gitTry } from "../../shared/git.ts";
import { readRunJson } from "../../shared/final.ts";
import { askWithFallbacks } from "../../shared/fallback.ts";
import { askGroup, ASKS, FINDING_CHOICES, findingQuestion } from "../../shared/questions.ts";
import { appendEventOnce, getLoadedFactoryCommit, getRunDir, scopedArtifactPath, sha256Short, writeArtifact } from "../../shared/telemetry.ts";
import { levelNeedsNegativeTest, loadRepoPolicy, onlyDependencies } from "../preflight/apply-policy.ts";
import { chooseLevel, DEFAULT_REVIEW_TIMEOUT, DEFAULT_SECOND_MAX, SECURITY_SEAT, securitySeat } from "./config.ts";
import { agreedChecked, agreedMinors, applyDecisions, batches, cleanRefs, commitReader, dropReasons, forPerson, fromRound, isSerious, joinPrevious, MAX_MINORS, mergeFixes, mergeVerdicts, missingNegativeTest, NEGATIVE_TEST_ID, numberFindings, related, reviewRecord, reviewVerdict, secondOpinionLots, splitFindings, unreadParts } from "./findings.ts";
import { readLens } from "./lenses.ts";
import { buildFacts, buildFixCheckPrompt, buildMinorsPrompt, buildSeatPrompt, buildVerifierPrompt } from "./prompts.ts";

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
export function prepareReview({ project, task, politica, checkout, publish, changedPaths, decisiones, rootRunId, iteration, segunda = null, pruebaNegativa = null }) {
  const { policy } = loadRepoPolicy(project);
  const { review } = policy;
  if (!review) throw new Error("La política del repo ya no tiene `review`: restáurala y reanuda el run.");
  const files = numstat(checkout.path, checkout.baseSha, publish.commitSha);
  const changedLines = files.reduce((n, f) => n + f.added + f.removed, 0);
  const chosen = chooseLevel(review, { propuesto: politica.nivelRevision ?? null, riskLevel: politica.riskLevel, changedPaths, changedLines, ampliados: (politica.scopeExpansions || []).length });
  // A fix never earns a lighter look than the one that found the failures.
  const nivel = Math.max(chosen.nivel, segunda?.nivel ?? 0);
  const motivos = nivel > chosen.nivel ? [...chosen.motivos, `el de la primera pasada: ${nivel}`] : [...chosen.motivos];
  const security = securitySeat(review, { nivel, changedPaths });
  if (security) motivos.push(security.motivo);
  // One on trial is only compared with the rest, and that is done on the whole change: it never judges a fix.
  const all = [...review.levels[String(nivel)].seats.filter((s) => !segunda || !s.trial), ...(security ? [security.seat] : [])];
  // Second pass: whoever found something looks at the fix. The whole panel reads the whole change again
  // only if the fix raised the level, or if the first pass had a hole: somebody never read it.
  const entera = !segunda || nivel > segunda.nivel || segunda.huecos === true;
  // The optional ones went along: the verifier checks them, and nobody else is called for them.
  const found = new Set((segunda?.arreglados || []).filter((h) => !h.opcional).flatMap((h) => [h.asiento, ...(h.tambien || [])]));
  const desde = entera ? null : segunda.commitAnterior;
  const rutas = desde ? numstat(checkout.path, desde, publish.commitSha).map((f) => f.path) : changedPaths;
  // A fix that touches a security path is looked at by security, whoever found what it fixes.
  if (security && securitySeat({ security: { ...review.security, level: 3 } }, { nivel, changedPaths: rutas })) found.add(SECURITY_SEAT);
  const mine = all.filter((s) => found.has(s.id));
  const seats = entera || mine.length === 0 ? all : mine;
  const soloDependencias = onlyDependencies(changedPaths) && beyondDependencies(checkout.path, checkout.baseSha, changedPaths, publish.commitSha).length === 0;
  const exigePrueba = levelNeedsNegativeTest({ ...policy, review }, nivel, changedPaths, { soloDependencias });
  const at = (name) => scopedArtifactPath(`review/${name}`, { iteration });
  const abs = (rel) => join(getRunDir(rootRunId), "artifacts", rel);
  // A reviewer sent to a file that is not there would answer all the same: stop instead.
  const save = (rel, text) => {
    const file = writeArtifact(rootRunId, rel, text);
    if (!file) throw new Error(`No se pudo guardar ${rel} para los revisores.`);
    return file;
  };
  const lensPaths = {};
  const lensHashes = {};
  for (const lens of new Set(seats.flatMap((s) => s.lenses))) {
    const text = readLens(project, checkout.baseSha, lens);
    if (!text?.trim()) throw new Error(`No se pudo leer la lente "${lens}" de la política.`);
    const rel = at(`lente-${Object.keys(lensPaths).length + 1}.md`);
    lensHashes[lens] = sha256Short(readFileSync(save(rel, text), "utf8"));
    lensPaths[lens] = abs(rel);
  }
  save(at("hechos.md"), buildFacts({ task, decisiones, checkout, publish, politica, files, pruebaNegativa: exigePrueba ? pruebaNegativa : null }));
  return { nivel, motivos, seats, verifier: review.verifier, timeout: review.timeout || DEFAULT_REVIEW_TIMEOUT, fixRounds: segunda ? 0 : review.fixRounds ?? 0, agreedMinors: segunda ? 0 : review.agreedMinors ?? 0, checkMinors: !segunda && review.checkMinors === true, secondOpinion: segunda || !review.secondOpinion ? null : { models: review.secondOpinion.models, max: review.secondOpinion.max ?? DEFAULT_SECOND_MAX }, desde, rutas, exigePrueba, factsPath: abs(at("hechos.md")), lensPaths, lensHashes };
}

// The run waits for the second opinion though it does not need it: not for long.
const SECOND_MINUTES = 10;

// Reviewers are told not to write: if one did, what they read, or what the Taller goes on from, may not be what
// was published.
function treeIntact({ checkout, publish }) {
  const head = gitTry(checkout.path, ["rev-parse", "HEAD"]);
  const status = gitTry(checkout.path, ["status", "--porcelain"]);
  return head.ok && status.ok && head.stdout === publish.commitSha && status.stdout.trim() === "";
}

export function defineReviewWorkflow(ctx) {
  const { T3, Effect, Option, Schema, schemas } = ctx;
  const { agent, workflow, step, title, tags } = T3;

  return workflow(
    "review",
    { version: 1, payload: schemas.ReviewPayloadSchema, returns: schemas.ReviewResultSchema, asks: ASKS.review },
    Effect.fn(function* (payload, run) {
      const { politica, checkout, publish, segunda = null } = payload;
      const rootRunId = payload.rootRunId || run.id;
      const iteration = payload.iteration ?? 1;
      yield* title(`Inspección: ${politica.taskId || politica.branch}${segunda ? " · segunda pasada" : iteration > 1 ? ` (iter ${iteration})` : ""}`);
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
            const spec = {
              project: payload.project,
              model: seat.model,
              title: `Inspección N${plan.nivel} · ${seat.id}`,
              timeout: plan.timeout,
              brief: buildSeatPrompt(plan, seat, change),
              returns: schemas.SeatReportSchema,
            };
            // Nobody waits twice for one on trial, and one with somebody to take its place is not asked again.
            const res = seat.trial || seat.fallbacks?.length ? yield* askWithFallbacks(agent, `revisor-${seat.id}`, spec, seat.fallbacks) : yield* askTwice(`revisor-${seat.id}`, `reintento-${seat.id}`, spec);
            const ok = res.outcome === "done";
            const usado = res.model || seat.model;
            return { id: seat.id, model: usado.model, usado, ok, error: ok ? null : String(res.reason || "sin respuesta"), hallazgos: ok ? res.value.hallazgos : [], sinRevisar: ok ? unreadParts(res.value.sinRevisar) : [], ...(seat.trial ? { aPrueba: true } : {}), ...(res.sustituye ? { sustituye: res.sustituye } : {}) };
          }),
        ),
        { concurrency: 4 },
      );
      const asientos = reports.map(({ hallazgos: _, usado: _u, ...a }) => a);
      // Whoever really answered in each seat: what it found is its own, not of the one it stood in for.
      const seats = plan.seats.map((s, i) => ({ ...s, model: reports[i].usado }));
      // Another letter on the second pass: its ids never meet the first one's.
      const items = numberFindings(reports, segunda ? "S" : "H");
      // Journaled: the batches of the verifier hang on it, so a replay must not decide it again.
      const panel = yield* step(
        "review-panel",
        { returns: schemas.PanelSchema },
        Effect.try({
          try: () => ({
            asientos: reports.map(({ usado: _, ...r }) => ({ ...r, hallazgos: r.hallazgos.length })),
            hallazgos: items.length,
            descartados: dropReasons(items, {
              read: commitReader(payload.project),
              baseSha: checkout.baseSha,
              previo: plan.desde || null,
              commitSha: publish.commitSha,
              changedPaths: [...new Set([...payload.changedPaths, ...(plan.rutas || [])])],
              worktree: checkout.path,
            }, { checkMinors: plan.checkMinors }),
          }),
          catch: (err) => new Error(String(err?.message || err)),
        }),
      );
      const { hallazgos, descartados } = splitFindings(items, panel.descartados);

      // 4b. Blockers and majors, and the minors if the policy asks, are checked in the code by someone who did not
      // find them. The serious ones go first, in batches of their own as far as they fill them.
      const toCheck = [...hallazgos.filter(isSerious), ...(plan.checkMinors ? hallazgos.filter((h) => !isSerious(h)) : [])];
      const previos = segunda ? [...segunda.arreglados.filter((h) => !h.opcional), ...segunda.confirmados, ...segunda.sinComprobar] : [];
      const lots = batches(toCheck);
      const checked = yield* Effect.all(
        lots.map((batch, i) =>
          askTwice(`verificar-hallazgos-${i + 1}`, `reverificar-hallazgos-${i + 1}`, {
            project: payload.project,
            model: plan.verifier,
            title: `Verificar hallazgos (${batch.length})`,
            timeout: plan.timeout,
            brief: buildVerifierPrompt(plan, batch, toCheck.filter((h) => !batch.includes(h)), change, previos),
            returns: schemas.VerdictsSchema,
          }),
        ),
        { concurrency: 3 },
      );

      const ids = [...items, ...previos].map((h) => h.id);
      const verdicts = cleanRefs(checked.flatMap((r, i) => (r.outcome === "done" ? r.value.veredictos.filter((v) => lots[i].some((h) => h.id === v.id)) : [])), ids);

      // The same question, word for word, to somebody of another provider. After the verifier only because its word on
      // which are the same says who may judge what; it is not told anything of it. Written down and nothing else: one
      // try, and its answer changes nothing in this run.
      const secondLots = secondOpinionLots(toCheck, seats, plan.secondOpinion, { verdicts, todos: items });
      const doubted = yield* Effect.all(
        secondLots.map(({ model, items: batch }, i) =>
          agent.try(`segunda-opinion-${i + 1}`, {
            project: payload.project,
            model,
            title: `Segunda opinión (${batch.length})`,
            timeout: `${Math.min(SECOND_MINUTES, Number.parseInt(plan.timeout, 10))} minutes`,
            brief: buildVerifierPrompt(plan, batch, toCheck.filter((h) => !batch.includes(h)), change),
            returns: schemas.VerdictsSchema,
          }),
        ),
        // All at once, or the wait would be the limit of each one added up.
        { concurrency: "unbounded" },
      );

      // Second pass: was each finding really fixed? Asked to the verifier, who did not write the fix.
      // A missing negative test is looked up again, not asked.
      const sent = segunda?.arreglados || [];
      const fixLots = batches(sent.filter((h) => h.id !== NEGATIVE_TEST_ID));
      const fixes = yield* Effect.all(
        fixLots.map((batch, i) =>
          askTwice(`verificar-arreglos-${i + 1}`, `reverificar-arreglos-${i + 1}`, {
            project: payload.project,
            model: plan.verifier,
            title: `Verificar arreglos (${batch.length})`,
            timeout: plan.timeout,
            brief: buildFixCheckPrompt(plan, batch, segunda.commitAnterior, change),
            returns: schemas.FixCheckSchema,
          }),
        ),
        { concurrency: 3 },
      );

      // 4c. What stays open. A verifier's word counts only for its own batch.
      const nuevo = mergeVerdicts(hallazgos, verdicts);
      const filtrado = yield* step(
        "filter-findings",
        { returns: schemas.ReviewResultSchema },
        Effect.sync(() => {
          const falta = plan.exigePrueba && payload.pruebaNegativa && payload.pruebaNegativa.status !== "present" ? [missingNegativeTest(plan.nivel, payload.changedPaths)] : [];
          const fixed = mergeFixes(
            sent.filter((h) => h.id !== NEGATIVE_TEST_ID),
            fixes.flatMap((r, i) => (r.outcome === "done" ? r.value.arreglos.filter((a) => fixLots[i].some((h) => h.id === a.id)) : [])),
          );
          // What the first pass left open and nobody sent to fix is still open.
          const sinPrueba = sent.filter((h) => h.id === NEGATIVE_TEST_ID);
          const merged = !segunda
            ? { ...nuevo, confirmados: [...falta, ...nuevo.confirmados], resueltos: [] }
            : joinPrevious(
                {
                  confirmados: [...fromRound(falta, sinPrueba.length ? "sin_arreglar" : "nuevo"), ...fromRound(fixed.confirmados, "sin_arreglar"), ...fromRound(segunda.confirmados, "sin_enviar")],
                  sinComprobar: [...fromRound(fixed.sinComprobar, "sin_arreglar"), ...fromRound(segunda.sinComprobar, "sin_enviar")],
                  resueltos: [...fixed.resueltos, ...(falta.length ? [] : sinPrueba.map((h) => ({ ...h, comprobacion: `la prueba negativa ya está: ${payload.pruebaNegativa?.path || "en el cambio"}` })))],
                },
                { ...nuevo, confirmados: fromRound(nuevo.confirmados, "nuevo"), sinComprobar: fromRound(nuevo.sinComprobar, "nuevo"), menores: [...nuevo.menores, ...fixed.menores, ...fromRound(segunda.rebajados || [], "sin_enviar")] },
                verdicts,
              );
          const arbolIntacto = treeIntact(change);
          const whole = {
            veredicto: reviewVerdict({ asientos, ...merged, arbolIntacto }),
            nivel: plan.nivel,
            motivos: plan.motivos,
            commitSha: publish.commitSha,
            asientos,
            ...merged,
            descartados: [...descartados, ...merged.descartados],
            arbolIntacto,
            iteration,
            aceptados: segunda?.aceptados || [],
            arreglar: [],
            menoresArreglar: [],
          };
          writeArtifact(rootRunId, scopedArtifactPath("review.json", { iteration }), whole);
          // Only the first pass: in the second one not every reviewer looks.
          if (!segunda) {
            const segundas = secondLots.map(({ model, items: batch }, i) => {
              const ids = batch.map((h) => h.id);
              const res = doubted[i];
              return { modelo: model, ids, error: res.outcome === "done" ? null : String(res.reason || "sin respuesta"), veredictos: res.outcome === "done" ? res.value.veredictos.filter((v) => ids.includes(v.id)) : [] };
            });
            writeArtifact(rootRunId, scopedArtifactPath("revisores.json", { iteration }), reviewRecord({ factoryCommit: getLoadedFactoryCommit(), plan: { ...plan, seats }, asientos, items, drops: panel.descartados, verdicts, duplicados: nuevo.duplicados, segundas, commitSha: publish.commitSha }));
          }
          const { duplicados: _, ...rest } = whole;
          const result = { ...rest, rebajados: whole.menores.filter((h) => h.rebajado || h.opcional), menores: whole.menores.length, descartados: whole.descartados.length };
          appendEventOnce(rootRunId, `${run.id}:review.done`, "review.done", {
            iteration,
            nivel: result.nivel,
            veredicto: result.veredicto,
            confirmados: result.confirmados.length,
            sinComprobar: result.sinComprobar.length,
            rebajados: result.rebajados.length,
            menores: result.menores,
            descartados: result.descartados,
            ...(segunda ? { resueltos: result.resueltos.length } : {}),
          });
          return result;
        }),
      );

      // 4d. What goes back to the Taller. A reviewer that did not answer does not make a confirmed failure less
      // true: it goes back too, and the second pass is by the whole panel. A tree somebody touched stays here.
      const abiertos = filtrado.confirmados.length + filtrado.sinComprobar.length;
      if ((plan.fixRounds ?? 0) < 1 || !filtrado.arbolIntacto || !abiertos) return filtrado;
      const preguntas = forPerson(filtrado);
      let decisiones = [];
      if (preguntas.length) {
        yield* step(
          "preguntar-hallazgos",
          { returns: Schema.Boolean },
          Effect.sync(() => {
            writeArtifact(rootRunId, "hallazgos-pendientes.json", { waitRunId: run.id, wait: "decidir-hallazgos", hallazgos: preguntas, seArreglanSolos: filtrado.confirmados.filter((h) => !h.tocaDiseno).map((h) => h.id) });
            appendEventOnce(rootRunId, `${run.id}:review.asked`, "review.asked", { iteration, hallazgos: preguntas.map((h) => h.id) });
            return true;
          }),
        );
        // The wait can outlast T3's event log: keep the reviewers' turns first.
        yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:archived:review`, event: "review.archived" });
        const respuestas = yield* askGroup({ T3, Effect, Option }, { grupo: "decidir-hallazgos", rootRunId, kind: "hallazgo", preguntas: preguntas.map(findingQuestion) });
        // What nobody answered stays open and the rest is fixed all the same. The PR is already there.
        const accionDe = (choice) => Object.keys(FINDING_CHOICES).find((k) => FINDING_CHOICES[k] === choice);
        const dicho = yield* step(
          "decidir-hallazgos",
          { returns: schemas.FindingDecisionsSchema },
          Effect.sync(() => ({
            decisiones: preguntas.flatMap((h, i) => (respuestas[i] ? [{ id: h.id, accion: accionDe(respuestas[i].choice), nota: respuestas[i].nota, ...(respuestas[i].abre ? { abre: respuestas[i].abre } : {}) }] : [])),
          })),
        );
        decisiones = dicho.decisiones;
      }
      // Something goes back: the minors several reviewers agree on can go with it. Never a reason to go back.
      const same = related(verdicts, ids);
      const decidido = applyDecisions(filtrado, decisiones, same);
      const min = plan.agreedMinors ?? 0;
      // Everything already decided, whatever it was: a minor must not undo what a person said of the same thing.
      const decididos = [...[...decidido.confirmados, ...decidido.sinComprobar].map((h) => ({ ...h, nota: (decidido.arreglar.find((a) => a.id === h.id) || {}).nota })), ...decidido.aceptados, ...nuevo.menores.filter((h) => h.tocaDiseno)];
      const candidatos = decidido.arreglar.length && min && !plan.checkMinors ? nuevo.menores.filter((h) => !h.tocaDiseno && !decididos.some((d) => same(d.id, h.id))).slice(0, MAX_MINORS) : [];
      let grupos = null;
      let menoresArreglar = decidido.arreglar.length && min && plan.checkMinors ? agreedChecked(nuevo.menores, nuevo.duplicados, min, { same, decididos }) : [];
      if (new Set(candidatos.flatMap((h) => [h.asiento, ...(h.tambien || [])])).size >= min && min) {
        const res = yield* askTwice("agrupar-menores", "reagrupar-menores", {
          project: payload.project,
          model: plan.verifier,
          title: `Menores en los que coinciden (${candidatos.length})`,
          timeout: plan.timeout,
          brief: buildMinorsPrompt(plan, candidatos, decididos, change),
          returns: schemas.MinorGroupsSchema,
        });
        // Without an answer they stay in the report, as always.
        if (res.outcome === "done") {
          grupos = res.value.grupos;
          menoresArreglar = agreedMinors(candidatos, grupos, min);
        }
      }
      return yield* step(
        "aplicar-decisiones",
        { returns: schemas.ReviewResultSchema },
        Effect.sync(() => {
          // Looked at again: since the first time there may have been one more agent, or two days of waiting. The
          // Taller goes on in this worktree and would publish whatever is there.
          const limpio = !decidido.arreglar.length || treeIntact(change);
          const result = limpio ? { ...decidido, menoresArreglar } : { ...decidido, arbolIntacto: false, veredicto: "incompleta", arreglar: [], menoresArreglar: [] };
          const path = scopedArtifactPath("review.json", { iteration });
          const whole = readRunJson(rootRunId, join("artifacts", path)) || {};
          const { menores: _m, descartados: _d, rebajados: _r, ...rest } = result;
          writeArtifact(rootRunId, path, { ...whole, ...rest });
          // What was said of the minors on the way out belongs with the rest of what is known of them.
          const record = scopedArtifactPath("revisores.json", { iteration });
          const kept = grupos && readRunJson(rootRunId, join("artifacts", record));
          if (kept) writeArtifact(rootRunId, record, { ...kept, menoresAgrupados: grupos });
          appendEventOnce(rootRunId, `${run.id}:review.decided`, "review.decided", { iteration, arreglar: result.arreglar.map((a) => a.id), menores: result.menoresArreglar.map((h) => h.id), aceptados: result.aceptados.map((h) => h.id), decisiones: decisiones.length });
          return result;
        }),
      );
    }),
  );
}
