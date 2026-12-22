// Stage 02 · Taller (`implementation`): isolated worktree (owned by rootRunId) + scoped worker execution.
import { ASKS } from "../../shared/questions.ts";
import { appendEventOnce, scopedArtifactPath, writeArtifact } from "../../shared/telemetry.ts";
import { makeScopeExpansionNode } from "./scope-expansion.ts";
import { makeWorkerNode, workerTimeout } from "./worker.ts";
import { prepareWorktree } from "./worktree.ts";

export function defineImplementationWorkflow(ctx) {
  const { T3, Effect, schemas } = ctx;
  const { workflow, step, stop, title, tags } = T3;
  const worker = makeWorkerNode(ctx);
  const expandScope = makeScopeExpansionNode(ctx);

  return workflow(
    "implementation",
    {
      version: 1,
      payload: schemas.ImplementationPayloadSchema,
      returns: schemas.ImplementationResultSchema,
      asks: ASKS.implementation,
    },
    Effect.fn(function* (payload, run) {
      const rootRunId = payload.rootRunId || run.id;
      const iteration = payload.iteration ?? 1;
      const ticket = payload.politica.taskId || payload.politica.branch;
      yield* title(`Taller [${payload.politica.worker.model}]: ${ticket}${iteration > 1 ? ` · arreglo de la inspección (${iteration})` : ""}${(payload.attempt ?? 1) > 1 ? " · arreglo de checks" : ""}`);
      yield* tags(["factory", "implementation", `R${payload.politica.riskLevel}`]);

      // 2a. Worktree owned by rootRunId + branch (supports `resumeWorktree` for 04 -> 02 rework)
      const checkout = yield* step(
        "prepare-worktree",
        { returns: schemas.CheckoutSchema },
        Effect.try({
          try: () =>
            prepareWorktree(payload.project, payload.politica, rootRunId, {
              resume: Boolean(payload.resumeWorktree),
            }),
          catch: (err) => new Error(String(err?.message || err)),
        }),
      );
      yield* Effect.sync(() => {
        writeArtifact(rootRunId, scopedArtifactPath("checkout.json", { iteration }), checkout);
        appendEventOnce(rootRunId, `${run.id}:implementation.worktree`, "implementation.worktree", {
          iteration,
          branch: checkout.branch,
          baseBranch: checkout.baseBranch,
          baseSha: checkout.baseSha,
          reused: checkout.reused,
          depsInstalled: checkout.depsInstalled,
        });
      });

      // 2b. Scoped worker agent inside existing_worktree
      let res = yield* worker.run(payload, checkout);
      // 2c. It asked for files outside the plan: a judge, an advisor or a person decides, and it goes on.
      let politica = payload.politica;
      if (res.outcome !== "failed") {
        const expanded = yield* expandScope(payload, run, checkout, res, { rootRunId, iteration, timeout: workerTimeout(payload.politica) });
        res = expanded.res;
        politica = expanded.politica;
      }
      if (res.outcome === "failed") {
        yield* Effect.sync(() =>
          appendEventOnce(rootRunId, `${run.id}:implementation.worker_failed`, "implementation.worker_failed", {
            iteration,
            reason: res.reason,
          }),
        );
        return yield* stop(`Worker falló: ${res.reason}`);
      }
      yield* Effect.sync(() => {
        writeArtifact(rootRunId, scopedArtifactPath((payload.attempt ?? 1) > 1 ? `worker-${payload.attempt}.json` : "worker.json", { iteration }), res.value);
        appendEventOnce(rootRunId, `${run.id}:implementation.worker_done`, "implementation.worker_done", {
          iteration,
          estado: res.value.estado,
          threadId: res.thread?.threadId || null,
        });
      });
      // On a check-fix pass, "not my doing" wins over "blocked": the run pauses for a human instead of stopping.
      const ajenoBloqueado = (payload.attempt ?? 1) > 1 && res.value.checkAjeno === true && res.value.estado === "bloqueado";
      if (res.value.estado === "ampliar") {
        return yield* stop(`Worker bloqueado: pidió ampliar el alcance y la política del repo no lo permite: ${(res.value.ampliaciones || []).map((a) => a.path).join(", ")}`);
      }
      if (res.value.estado === "bloqueado" && !ajenoBloqueado) {
        return yield* stop(
          `Worker bloqueado: ${(res.value.bloqueos || []).join(" | ") || res.value.resumen}`,
        );
      }
      const informe = ajenoBloqueado
        ? { ...res.value, estado: "implementado", bloqueos: [], resumen: `${res.value.resumen} (bloqueos: ${(res.value.bloqueos || []).join(" | ")})` }
        : res.value;

      return {
        checkout,
        workerThread: res.thread,
        worker: informe,
        ...(politica === payload.politica ? {} : { politica }),
      };
    }),
  );
}
