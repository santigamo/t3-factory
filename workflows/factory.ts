// Software Factory — main composition (hot-reloaded by T3 Code).
// 6 faithful stations: preflight → implementation → validation → review → staging → release.
// Edit default models here; stage implementations live under ./factory/stages/*.
// Note: editing files inside ./factory/ requires restarting the T3 server.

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

T3.workflow(
  "factory",
  { version: 1, payload: ctx.schemas.FactoryPayloadSchema },
  Effect.fn(function* (payload, run) {
    const rootRunId = payload.rootRunId || run.id;
    yield* T3.title(`factory: ${payload.task.slice(0, 74)}`);
    yield* T3.tags(["factory"]);
    yield* Effect.sync(() =>
      initRunTelemetry(rootRunId, payload, { defaultModels: DEFAULT_MODELS }),
    );

    const childPayload = { ...payload, rootRunId };

    // 01 · Encargo (preflight -> child workflow "pre-check")
    const pre = yield* T3.invoke("pre-check", preflight, childPayload);
    if (pre.outcome !== "completed" || pre.value.accionFinal !== "implementar") {
      const reason =
        pre.outcome === "completed"
          ? `detenido en Encargo (${pre.value.accionFinal})`
          : `Encargo ${pre.outcome}: ${pre.reason}`;
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${run.id}:stopped:preflight`, "factory.stopped", { stage: "preflight", reason }),
      );
      return yield* T3.stop(reason);
    }

    const handoff = {
      project: payload.project,
      task: payload.task,
      rootRunId,
      politica: pre.value.politica,
      validacion: pre.value.validacion,
      revision: pre.value.revision,
    };

    // 02 · Taller (implementation)
    const impl = yield* T3.invoke("implementation", implementation, handoff);
    if (impl.outcome !== "completed") {
      const reason = `Taller ${impl.outcome}: ${impl.reason}`;
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${run.id}:stopped:implementation`, "factory.stopped", { stage: "implementation", reason }),
      );
      return yield* T3.stop(reason);
    }

    // 03 · Pruebas (validation — local pass in Incremento A)
    const val = yield* T3.invoke("validation", validation, {
      project: payload.project,
      task: payload.task,
      rootRunId,
      politica: pre.value.politica,
      implementation: impl.value,
    });
    if (val.outcome !== "completed") {
      const reason = `Pruebas ${val.outcome}: ${val.reason}`;
      yield* Effect.sync(() =>
        appendEventOnce(rootRunId, `${run.id}:stopped:validation`, "factory.stopped", { stage: "validation", reason }),
      );
      return yield* T3.stop(reason);
    }

    yield* Effect.sync(() =>
      appendEventOnce(rootRunId, `${run.id}:completed`, "factory.completed", {
        estado: val.value.status,
        branch: impl.value.checkout.branch,
        changedPaths: val.value.diff.changedPaths,
      }),
    );

    // Next:
    // - Incremento B: cleanup (deslop), draft-pr, wait-ci inside stage 03 (validation)
    // - Incremento C: stage 04 (review) + single 04→02 rework loop using distinct invoke names
    //   ("implementation-fix", "validation-fix", "review-fix")

    return {
      estado: val.value.status,
      checkout: impl.value.checkout,
      worker: impl.value.worker,
      validation: val.value,
    };
  }),
);
