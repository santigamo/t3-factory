// Stage 1 (preflight): registered as child workflow "pre-check".
import { freezeOnce } from "../../shared/archive.ts";
import { appendEventOnce, policyHashOf, updateManifest, writeArtifact } from "../../shared/telemetry.ts";
import { makeBlockerAdvisorNode } from "./advise-blockers.ts";
import { advisorModels, applyPolicy, hardStayClearOf, loadRepoPolicy } from "./apply-policy.ts";
import { detectPrConflicts } from "./detect-pr-conflicts.ts";
import { makeHumanReviewNode } from "./human-review.ts";
import { makeTechLeadNode } from "./tech-lead.ts";
import { missingLenses } from "../review/lenses.ts";
import { readPrTemplate } from "../../shared/pr-template.ts";
import { verifyHandoff, verifyScope } from "./verify-handoff.ts";

export const PR_CONFLICT_OPTIONS = [
  { id: "enqueue", label: "Esperar / encolar tras merge" },
  { id: "stack", label: "Apilar sobre la rama del PR" },
  { id: "parallel", label: "Seguir en paralelo asumiendo rebase" },
];

export const PR_UNKNOWN_OPTIONS = [
  { id: "continue_without_pr_check", label: "Continuar sin verificar PRs" },
  { id: "retry_later", label: "Reintentar más tarde" },
];

function resolveOptionId(decision, options) {
  if (!decision) return null;
  if (decision.optionId !== undefined) {
    const valid = options.find((o) => o.id === decision.optionId);
    return valid ? valid.id : null;
  }
  const hit = options.find((o) => o.label === decision.respuesta);
  return hit ? hit.id : null;
}

// Pure, testable PR conflict decision reducer (matches stable option IDs first, labels as fallback).
export function applyConflictDecisions(politicaInicial, revision, conflictosPr) {
  const politica = {
    ...politicaInicial,
    stayClearPaths: [...(politicaInicial.stayClearPaths || [])],
  };
  const hard = new Set(politicaInicial.hardStayClearPaths || []);
  let accionFinal = "implementar";
  if (!revision) return { politica, accionFinal };

  const conflictDec = revision.decisiones.find((d) => d.id === "pr-conflict");
  const conflictId = resolveOptionId(conflictDec, PR_CONFLICT_OPTIONS);
  if (conflictId === "enqueue") {
    accionFinal = "encolar";
  } else if (conflictId === "stack") {
    const firstPr = conflictosPr?.conflicts?.[0];
    if (firstPr?.branch) {
      politica.baseBranch = firstPr.branch;
      politica.baseShaOverride = null;
    }
  } else if (conflictId === "parallel") {
    const seen = new Set(politica.stayClearPaths);
    for (const c of conflictosPr?.conflicts || []) {
      for (const op of c.otherPaths || []) {
        if (!seen.has(op) && !politica.allowedPaths.includes(op)) {
          seen.add(op);
          politica.stayClearPaths.push(op);
        }
        // Another PR is changing it: widening the scope there needs a person too, unless it is parked.
        if (!c.parked && !politica.allowedPaths.includes(op)) hard.add(op);
      }
    }
    if (hard.size) politica.hardStayClearPaths = [...hard];
  }

  const unknownDec = revision.decisiones.find((d) => d.id === "pr-conflict-unknown");
  if (resolveOptionId(unknownDec, PR_UNKNOWN_OPTIONS) === "retry_later") {
    accionFinal = "encolar";
  }

  return { politica, accionFinal };
}

