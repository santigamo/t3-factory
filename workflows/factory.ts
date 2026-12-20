// Software Factory — main composition (hot-reloaded by T3 Code).
// 6 faithful stations: preflight → implementation → validation → review → staging → release.
// Note: editing internal modules under ./factory/ requires restarting the T3 server.

import { makeSchemas } from "./factory/schemas.ts";
import { appendEventOnce, initRunTelemetry } from "./factory/shared/telemetry.ts";
import { defineImplementationWorkflow } from "./factory/stages/implementation/workflow.ts";
import { definePreflightWorkflow } from "./factory/stages/preflight/workflow.ts";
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
      return { ok: false, reason };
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
        res.outcome === "completed"
          ? `detenido en Encargo (${res.value.accionFinal})`
          : `Encargo ${res.outcome}: ${res.reason}`,
    });
    if (!pre.ok) return yield* T3.stop(pre.reason);

    // 02 · Taller (implementation)
    const impl = yield* runStage(
      "implementation",
      implementation,
      {
        project: payload.project,
        task: payload.task,
        rootRunId,
        iteration,
        resumeWorktree: iteration > 1,
        politica: pre.value.politica,
        validacion: pre.value.validacion,
        revision: pre.value.revision,
      },
      { rootRunId, runId: run.id, stage: "implementation", label: "Taller" },
    );
    if (!impl.ok) return yield* T3.stop(impl.reason);

    // 03 · Pruebas (validation — local pass; Incremento B adds cleanup, draft-pr, wait-ci)
    const val = yield* runStage(
      "validation",
      validation,
      {
        project: payload.project,
        task: payload.task,
        rootRunId,
        iteration,
        politica: pre.value.politica,
        implementation: impl.value,
      },
      { rootRunId, runId: run.id, stage: "validation", label: "Pruebas" },
    );
    if (!val.ok) return yield* T3.stop(val.reason);

    yield* Effect.sync(() =>
      appendEventOnce(rootRunId, `${run.id}:completed`, "factory.completed", {
        iteration,
        estado: val.value.status,
        branch: impl.value.checkout.branch,
        changedPaths: val.value.diff.changedPaths,
      }),
    );

    return {
      estado: val.value.status,
      checkout: impl.value.checkout,
      worker: impl.value.worker,
      validation: val.value,
    };
  }),
);
