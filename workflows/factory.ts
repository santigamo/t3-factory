// Software Factory — main composition (hot-reloaded by T3 Code).
// Stations run here: preflight → implementation → validation (up to a draft PR with CI green) → review
// (a panel that reads the published commit, only when the repo's policy has `review`), and once back from
// review to implementation when the policy allows a fix round.
// Staging and production belong to whoever supervises the run (reads artifacts/final.json).
// Note: editing internal modules under ./factory/ requires restarting the T3 server.

import { basename } from "node:path";
import { makeSchemas } from "./factory/schemas.ts";
import { archiveRun, freezeOnce } from "./factory/shared/archive.ts";
import { readRunJson, sinSubirTexto, unpublishedWork, wasPublished, writeFinalReport } from "./factory/shared/final.ts";
import { foldDelivery, initialDelivery } from "./factory/shared/delivery.ts";
import { formatFueraDeAlcance } from "./factory/shared/out-of-scope.ts";
import { makeUsageSchema, runUsage } from "./factory/shared/usage.ts";
import { appendEventOnce, initRunTelemetry, scopedArtifactPath } from "./factory/shared/telemetry.ts";
import { defineImplementationWorkflow } from "./factory/stages/implementation/workflow.ts";
import { deriveTaskId } from "./factory/stages/preflight/apply-policy.ts";
import { definePreflightWorkflow } from "./factory/stages/preflight/workflow.ts";
import { checksFixFinding, keepNegativeTest } from "./factory/stages/validation/checks.ts";
import { reviewFixFinding } from "./factory/stages/review/prompts.ts";
import { defineReviewWorkflow } from "./factory/stages/review/workflow.ts";
import { defineValidationWorkflow } from "./factory/stages/validation/workflow.ts";

const DEFAULT_MODELS = {
  techLead: {
    instanceId: "antigravity",
    model: "gemini-helium",
    options: [{ id: "thought_level", value: "high" }],
  },
  advisor: {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  },
};

const ctx = {
  T3,
  Effect,
  Schema,
  Option,
  schemas: makeSchemas(Schema),
  defaultModels: DEFAULT_MODELS,
};

const preflight = definePreflightWorkflow(ctx);
const implementation = defineImplementationWorkflow(ctx);
const validation = defineValidationWorkflow(ctx);
const review = defineReviewWorkflow(ctx);

// T3 compacts its event log after about a day: freeze the run's metrics and conversations at every
// exit (best effort, never changes how the run ends) and refresh the global index.
function archiveAtClose(rootRunId, runId, exit) {
  return freezeOnce(Effect, {
    rootRunId,
    key: `${runId}:archived:${exit}`,
    event: "factory.archived",
    archive: (signal) => archiveRun(rootRunId, { signal }),
  });
}

// The last step of every run, however it ends: what it used, where T3 can show it.
const usoSchema = makeUsageSchema(Schema);
const leaveUsage = (rootRunId) => T3.step("resumen-uso", { returns: usoSchema }, Effect.tryPromise({ try: () => runUsage(rootRunId), catch: (err) => new Error(String(err?.message || err)) }));