// Every blocker the human review asks about: the Tech Lead's, plus the synthetic PR ones. Fixed option
// ids belong only to the PR blockers; any the Tech Lead sent are dropped.
export function reviewBlockers(techLeadBlockers, conflictosPr, previas = []) {
  const bloqueantes = (techLeadBlockers || []).map(({ optionIds, ...b }) => b);
  if (conflictosPr.status === "conflict") {
    const said = saidAtLaunch(previas, conflictosPr);
    const options = conflictosPr.conflicts[0]?.fork ? PR_CONFLICT_OPTIONS.filter((o) => o.id !== "stack") : PR_CONFLICT_OPTIONS;
    const effects = {
      enqueue: "El run se para encolado; hay que relanzarlo cuando se fusione ese PR. Sin conflictos, pero tarda más.",
      stack: "Esta tarea parte de la rama del PR; avanza ya, pero depende de que ese PR se fusione.",
      parallel: "Las dos avanzan a la vez; habrá que resolver conflictos al fusionar la segunda.",
    };
    bloqueantes.push({
      id: "pr-conflict",
      pregunta: `Hay ${conflictosPr.conflicts.length} PR(s) abierto(s) que tocan archivos de allowedPaths. ¿Cómo procedemos?`,
      consecuenciaSiFalla: "Riesgo de conflictos de merge o pisar cambios en vuelo de otro PR.",
      hoy: `Otro PR abierto ya está cambiando archivos que este plan va a tocar.`,
      opciones: options.map((o) => o.label),
      efectos: options.map((o) => effects[o.id]),
      optionIds: options,
      recomendada: PR_CONFLICT_OPTIONS[0].label,
      contexto: conflictosPr.conflicts
        .map((c) => `PR #${c.number}${c.parked ? `, borrador sin actividad desde ${c.updatedAt.slice(0, 10)}` : ""}${said.has(c.number) ? `, al lanzar se decidió «${PR_CONFLICT_OPTIONS.find((o) => o.id === said.get(c.number).opcion).label}»` : ""} (${c.overlappingPaths.join(", ")})`)
        .join("; "),
    });
  } else if (conflictosPr.status === "unknown") {
    bloqueantes.push({
      id: "pr-conflict-unknown",
      pregunta: "No se pudieron comprobar los PRs abiertos con gh. ¿Continuamos igual?",
      consecuenciaSiFalla: "Podríamos editar archivos ya modificados en otro PR abierto.",
      hoy: "No se pudo comprobar si hay otros PRs abiertos tocando los mismos archivos.",
      opciones: PR_UNKNOWN_OPTIONS.map((o) => o.label),
      efectos: [
        "La tarea sigue ya; si otro PR toca lo mismo, aparecerá como conflicto al fusionar.",
        "El run se para encolado; hay que relanzarlo cuando se pueda comprobar.",
      ],
      optionIds: PR_UNKNOWN_OPTIONS,
      recomendada: PR_UNKNOWN_OPTIONS[1].label,
      contexto: conflictosPr.error || "gh pr list falló",
    });
  }
  return bloqueantes;
}

// The last thing said at launch about each PR on the same files: number -> decision.
function saidAtLaunch(previas, conflictosPr) {
  const said = new Map();
  for (const c of conflictosPr.status === "conflict" ? conflictosPr.conflicts : []) {
    const d = (previas || []).findLast((p) => p.id === "pr-conflict" && p.prs.includes(c.number));
    if (d) said.set(c.number, d);
  }
  return said;
}

// What they added to it, for the worker, when the decision itself did not cover every PR.
function notasAlLanzar(previas, conflictosPr) {
  return [...saidAtLaunch(previas, conflictosPr)].filter(([, d]) => d.nota).map(([n, d]) => `Sobre el PR #${n}, dicho al lanzar: ${d.nota}`);
}

// What the person launching the run already decided about the PRs on the same files, when it answers for all of
// them with one voice. [] otherwise: a PR they did not name, or two answers that do not go together.
export function decidedAtLaunch(previas, conflictosPr) {
  const said = saidAtLaunch(previas, conflictosPr);
  const prs = (conflictosPr.conflicts || []).map((c) => c.number);
  const all = [...said.values()];
  const d = all.at(-1);
  if (!d || said.size < prs.length || all.some((x) => x.opcion !== d.opcion)) return [];
  // Stacking is on one branch, and one known to be of this repo.
  if (d.opcion === "stack" && (prs.length > 1 || conflictosPr.conflicts[0].fork !== false)) return [];
  return [
    {
      id: d.id,
      pregunta: `Otros PR abiertos cambian los mismos archivos (${prs.map((n) => `#${n}`).join(", ")}). ¿Cómo seguimos?`,
      respuesta: PR_CONFLICT_OPTIONS.find((o) => o.id === d.opcion).label,
      optionId: d.opcion,
      nota: [...new Set(all.map((x) => x.nota).filter(Boolean))].join(" · "),
      alLanzar: true,
    },
  ];
}

