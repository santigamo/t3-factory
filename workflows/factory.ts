// Software Factory — main composition (hot-reloaded by T3 Code).
// Stations run here: preflight → implementation → validation (up to a draft PR with CI green) → review
// (a panel that reads the published commit, only when the repo's policy has `review`).
// Staging and production belong to whoever supervises the run (reads artifacts/final.json).
// Note: editing internal modules under ./factory/ requires restarting the T3 server.

import { makeSchemas } from "./factory/schemas.ts";
import { archiveRun, freezeOnce } from "./factory/shared/archive.ts";
import { writeFinalReport } from "./factory/shared/final.ts";
import { formatFueraDeAlcance } from "./factory/shared/out-of-scope.ts";
import { appendEventOnce, initRunTelemetry } from "./factory/shared/telemetry.ts";
import { defineImplementationWorkflow } from "./factory/stages/implementation/workflow.ts";
import { definePreflightWorkflow } from "./factory/stages/preflight/workflow.ts";
import { checksFixFinding, keepNegativeTest } from "./factory/stages/validation/checks.ts";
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

function runStage(name, wf, payload, { rootRunId, runId, stage, label, accept = () => true, formatStop }) {
  return Effect.gen(function* () {
    const res = yield* T3.invoke(name, wf, payload);
    if (res.outcome !== "completed" || !accept(res.value)) {
      const reason = formatStop
        ? formatStop(res)
        : res.outcome === "completed"
          ? `detenido en ${label}`
          : `${label} ${res.outcome}: ${res.reason}`;
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${runId}:stopped:${stage}`, "factory.stopped", { stage, reason }),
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
    yield* T3.tags(["factory"]);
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
    const stopWith = (stopStage, reason, extra = {}) =>
      Effect.gen(function* () {
        const report = yield* Effect.sync(() =>
          writeFinalReport({ rootRunId, iteration, estado: "stopped", stopStage, stopReason: reason, preflight: pre.value || null, ...extra }),
        );
        // A PR opened before the stop (red CI, timeout) is what the run is about: link it here too.
        if (report.pr?.url && typeof T3.subject === "function") yield* T3.subject(report.pr.url);
        yield* archiveAtClose(rootRunId, run.id, `stopped:${stopStage}`);
        return yield* T3.stop(reason);
      });
    if (!pre.ok) return yield* stopWith("preflight", pre.reason);

    // 02 · Taller (implementation)
    // The plan in force: the Taller may widen its scope (policy `scopeExpansion`).
    let politica = pre.value.politica;
    const implPayload = {
      project: payload.project,
      task: payload.task,
      rootRunId,
      iteration,
      politica,
      validacion: pre.value.validacion,
      revision: pre.value.revision,
      ...(payload.advisorModel ? { advisorModel: payload.advisorModel } : {}),
    };
    let impl = yield* runStage(
      "implementation",
      implementation,
      { ...implPayload, resumeWorktree: iteration > 1 },
      { rootRunId, runId: run.id, stage: "implementation", label: "Taller" },
    );
    if (!impl.ok) return yield* stopWith("implementation", impl.reason);
    politica = impl.value.politica || politica;
    // The worker's turns are the costliest: freeze them before checks and a CI wait that can be long.
    yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:archived:implementation`, event: "implementation.archived" });

    // 03 · Pruebas (validation: local checks, then a draft PR and its CI)
    const valPayload = (implValue, attempt) => ({
      project: payload.project,
      task: payload.task,
      rootRunId,
      iteration,
      politica,
      implementation: implValue,
      ...(pre.value.validacion?.pr ? { pr: pre.value.validacion.pr } : {}),
      ...(attempt > 1 ? { attempt } : {}),
    });
    let val = yield* runStage("validation", validation, valPayload(impl.value, 1), {
      rootRunId,
      runId: run.id,
      stage: "validation",
      label: "Pruebas",
    });
    if (!val.ok) return yield* stopWith("validation", val.reason, { checkout: impl.value.checkout });

    // A check failed twice: back to the Taller once, in the same worktree, with the check's log, and
    // Pruebas again. Nothing was published yet (checks run before draft-pr).
    let arregloChecks = null;
    if (val.value.status === "checks_failed") {
      arregloChecks = { command: val.value.arreglar?.command || "?" };
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${run.id}:checks.fix`, "factory.checks_fix", { iteration, command: arregloChecks.command }),
      );
      const first = impl.value;
      const firstFingerprint = val.value.fingerprintAfter;
      impl = yield* runStage(
        "implementation-fix",
        implementation,
        { ...implPayload, politica, resumeWorktree: true, attempt: 2, findings: [checksFixFinding(val.value.arreglar, { ampliar: Boolean(politica.scopeExpansion) })] },
        { rootRunId, runId: run.id, stage: "implementation", label: "Taller (arreglo de checks)" },
      );
      if (!impl.ok) return yield* stopWith("implementation", impl.reason, { checkout: first.checkout, arregloChecks });
      politica = impl.value.politica || politica;
      // The negative test written in the first pass is still in the worktree: keep it if the fix forgot it.
      impl = { ...impl, value: keepNegativeTest(impl.value, first) };
      yield* freezeOnce(Effect, { rootRunId, key: `${run.id}:archived:implementation-fix`, event: "implementation.archived" });
      // The Taller judged the failure not its doing: if the same check fails again on the untouched
      // worktree the run pauses, it does not stop.
      const ajeno = impl.value.worker?.checkAjeno === true;
      if (ajeno) arregloChecks = { ...arregloChecks, ajeno: true };
      const ajenoPayload = ajeno ? { ajeno: { command: arregloChecks.command, fingerprint: firstFingerprint } } : {};
      val = yield* runStage("validation-fix", validation, { ...valPayload(impl.value, 2), ...ajenoPayload }, {
        rootRunId,
        runId: run.id,
        stage: "validation",
        label: "Pruebas (tras el arreglo)",
      });
      if (!val.ok) return yield* stopWith("validation", val.reason, { checkout: impl.value.checkout, arregloChecks });
      // Said "not my doing" but changed the worktree anyway: the report says what happened, not what it claimed.
      if (ajeno && val.value.fingerprintAfter !== firstFingerprint) arregloChecks = { ...arregloChecks, ajeno: false, tocoWorktree: true };
    }
    // The run is about its PR: link it so T3 shows it on the run.
    if (val.value.publish?.prUrl && typeof T3.subject === "function") yield* T3.subject(val.value.publish.prUrl);

    // 04 · Inspección: reads what was published and changes nothing. Open findings block the merge.
    let inspeccion = null;
    if (politica.inspeccion && val.value.publish) {
      const rev = yield* runStage(
        "review",
        review,
        {
          project: payload.project,
          task: payload.task,
          rootRunId,
          iteration,
          politica,
          checkout: impl.value.checkout,
          publish: val.value.publish,
          changedPaths: val.value.diff.changedPaths,
          decisiones: (pre.value.revision?.decisiones || []).map((d) => ({ pregunta: d.pregunta, respuesta: d.respuesta, nota: d.nota || "" })),
        },
        { rootRunId, runId: run.id, stage: "review", label: "Inspección" },
      );
      if (!rev.ok) return yield* stopWith("review", rev.reason, { preflight: { ...pre.value, politica }, checkout: impl.value.checkout, validation: val.value, arregloChecks });
      inspeccion = rev.value;
    }

    yield* Effect.sync(() =>
      appendEventOnce(rootRunId, `${run.id}:completed`, "factory.completed", {
        iteration,
        estado: val.value.status,
        branch: impl.value.checkout.branch,
        changedPaths: val.value.diff.changedPaths,
        pr: val.value.publish?.prUrl || null,
      }),
    );
    const final = yield* Effect.sync(() =>
      writeFinalReport({ rootRunId, iteration, estado: val.value.status, preflight: { ...pre.value, politica }, checkout: impl.value.checkout, validation: val.value, arregloChecks, inspeccion }),
    );
    yield* archiveAtClose(rootRunId, run.id, "completed");

    return {
      estado: val.value.status,
      final,
      checkout: impl.value.checkout,
      worker: impl.value.worker,
      validation: val.value,
    };
  }),
);