function runStage(name, wf, payload, { rootRunId, runId, stage, label, accept = () => true, formatStop, event = "factory.stopped" }) {
  return Effect.gen(function* () {
    const res = yield* T3.invoke(name, wf, payload);
    if (res.outcome !== "completed" || !accept(res.value)) {
      const reason = formatStop
        ? formatStop(res)
        : res.outcome === "completed"
          ? `detenido en ${label}`
          : `${label} ${res.outcome}: ${res.reason}`;
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${runId}:stopped:${stage}`, event, { stage, reason }),
      );
      // A stage that completed but was not accepted (out of scope) still hands its result to the final report.
      return { ok: false, reason, value: res.outcome === "completed" ? res.value : undefined };
    }
    return { ok: true, value: res.value };
  });
}

T3.workflow(
  "factory",
  { version: 1, payload: ctx.schemas.FactoryPayloadSchema },
  Effect.fn(function* (payload, run) {
    const rootRunId = payload.rootRunId || run.id;
    const iteration = payload.iteration ?? 1;
    yield* T3.title(`factory: ${payload.task.slice(0, 74)}`);
    // What a list needs to put the tries of a task together, and to tell one repo from another.
    const tarea = deriveTaskId(payload);
    yield* T3.tags(["factory", `repo:${basename(payload.project)}`, ...(tarea ? [`tarea:${tarea}`] : [])]);
    yield* Effect.sync(() =>
      initRunTelemetry(rootRunId, payload, { defaultModels: DEFAULT_MODELS }),
    );

    // 01 · Encargo (preflight -> child workflow "pre-check")
    const pre = yield* runStage("pre-check", preflight, { ...payload, rootRunId, iteration }, {
      rootRunId,
      runId: run.id,
      stage: "preflight",
      label: "Encargo",
      accept: (v) => v.accionFinal === "implementar",
      formatStop: (res) =>
        res.outcome !== "completed"
          ? `Encargo ${res.outcome}: ${res.reason}`
          : res.value.accionFinal === "fuera_de_alcance"
            ? formatFueraDeAlcance(res.value.fueraDeAlcance)
            : `detenido en Encargo (${res.value.accionFinal})`,
    });
    // What stays only in the worktree when a round does not reach the PR. Asked once per run, kept in its step.
    const loQueQueda = (checkout, it, ref = null) =>
      T3.step(
        "trabajo-sin-subir",
        { returns: Schema.NullOr(Schema.Struct({ worktree: Schema.String, archivos: Schema.Array(Schema.String), total: Schema.NullOr(Schema.Number) })) },
        Effect.sync(() => {
          const donde = checkout || readRunJson(rootRunId, `artifacts/${scopedArtifactPath("checkout.json", { iteration: it })}`);
          const subido = readRunJson(rootRunId, `artifacts/${scopedArtifactPath("pr.json", { iteration: it })}`)?.commitSha;
          return donde ? unpublishedWork(donde.path, subido || ref || donde.baseSha) : null;
        }),
      );
    const stopWith = (stopStage, reason, extra = {}) =>
      Effect.gen(function* () {
        const sinSubir = stopStage === "preflight" ? null : yield* loQueQueda(extra.checkout, extra.iteration ?? iteration);
        const report = yield* Effect.sync(() =>
          writeFinalReport({ rootRunId, iteration, estado: "stopped", stopStage, stopReason: reason, preflight: pre.value || null, sinSubir, ...extra }),
        );
        // A PR opened before the stop (red CI, timeout) is what the run is about: link it here too.
        if (report.pr?.url && typeof T3.subject === "function") yield* T3.subject(report.pr.url);
        yield* archiveAtClose(rootRunId, run.id, `stopped:${stopStage}`);
        yield* leaveUsage(rootRunId);
        return yield* T3.stop(sinSubir ? `${reason} (${sinSubirTexto(sinSubir)})` : reason);
      });
    if (!pre.ok) return yield* stopWith("preflight", pre.reason);

    // 02 · Taller and 03 · Pruebas. The first round and the fix round after 04 go through here: `sfx`
    // keeps their stages apart in T3's journal. `politica` is the plan in force: the Taller may widen it.
    const tallerYPruebas = ({ it, sfx = "", politica: plan, implExtra = {}, valExtra = {}, previa = null, entrega: antes = initialDelivery(pre.value.validacion?.pr) }) =>
      Effect.gen(function* () {
        let politica = plan;
        // The PR's text in force: every pass of the Taller reads the last one and may correct it.
        let entrega = antes;
        const conTexto = () => ({ ...pre.value.validacion, ...(entrega.pr ? { pr: entrega.pr } : {}) });
        const event = sfx ? "factory.rework_failed" : "factory.stopped";
        const at = (stage, label) => ({ rootRunId, runId: run.id, stage: `${stage}${sfx}`, label, event });
        const implPayload = {
          project: payload.project,
          task: payload.task,
          rootRunId,
          iteration: it,
          validacion: conTexto(),
          revision: pre.value.revision,
          ...(payload.advisorModel ? { advisorModel: payload.advisorModel } : {}),
          ...implExtra,
        };
        let impl = yield* runStage(`implementation${sfx}`, implementation, { resumeWorktree: it > 1, ...implPayload, politica }, at("implementation", "Taller"));
        if (!impl.ok) return { ok: false, stage: "implementation", reason: impl.reason, politica, entrega };
        entrega = foldDelivery(entrega, impl.value.worker);
        politica = impl.value.politica || politica;
        // The negative test of an earlier round is still in the worktree: keep it if this one forgot it.
        if (previa) impl = { ...impl, value: keepNegativeTest(impl.value, previa) };
        // The worker's turns are the costliest: freeze them before checks and a CI wait that can be long.
        yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:archived:implementation${sfx}`, event: "implementation.archived" });

        // 03 · Pruebas (validation: local checks, then a draft PR and its CI)
        const valPayload = (implValue, attempt) => ({
          project: payload.project,
          task: payload.task,
          rootRunId,
          iteration: it,
          politica,
          implementation: implValue,
          ...(entrega.pr ? { pr: entrega.pr } : {}),
          ...(entrega.desvios.length || entrega.pruebas.length || entrega.pr !== entrega.prPlan ? { entrega: { desvios: entrega.desvios, pruebas: entrega.pruebas, ...(entrega.pr !== entrega.prPlan ? { prPlan: entrega.prPlan } : {}) } } : {}),
          ...(attempt > 1 ? { attempt } : {}),
          ...valExtra,
        });
        let val = yield* runStage(`validation${sfx}`, validation, valPayload(impl.value, 1), at("validation", "Pruebas"));
        if (!val.ok) return { ok: false, stage: "validation", reason: val.reason, politica, entrega, checkout: impl.value.checkout };

        // A check failed twice: back to the Taller once, in the same worktree, with the check's log, and
        // Pruebas again. Nothing was published yet (checks run before draft-pr).
        let arregloChecks = null;
        if (val.value.status === "checks_failed") {
          arregloChecks = { command: val.value.arreglar?.command || "?" };
          yield* Effect.sync(() =>
            appendEventOnce(rootRunId, `${run.id}:checks.fix${sfx}`, "factory.checks_fix", { iteration: it, command: arregloChecks.command }),
          );
          const first = impl.value;
          const firstFingerprint = val.value.fingerprintAfter;
          impl = yield* runStage(
            `implementation-fix${sfx}`,
            implementation,
            { ...implPayload, validacion: conTexto(), politica, resumeWorktree: true, attempt: 2, findings: [...(implExtra.findings || []), checksFixFinding(val.value.arreglar, { ampliar: Boolean(politica.scopeExpansion) })] },
            at("implementation", "Taller (arreglo de checks)"),
          );
          if (!impl.ok) return { ok: false, stage: "implementation", reason: impl.reason, politica, entrega, checkout: first.checkout, arregloChecks };
          entrega = foldDelivery(entrega, impl.value.worker);
          politica = impl.value.politica || politica;
          impl = { ...impl, value: keepNegativeTest(impl.value, first) };
          yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:archived:implementation-fix${sfx}`, event: "implementation.archived" });
          // The Taller judged the failure not its doing: if the same check fails again on the untouched
          // worktree the run pauses, it does not stop.
          const ajeno = impl.value.worker?.checkAjeno === true;
          if (ajeno) arregloChecks = { ...arregloChecks, ajeno: true };
          const ajenoPayload = ajeno ? { ajeno: { command: arregloChecks.command, fingerprint: firstFingerprint } } : {};
          val = yield* runStage(`validation-fix${sfx}`, validation, { ...valPayload(impl.value, 2), ...ajenoPayload }, at("validation", "Pruebas (tras el arreglo)"));
          if (!val.ok) return { ok: false, stage: "validation", reason: val.reason, politica, entrega, checkout: impl.value.checkout, arregloChecks };
          // Said "not my doing" but changed the worktree anyway: the report says what happened, not what it claimed.
          if (ajeno && val.value.fingerprintAfter !== firstFingerprint) arregloChecks = { ...arregloChecks, ajeno: false, tocoWorktree: true };
        }
        return { ok: true, impl: impl.value, val: val.value, politica, entrega, arregloChecks };
      });

    // 04 · Inspección: reads what was published and changes nothing. Open findings block the merge.
    const inspeccionar = (ronda, it, sfx = "", segunda = null) =>
      runStage(
        `review${sfx}`,
        review,
        {
          project: payload.project,
          task: payload.task,
          rootRunId,
          iteration: it,
          politica: ronda.politica,
          checkout: ronda.impl.checkout,
          publish: ronda.val.publish,
          changedPaths: ronda.val.diff.changedPaths,
          decisiones: (pre.value.revision?.decisiones || []).map((d) => ({ pregunta: d.pregunta, respuesta: d.respuesta, nota: d.nota || "" })),
          pruebaNegativa: {
            status: ronda.val.diff.negativeTestStatus || "missing",
            path: ronda.impl.worker?.pruebaNegativa?.path || "",
            nombre: ronda.impl.worker?.pruebaNegativa?.nombre || "",
          },
          ...(ronda.val.proteccion ? { proteccion: ronda.val.proteccion } : {}),
          ...(segunda ? { segunda } : {}),
        },
        { rootRunId, runId: run.id, stage: `review${sfx}`, label: "Inspección" },
      );
    // What the final report needs from a round, finished or not.
    const partes = (r, it) => ({
      iteration: it,
      preflight: { ...pre.value, politica: r.politica },
      checkout: r.impl?.checkout || r.checkout,
      ...(r.val ? { validation: r.val } : {}),
      arregloChecks: r.arregloChecks || null,
      entrega: r.entrega || null,
    });

    let ronda = yield* tallerYPruebas({ it: iteration, politica: pre.value.politica });
    if (!ronda.ok) return yield* stopWith(ronda.stage, ronda.reason, partes(ronda, iteration));
    let it = iteration;
    let inspeccion = null;
    let vuelta = null;
    let sinSubir = null;
    if (ronda.politica.inspeccion && ronda.val.publish) {
      const rev = yield* inspeccionar(ronda, iteration);
      if (!rev.ok) return yield* stopWith("review", rev.reason, partes(ronda, iteration));
      inspeccion = rev.value;

      // 04 -> 02, once: what the review confirmed goes back to the Taller, on the same branch and PR, and
      // a second pass looks at the fix only.
      const ids = new Map((inspeccion.arreglar || []).map((a) => [a.id, a]));
      if (ids.size) {
        const abiertos = [...inspeccion.confirmados, ...inspeccion.sinComprobar];
        const enviados = abiertos.filter((h) => ids.has(h.id)).map((h) => ({ ...h, ...(ids.get(h.id).nota ? { nota: ids.get(h.id).nota } : {}), ...(ids.get(h.id).abre ? { abre: ids.get(h.id).abre } : {}) })).concat(inspeccion.menoresArreglar || []);
        const anterior = ronda.val.publish;
        const zonasAbiertas = [...ids.values()].flatMap((a) => (a.abre || []).map((patron) => ({ patron, por: a.id })));
        const noAbre = [...ids.values()].flatMap((a) => a.noAbre || []);
        const opcionales = enviados.filter((h) => h.opcional).map((h) => h.id);
        vuelta = { hallazgos: enviados.map((h) => h.id), ...(opcionales.length ? { opcionales } : {}), ...(zonasAbiertas.length ? { abre: zonasAbiertas } : {}), ...(noAbre.length ? { noAbre } : {}), commitAnterior: anterior.commitSha };
        yield* Effect.sync(() => appendEventOnce(rootRunId, `${run.id}:rework`, "factory.rework", { iteration: it + 1, hallazgos: vuelta.hallazgos }));
        const nueva = yield* tallerYPruebas({
          it: iteration + 1,
          sfx: "-r2",
          politica: zonasAbiertas.length ? { ...ronda.politica, zonasAbiertas } : ronda.politica,
          previa: ronda.impl,
          entrega: ronda.entrega,
          implExtra: { resumeWorktree: true, findings: [reviewFixFinding(enviados, anterior.commitSha, inspeccion.aceptados || [])] },
          valExtra: { diffBase: ronda.impl.checkout.baseSha, expectedHead: anterior.commitSha, prPrevio: { number: anterior.prNumber, url: anterior.prUrl, ...(anterior.bodySha ? { bodySha: anterior.bodySha } : {}) } },
        });
        // A check fixed in the first round is still something this run did.
        const arregloChecks = nueva.arregloChecks || ronda.arregloChecks;
        if (!nueva.ok) {
          // Whether the fix reached the PR decides what the run is about: the delivery that was reviewed,
          // still there with its findings open, or a new commit that did not pass.
          const publicado = yield* T3.step("vuelta-publicada", { returns: Schema.Boolean }, Effect.sync(() => wasPublished(rootRunId, iteration + 1)));
          vuelta = { ...vuelta, estado: "fallida", motivo: `${nueva.stage}: ${nueva.reason}` };
          if (!publicado) sinSubir = yield* loQueQueda(ronda.impl.checkout, iteration, anterior.commitSha);
          if (publicado) return yield* stopWith(nueva.stage, nueva.reason, { ...partes({ ...nueva, arregloChecks }, iteration + 1), vuelta });
        } else {
          it = iteration + 1;
          vuelta = { ...vuelta, estado: "hecha" };
          const primera = inspeccion;
          const deUnMenor = new Set((primera.menoresArreglar || []).flatMap((h) => [h.id, ...(h.juntos || [])]));
          ronda = { ...nueva, arregloChecks };
          const rev2 = yield* inspeccionar(ronda, it, "-r2", {
            commitAnterior: anterior.commitSha,
            nivel: primera.nivel,
            arreglados: enviados,
            confirmados: primera.confirmados.filter((h) => !ids.has(h.id)),
            sinComprobar: primera.sinComprobar.filter((h) => !ids.has(h.id)),
            aceptados: primera.aceptados || [],
            rebajados: (primera.rebajados || []).filter((h) => !deUnMenor.has(h.id)),
          });
          if (!rev2.ok) return yield* stopWith("review", rev2.reason, { ...partes(ronda, it), vuelta });
          inspeccion = rev2.value;
        }
      }
    }
    const { impl, val, politica, entrega, arregloChecks } = ronda;
    // The run is about its PR: link it so T3 shows it on the run.
    if (val.publish?.prUrl && typeof T3.subject === "function") yield* T3.subject(val.publish.prUrl);

    yield* Effect.sync(() =>
      appendEventOnce(rootRunId, `${run.id}:completed`, "factory.completed", {
        iteration: it,
        estado: val.status,
        branch: impl.checkout.branch,
        changedPaths: val.diff.changedPaths,
        pr: val.publish?.prUrl || null,
      }),
    );
    const final = yield* Effect.sync(() =>
      writeFinalReport({ rootRunId, iteration: it, estado: val.status, preflight: { ...pre.value, politica }, checkout: impl.checkout, validation: val, arregloChecks, inspeccion, vuelta, entrega, sinSubir }),
    );
    yield* archiveAtClose(rootRunId, run.id, "completed");
    yield* leaveUsage(rootRunId);

    // First, because T3's list shows the first thing a result says: the run ends well, but its fix did not get there.
    const aviso = vuelta?.estado === "fallida" ? `la vuelta al Taller no llegó al PR (${vuelta.motivo})${sinSubir ? `; ${sinSubirTexto(sinSubir)}` : ""}` : null;
    return {
      ...(aviso ? { aviso } : {}),
      estado: val.status,
      final,
      checkout: impl.checkout,
      worker: impl.worker,
      validation: val,
    };
  }),
);