// A PR on the same files is not worth interrupting anyone when it is the only doubt and the advisor is sure
// that both can go on: a parked one, or a live one the policy leaves to it (`asesor`) if it also sees no reason
// to ask. What a person said at launch stands: "in parallel" counts as settled, anything else is asked again.
// Anything less than that is asked. null: ask.
export function settledByAdvisor({ veredicto, bloqueantes, conflictosPr, asesorias, previas = [] }) {
  if (veredicto !== "implementar" || bloqueantes.length !== 1 || bloqueantes[0].id !== "pr-conflict") return null;
  const said = saidAtLaunch(previas, conflictosPr);
  if ([...said.values()].some((d) => d.opcion !== "parallel")) return null;
  const open = conflictosPr.conflicts.filter((c) => !said.has(c.number));
  if (!open.length || !open.every((c) => c.parked === true || c.asesor === true)) return null;
  const a = asesorias.find((x) => x.blockerId === "pr-conflict");
  const parallel = PR_CONFLICT_OPTIONS.find((o) => o.id === "parallel");
  if (!a || a.ok !== true || a.sustituida || a.confianza !== "alta" || a.opcionRecomendada !== parallel.label) return null;
  if (open.some((c) => !c.parked) && a.veredicto !== "sobrebloqueo") return null;
  return { id: "pr-conflict", optionId: parallel.id, respuesta: parallel.label, explicacion: a.explicacion, prs: open.map((c) => c.number) };
}

// Sections only travel to draft-pr when this run read the repo's template: a model that fills them
// anyway in a repo without `prTemplate` must not switch a public repo's PR to the template body.
export function prForPublish(pr, withTemplate) {
  if (withTemplate) return pr;
  const { secciones, seccionChecks, ...rest } = pr;
  return rest;
}

