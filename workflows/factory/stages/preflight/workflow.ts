// Stage 1 (preflight): registered as child workflow "pre-check".
// Calls deterministic steps directly (no thin wrapper files).
import { appendEventOnce, policyHashOf, updateManifest, writeArtifact } from "../../shared/telemetry.ts";
import { makeBlockerAdvisorNode } from "./advise-blockers.ts";
import { applyPolicy } from "./apply-policy.ts";
import { detectPrConflicts } from "./detect-pr-conflicts.ts";
import { makeHumanReviewNode } from "./human-review.ts";
import { makeTechLeadNode } from "./tech-lead.ts";
import { verifyHandoff, verifyScope } from "./verify-handoff.ts";

export function definePreflightWorkflow(ctx) {
  const { T3, Effect, schemas } = ctx;
  const { workflow, step, stop, title, tags } = T3;

  const techLead = makeTechLeadNode(ctx);
  const adviseBlockers = makeBlockerAdvisorNode(ctx);
  const humanReview = makeHumanReviewNode(ctx);

  return workflow(
    "pre-check",
    { version: 1, payload: schemas.FactoryPayloadSchema },
    Effect.fn(function* (payload, run) {
      const rootRunId = payload.rootRunId || run.id;
      const tagModel = techLead.labelOf(payload);
      yield* title(`pre-check [${tagModel}]: ${payload.task.slice(0, 62)}`);
      yield* tags(["factory", "pre-check", tagModel]);

      // 1a. Tech Lead (solo lectura)
      let validacion = yield* techLead.run(payload);

      // 1b. Lint determinista (0 tokens) + 1 autocorrección fail-closed
      let verificacion = yield* step(
        "verificar-handoff",
        { returns: schemas.VerifyResultSchema },
        Effect.sync(() => verifyHandoff(payload.project, validacion.value)),
      );
      if (!verificacion.ok) {
        validacion = yield* techLead.fix(validacion.thread, verificacion.errores);
        verificacion = yield* step(
          "verificar-handoff-2",
          { returns: schemas.VerifyResultSchema },
          Effect.sync(() => verifyHandoff(payload.project, validacion.value)),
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
        Effect.sync(() => applyPolicy(payload.project, validacion.value, payload)),
      );
      yield* Effect.sync(() => {
        writeArtifact(rootRunId, "handoff.json", validacion.value);
        writeArtifact(rootRunId, "policy.json", politicaInicial);
        updateManifest(rootRunId, {
          policySource: politicaInicial.policySource,
          policyHash: policyHashOf(politicaInicial.policySource),
          taskId: politicaInicial.taskId || null,
          branch: politicaInicial.branch,
          riskLevel: politicaInicial.riskLevel,
        });
        appendEventOnce(rootRunId, `${run.id}:preflight.verified`, "preflight.verified", {
          veredicto: validacion.value.veredicto,
          ok: verificacion.ok,
          stats: verificacion.stats,
          riskLevel: politicaInicial.riskLevel,
          branch: politicaInicial.branch,
        });
      });

      // 1d. Conflictos con PRs abiertos (0 tokens; excluye el propio PR en review-fixes)
      const conflictosPr = yield* step(
        "detectar-conflictos",
        { returns: schemas.PrConflictsSchema },
        Effect.sync(() =>
          detectPrConflicts(payload.project, politicaInicial.allowedPaths, politicaInicial.prNumber),
        ),
      );

      const { veredicto, confirmables, notas, fuentesConsultadas } = validacion.value;
      const bloqueantes = [...validacion.value.bloqueantes];
      if (conflictosPr.status === "conflict") {
        bloqueantes.push({
          id: "pr-conflict",
          pregunta: `Hay ${conflictosPr.conflicts.length} PR(s) abierto(s) que tocan archivos de allowedPaths. ¿Cómo procedemos?`,
          consecuenciaSiFalla: "Riesgo de conflictos de merge o pisar cambios en vuelo de otro PR.",
          opciones: [
            "Esperar / encolar tras merge",
            "Apilar sobre la rama del PR",
            "Seguir en paralelo asumiendo rebase",
          ],
          recomendada: "Esperar / encolar tras merge",
          contexto: conflictosPr.conflicts
            .map((c) => `PR #${c.number} (${c.overlappingPaths.join(", ")})`)
            .join("; "),
        });
      } else if (conflictosPr.status === "unknown") {
        bloqueantes.push({
          id: "pr-conflict-unknown",
          pregunta: "No se pudieron comprobar los PRs abiertos con gh. ¿Continuamos igual?",
          consecuenciaSiFalla: "Podríamos editar archivos ya modificados en otro PR abierto.",
          opciones: ["Continuar sin verificar PRs", "Reintentar más tarde"],
          recomendada: "Reintentar más tarde",
          contexto: conflictosPr.error || "gh pr list falló",
        });
      }

      // 1e. Asesor paralelo Neon (solo si hay bloqueantes reales antes de pedir revisión humana)
      const requiereRevision = veredicto !== "implementar" || bloqueantes.length > 0;
      const asesorias =
        requiereRevision && bloqueantes.length > 0
          ? yield* adviseBlockers(payload, bloqueantes, validacion.value)
          : [];
      yield* Effect.sync(() => {
        if (asesorias.length > 0) writeArtifact(rootRunId, "advice.json", asesorias);
        appendEventOnce(rootRunId, `${run.id}:preflight.conflicts`, "preflight.conflicts", {
          status: conflictosPr.status,
          openPrCount: conflictosPr.openPrCount,
          conflictCount: conflictosPr.conflicts.length,
          bloqueantes: bloqueantes.length,
          asesorias: asesorias.length,
        });
      });

      // 1f. Revisión humana (con la recomendación y contexto extra de Neon)
      const revision = requiereRevision ? yield* humanReview(bloqueantes) : null;
      if (revision) {
        yield* Effect.sync(() => {
          writeArtifact(rootRunId, "revision.json", revision);
          appendEventOnce(rootRunId, `${run.id}:preflight.revision`, "preflight.revision", {
            accion: revision.accion,
            decisiones: revision.decisiones.map((d) => ({
              id: d.id,
              respuesta: d.respuesta,
              calidad: d.calidad || null,
            })),
          });
        });
      }

      // Apply human PR conflict decisions deterministically onto the policy
      const politica = {
        ...politicaInicial,
        stayClearPaths: [...politicaInicial.stayClearPaths],
      };
      let accionFinal = "implementar";
      if (revision) {
        const conflictDec = revision.decisiones.find((d) => d.id === "pr-conflict");
        if (conflictDec) {
          if (conflictDec.respuesta === "Esperar / encolar tras merge") {
            accionFinal = "encolar";
          } else if (conflictDec.respuesta === "Apilar sobre la rama del PR") {
            const firstPr = conflictosPr.conflicts[0];
            if (firstPr?.branch) {
              politica.baseBranch = firstPr.branch;
              politica.baseShaOverride = null; // Clear pinned SHA when stacking onto a PR branch
            }
          } else if (conflictDec.respuesta === "Seguir en paralelo asumiendo rebase") {
            const seen = new Set(politica.stayClearPaths);
            for (const c of conflictosPr.conflicts) {
              for (const op of c.otherPaths || []) {
                if (!seen.has(op) && !politica.allowedPaths.includes(op)) {
                  seen.add(op);
                  politica.stayClearPaths.push(op);
                }
              }
            }
          }
        }
        const unknownDec = revision.decisiones.find((d) => d.id === "pr-conflict-unknown");
        if (unknownDec && unknownDec.respuesta === "Reintentar más tarde") {
          accionFinal = "encolar";
        }
      }

      if (accionFinal === "encolar") {
        return yield* stop("encolado tras revisión de conflictos PR");
      }

      // Persist final effective policy (includes stacked baseBranch and injected stayClearPaths)
      yield* Effect.sync(() => {
        writeArtifact(rootRunId, "policy.json", politica);
      });

      // Final invariant: never advance to implementation with empty or invalid scope (e.g. approved yaResuelto/revisar)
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
        validacion: { veredicto, bloqueantes, confirmables, notas, fuentesConsultadas },
        revision,
      };
    }),
  );
}