export function definePreflightWorkflow(ctx) {
  const { T3, Effect, schemas } = ctx;
  const { workflow, step, stop, title, tags } = T3;

  const techLead = makeTechLeadNode(ctx);
  const adviseBlockers = makeBlockerAdvisorNode(ctx);
  const humanReview = makeHumanReviewNode(ctx);

  return workflow(
    "pre-check",
    {
      version: 1,
      payload: schemas.FactoryPayloadSchema,
      returns: schemas.PreflightResultSchema,
    },
    Effect.fn(function* (payload, run) {
      const rootRunId = payload.rootRunId || run.id;
      const cerradas = hardStayClearOf(payload.stayClearPaths);
      if (cerradas.errores.length) return yield* stop(`stayClearPaths inválidas en la petición: ${cerradas.errores.join(", ")}`);
      const loadedPolicy = yield* step(
        "cargar-politica",
        {
          returns: ctx.Schema.Struct({
            ok: ctx.Schema.Boolean,
            source: ctx.Schema.NullOr(ctx.Schema.String),
            baseBranch: ctx.Schema.NullOr(ctx.Schema.String),
            forge: ctx.Schema.NullOr(ctx.Schema.String),
            // Journaled so a replay asks for the PR template only if the first run did (optional: older runs).
            prTemplate: ctx.Schema.optional(ctx.Schema.Boolean),
            // Whom to ask about the doubts, for the same reason.
            asesor: ctx.Schema.optional(schemas.ModelChoiceSchema),
            reservas: ctx.Schema.optional(ctx.Schema.Array(schemas.ModelChoiceSchema)),
            hasChecks: ctx.Schema.Boolean,
            allowNoChecks: ctx.Schema.Boolean,
            error: ctx.Schema.NullOr(ctx.Schema.String),
          }),
        },
        Effect.sync(() => {
          try {
            const loaded = loadRepoPolicy(payload.project);
            const p = loaded.policy || {};
            const hasChecks =
              (Array.isArray(p.defaultChecks) && p.defaultChecks.length > 0) ||
              Boolean(typeof p.fullCheck === "string" && p.fullCheck.trim()) ||
              (Array.isArray(p.riskRules) &&
                p.riskRules.some(
                  (r) =>
                    (Array.isArray(r.checks) && r.checks.length > 0) ||
                    (Array.isArray(r.structuredChecks) && r.structuredChecks.length > 0),
                ));
            const allowNoChecks = p.allowNoChecks === true;
            const lentes = missingLenses(p.review, payload.project, typeof p.baseBranch === "string" ? p.baseBranch : "main");
            if (lentes.length) throw new Error(`review: no se pueden leer estas lentes: ${lentes.join(", ")}`);
            if (!hasChecks && !allowNoChecks) {
              return {
                ok: false,
                source: loaded.source,
                baseBranch: typeof p.baseBranch === "string" ? p.baseBranch : "main",
                forge: p.forge === "none" ? "none" : "github",
                hasChecks: false,
                allowNoChecks: false,
                error: "No hay checks configurados ni auto-detectados (allowNoChecks: false). Ejecuta: bun run policy:init <repo>",
              };
            }
            return {
              ok: true,
              source: loaded.source,
              baseBranch: typeof p.baseBranch === "string" ? p.baseBranch : "main",
              forge: p.forge === "none" ? "none" : "github",
              prTemplate: p.prTemplate === true,
              ...advisorModels(payload, p, ctx.defaultModels),
              hasChecks,
              allowNoChecks,
              error: null,
            };
          } catch (err) {
            return {
              ok: false,
              source: null,
              baseBranch: null,
              forge: null,
              hasChecks: false,
              allowNoChecks: false,
              error: String(err?.message || err),
            };
          }
        }),
      );
      if (!loadedPolicy.ok) {
        return yield* stop(`Política inválida: ${loadedPolicy.error}`);
      }
      // Load full policy in-memory only (never persist raw policy/env secrets in step result_json).
      let repoPolicy = {};
      try {
        repoPolicy = loadRepoPolicy(payload.project).policy || {};
      } catch (err) {
        return yield* stop(`Política inválida: ${String(err?.message || err)}`);
      }
      // The repo's PR template, when its policy asks for it: the Tech Lead fills it and the lint checks it.
      if (loadedPolicy.prTemplate === true && loadedPolicy.forge !== "none") {
        const spec = yield* step(
          "leer-plantilla-pr",
          {
            returns: ctx.Schema.NullOr(
              ctx.Schema.Struct({ path: ctx.Schema.String, text: ctx.Schema.String, headings: ctx.Schema.Array(ctx.Schema.String) }),
            ),
          },
          Effect.sync(() => readPrTemplate(payload.project, loadedPolicy.baseBranch || "main")),
        );
        if (spec) repoPolicy = { ...repoPolicy, prTemplateSpec: spec };
      }
      if (cerradas.paths.length) repoPolicy = { ...repoPolicy, hardStayClearPaths: cerradas.paths };
      const tagModel = techLead.labelOf(payload, repoPolicy);
      yield* title(`pre-check [${tagModel}]: ${payload.task.slice(0, 62)}`);
      yield* tags(["factory", "pre-check", tagModel]);

      // 1a. Tech Lead (solo lectura)
      let validacion = yield* techLead.run(payload, repoPolicy);

      // 1b. Lint determinista (0 tokens) + 1 autocorrección fail-closed
      let verificacion = yield* step(
        "verificar-handoff",
        { returns: schemas.VerifyResultSchema },
        Effect.sync(() => verifyHandoff(payload.project, validacion.value, repoPolicy)),
      );
      const planCorregido = !verificacion.ok;
      if (!verificacion.ok) {
        validacion = yield* techLead.fix(validacion.thread, verificacion.errores);
        verificacion = yield* step(
          "verificar-handoff-2",
          { returns: schemas.VerifyResultSchema },
          Effect.sync(() => verifyHandoff(payload.project, validacion.value, repoPolicy)),
        );
        if (!verificacion.ok) {
          return yield* stop(
            `Handoff inválido tras autocorrección: ${verificacion.errores.join(" | ")}`,
          );
        }
      }

      // 1c. Política del repo (suelo mínimo de riesgo, worker, options y checks)
      const politicaInicial = yield* step(
        "aplicar-politica",
        { returns: schemas.PoliticaSchema },
        Effect.try({
          try: () => applyPolicy(payload.project, validacion.value, { ...payload, rootRunId }),
          catch: (err) => new Error(String(err?.message || err)),
        }),
      );
      const devuelta = validacion.value.veredicto === "fueraDeAlcance";
      yield* Effect.sync(() => {
        writeArtifact(rootRunId, "handoff.json", validacion.value);
        // A returned task has no plan: no branch, risk or worker to record anywhere.
        writeArtifact(rootRunId, "policy.json", devuelta ? { ...politicaInicial, branch: null, riskLevel: null, worker: null } : politicaInicial);
        updateManifest(rootRunId, {
          policySource: politicaInicial.policySource,
          policyHash: policyHashOf(politicaInicial.policySource),
          taskId: politicaInicial.taskId || null,
          branch: devuelta ? null : politicaInicial.branch,
          riskLevel: devuelta ? null : politicaInicial.riskLevel,
        });
        appendEventOnce(rootRunId, `${run.id}:preflight.verified`, "preflight.verified", {
          veredicto: validacion.value.veredicto,
          ok: verificacion.ok,
          stats: verificacion.stats,
          riskLevel: devuelta ? null : politicaInicial.riskLevel,
          branch: devuelta ? null : politicaInicial.branch,
        });
      });
      // 1c'. Fuera de alcance: nobody is asked here. The run ends in Encargo and the reason goes to the
      // supervisor (final.json), who decides whether to ask the human, split it, answer it or drop it.
      if (devuelta && validacion.value.fueraDeAlcance) {
        const { partes, ...rest } = validacion.value.fueraDeAlcance;
        const fuera = Array.isArray(partes) && partes.length ? { ...rest, partes } : rest;
        yield* Effect.sync(() =>
          appendEventOnce(rootRunId, `${run.id}:preflight.out-of-scope`, "preflight.out-of-scope", {
            motivo: fuera.motivo,
            partes: Array.isArray(fuera.partes) ? fuera.partes.length : 0,
          }),
        );
        return {
          model: tagModel,
          veredicto: "fueraDeAlcance",
          accionFinal: "fuera_de_alcance",
          listaParaEjecutar: false,
          verificacion,
          politica: politicaInicial,
          // Not checked (there is no plan); "clear" so no reader turns it into a review question.
          conflictosPr: { status: "clear", error: "no comprobado: fuera de alcance", openPrCount: null, conflicts: [] },
          asesorias: [],
          validacion: {
            veredicto: "fueraDeAlcance",
            bloqueantes: [],
            confirmables: validacion.value.confirmables,
            notas: validacion.value.notas,
            fuentesConsultadas: validacion.value.fuentesConsultadas,
            fueraDeAlcance: fuera,
          },
          revision: null,
          planCorregido,
          fueraDeAlcance: fuera,
        };
      }

      // Runs recorded before this check replay without `viabilidad` and carry on as they did.
      if (politicaInicial.viabilidad && !politicaInicial.viabilidad.ok) {
        return yield* stop(`Plan inviable: ${politicaInicial.viabilidad.errores.join(" | ")}`);
      }

      // 1d. Conflictos con PRs abiertos (0 tokens; respeta forge: "none")
      const conflictosPr = yield* step(
        "detectar-conflictos",
        { returns: schemas.PrConflictsSchema },
        Effect.sync(() =>
          detectPrConflicts(
            payload.project,
            politicaInicial.allowedPaths,
            politicaInicial.prNumber,
            politicaInicial.forge || "github",
            repoPolicy.parkedPrDays ?? null,
            { modo: repoPolicy.activePrConflicts, askPaths: repoPolicy.activePrAskPaths },
          ),
        ),
      );

      const { veredicto, confirmables, notas, fuentesConsultadas } = validacion.value;
      const previas = decidedAtLaunch(payload.decisionesPrevias, conflictosPr);
      const dudas = reviewBlockers(validacion.value.bloqueantes, conflictosPr, payload.decisionesPrevias);
      let bloqueantes = dudas.filter((b) => !previas.some((p) => p.id === b.id));

      // 1e. Asesor paralelo (solo si hay bloqueantes reales antes de pedir revisión humana)
      // A run from before this was kept: its advisor as it was chosen then, and nobody in its place.
      const asesores = loadedPolicy.asesor ? { asesor: loadedPolicy.asesor, reservas: loadedPolicy.reservas } : { asesor: advisorModels(payload, repoPolicy, ctx.defaultModels).asesor };
      const asesorias = bloqueantes.length > 0 ? yield* adviseBlockers(payload, bloqueantes, validacion.value, asesores) : [];
      const resuelto = settledByAdvisor({ veredicto, bloqueantes, conflictosPr, asesorias, previas: payload.decisionesPrevias });
      if (resuelto) bloqueantes = [];
      const requiereRevision = veredicto !== "implementar" || bloqueantes.length > 0;
      yield* Effect.sync(() => {
        if (asesorias.length > 0) writeArtifact(rootRunId, "advice.json", asesorias);
        appendEventOnce(rootRunId, `${run.id}:preflight.conflicts`, "preflight.conflicts", {
          status: conflictosPr.status,
          openPrCount: conflictosPr.openPrCount,
          conflictCount: conflictosPr.conflicts.length,
          bloqueantes: bloqueantes.length,
          asesorias: asesorias.length,
          ...(resuelto ? { resueltoPorAsesor: resuelto.prs } : {}),
        });
      });

      // 1f. Revisión humana. Waiting for a person can outlast T3's event log (about a day): freeze the
      // Tech Lead's and the advisors' turns first. Best effort, it never blocks the review.
      if (requiereRevision) {
        // What the review asks, PR blockers included (handoff.json only has the Tech Lead's): the
        // supervisor relays these to the human.
        yield* Effect.sync(() => writeArtifact(rootRunId, "blockers.json", bloqueantes));
        yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:preflight.archived`, event: "preflight.archived" });
      }
      const respondida = requiereRevision ? yield* humanReview(bloqueantes, dudas.filter((b) => !bloqueantes.includes(b))) : null;
      // An answer to the same question given now replaces the one given at launch.
      const vigentes = previas.filter((p) => !respondida?.decisiones.some((d) => d.id === p.id));
      const revision = vigentes.length
        ? { ...(respondida || { accion: "implementar", alLanzar: true }), decisiones: [...vigentes, ...(respondida?.decisiones || [])] }
        : respondida;
      if (revision) {
        yield* Effect.sync(() => {
          writeArtifact(rootRunId, "revision.json", revision);
          appendEventOnce(rootRunId, `${run.id}:preflight.revision`, "preflight.revision", {
            accion: revision.accion,
            decisiones: revision.decisiones.map((d) => ({
              id: d.id,
              optionId: d.optionId || null,
              respuesta: d.respuesta,
              calidad: d.calidad || null,
            })),
          });
        });
      }

      const { politica, accionFinal } = applyConflictDecisions(politicaInicial, resuelto ? { decisiones: [resuelto] } : revision, conflictosPr);
      if (accionFinal === "encolar") {
        return yield* stop("encolado tras revisión de conflictos PR");
      }

      yield* Effect.sync(() => {
        writeArtifact(rootRunId, "policy.json", politica);
      });

      const scopeErrs = verifyScope({
        ...validacion.value,
        veredicto: "implementar",
        allowedPaths: politica.allowedPaths,
        stayClearPaths: politica.stayClearPaths,
      });
      if (scopeErrs.length > 0) {
        return yield* stop(`Alcance inválido para implementar: ${scopeErrs.join(" | ")}`);
      }

      return {
        model: tagModel,
        veredicto,
        accionFinal,
        listaParaEjecutar: true,
        verificacion,
        politica,
        conflictosPr,
        asesorias,
        validacion: {
          veredicto,
          bloqueantes,
          confirmables,
          notas: resuelto
            ? [...notas, ...conflictosPr.conflicts.map((c) => `El PR #${c.number}, ${c.parked ? "un borrador aparcado" : "abierto y en marcha"}, también cambia ${c.overlappingPaths.join(", ")}. Los dos siguen en paralelo: toca ahí solo lo que pide la tarea.`), ...notasAlLanzar(payload.decisionesPrevias, conflictosPr)]
            : notas,
          fuentesConsultadas,
          ...(validacion.value.pr ? { pr: prForPublish(validacion.value.pr, Boolean(repoPolicy.prTemplateSpec)) } : {}),
        },
        revision,
        planCorregido,
        ...(resuelto ? { decisionesAsesor: [{ id: resuelto.id, respuesta: resuelto.respuesta, prs: resuelto.prs, explicacion: resuelto.explicacion }] } : {}),
      };
    }),
  );
}
