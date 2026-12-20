import { describe, expect, test } from "bun:test";
import {
  artifactLabel,
  artifactsForStep,
  buildRunTrace,
  checkLogPath,
  parseResult,
  runLevelArtifacts,
  stepSummary,
} from "../apps/factory-ui/src/lib/runDetail.js";

// Same shape as ~/.t3/workflows/factory/topology.json (trimmed).
const topology = {
  stages: [
    {
      id: "preflight",
      label: "01 · Encargo",
      status: "active",
      steps: [
        { id: "cargar-politica", kind: "deterministic" },
        { id: "tech-lead", kind: "agent" },
        { id: "verificar-handoff", kind: "deterministic" },
        { id: "tech-lead-fix", kind: "agent", conditional: true },
        { id: "advise-blockers", kind: "agent", conditional: true },
        { id: "revision-humana", kind: "human", conditional: true },
      ],
    },
    {
      id: "implementation",
      label: "02 · Taller",
      status: "active",
      steps: [
        { id: "prepare-worktree", kind: "deterministic" },
        { id: "implement", kind: "agent" },
      ],
    },
    {
      id: "validation",
      label: "03 · Pruebas",
      status: "active",
      steps: [
        { id: "verify-diff", kind: "deterministic" },
        { id: "cleanup", kind: "agent", status: "planned" },
        { id: "checks", kind: "deterministic" },
        { id: "fingerprint-after", kind: "deterministic" },
      ],
    },
    { id: "review", label: "04 · Inspección", status: "planned", steps: [{ id: "review-panel", kind: "agent" }] },
  ],
};

const step = (name, result, o = {}) => ({
  name,
  kind: "step",
  status: "completed",
  attempts: 1,
  startedAt: "2026-12-20T15:55:00Z",
  endedAt: "2026-12-20T15:55:01Z",
  durationMs: 1000,
  result,
  ...o,
});

const preflightOk = [
  step("cargar-politica", { ok: true, source: "/x/policies/acme.json" }),
  step("tech-lead", { veredicto: "implementar", bloqueantes: [] }, { threadId: "workflow:abc" }),
  step("verificar-handoff", { ok: true, errores: [], avisos: [] }),
];
const implOk = [step("prepare-worktree", { branch: "feat/x" }), step("implement", { estado: "implementado" })];
const checksOk = JSON.stringify({ ok: true, results: [{ command: "bun run lint", ok: true, exitCode: 0 }] });

const ids = (trace) => trace.stages.map((s) => [s.id, s.status, s.steps.map((x) => `${x.id}:${x.status}`)]);

describe("buildRunTrace", () => {
  test("completed run: every visible stage done, planned stages and steps and unrun conditionals hidden", () => {
    const run = {
      status: "completed",
      openWaits: [],
      childSteps: [...preflightOk, ...implOk, step("verify-diff", { ok: true, changedPaths: ["a.ts"] }), step("checks", checksOk), step("fingerprint-after", { ok: true })],
    };
    const t = buildRunTrace(run, topology);
    expect(ids(t)).toEqual([
      ["preflight", "done", ["cargar-politica:completed", "tech-lead:completed", "verificar-handoff:completed"]],
      ["implementation", "done", ["prepare-worktree:completed", "implement:completed"]],
      ["validation", "done", ["verify-diff:completed", "checks:completed", "fingerprint-after:completed"]],
    ]);
    expect(t.focusStepId).toBeNull();
  });

  test("a step whose result says ok:false fails its stage, and the steps after it read as not run", () => {
    const run = {
      status: "stopped",
      detail: "Pruebas stopped: verify-diff falló: falta la prueba negativa",
      openWaits: [],
      childSteps: [...preflightOk, ...implOk, step("verify-diff", { ok: false, violations: ["falta la prueba negativa"], changedPaths: [] })],
    };
    const t = buildRunTrace(run, topology);
    const validation = t.stages.find((s) => s.id === "validation");
    expect(validation.status).toBe("failed");
    expect(validation.steps.map((s) => s.status)).toEqual(["failed", "skipped", "skipped"]);
    expect(t.focusStepId).toBe("verify-diff");
    expect(validation.steps[0].summary).toBe("1 problema");
  });

  test("an open human wait is the focus even if it has no step row yet; later stages are pending", () => {
    const run = {
      status: "waiting",
      openWaits: [{ name: "revision-humana" }],
      childSteps: [...preflightOk, step("advise-blockers", [{ blockerId: "B1" }, { blockerId: "B2" }])],
    };
    const t = buildRunTrace(run, topology);
    expect(t.focusStepId).toBe("revision-humana");
    const pre = t.stages[0];
    expect(pre.status).toBe("waiting");
    expect(pre.steps.at(-1)).toMatchObject({ id: "revision-humana", status: "waiting", summary: "decide cómo seguir" });
    expect(pre.steps.find((s) => s.id === "advise-blockers").summary).toBe("2 consejos");
    expect(t.stages.slice(1).map((s) => s.status)).toEqual(["pending", "pending"]);
  });

  test("a run cancelled mid-step shows that step as cancelled, not as still running", () => {
    const run = {
      status: "cancelled",
      openWaits: [],
      childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" }), step("implement", null, { status: "running", endedAt: null, durationMs: null })],
    };
    const t = buildRunTrace(run, topology);
    const impl = t.stages.find((s) => s.id === "implementation");
    expect(impl.steps.map((s) => s.status)).toEqual(["completed", "cancelled"]);
    expect(impl.status).toBe("cancelled");
    expect(t.stages.find((s) => s.id === "validation").status).toBe("cancelled");
    expect(t.focusStepId).toBeNull();
  });

  test("a running step inside a live run is the focus and its stage is running", () => {
    const run = {
      status: "running",
      openWaits: [],
      childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" }), step("implement", null, { status: "running", endedAt: null, durationMs: null })],
    };
    const t = buildRunTrace(run, topology);
    expect(t.focusStepId).toBe("implement");
    expect(t.stages.find((s) => s.id === "implementation").status).toBe("running");
    expect(t.stages.find((s) => s.id === "validation").status).toBe("pending");
  });

  test("check results that arrive as a JSON string are parsed; a failing check fails the step", () => {
    const failing = JSON.stringify({
      ok: false,
      results: [
        { command: "bun run lint", ok: true, exitCode: 0 },
        { command: "bun run test", ok: false, exitCode: 1 },
      ],
    });
    const run = {
      status: "stopped",
      openWaits: [],
      childSteps: [...preflightOk, ...implOk, step("verify-diff", { ok: true, changedPaths: ["a.ts"] }), step("checks", failing)],
    };
    const t = buildRunTrace(run, topology);
    const checks = t.stages.find((s) => s.id === "validation").steps.find((s) => s.id === "checks");
    expect(checks.status).toBe("failed");
    expect(checks.summary).toBe("falló bun run test");
    expect(checks.result.results).toHaveLength(2);
  });

  test("cancelled while waiting for review: T3 marks the wait failed, the UI says cancelled (not failed)", () => {
    const run = {
      status: "cancelled",
      openWaits: [],
      childSteps: [...preflightOk, step("revision-humana", null, { status: "failed" })],
      children: [{ workflow: "pre-check", parentWait: "pre-check", status: "cancelled" }],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages[0].steps.at(-1).status).toBe("cancelled");
    expect(t.stages.map((s) => s.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(t.focusStepId).toBeNull();
  });

  test("a plan fixed by the Tech Lead and passing the second lint is not a failed stage", () => {
    const topo2 = structuredClone(topology);
    topo2.stages[0].steps.splice(4, 0, { id: "verificar-handoff-2", kind: "deterministic", conditional: true });
    const run = {
      status: "completed",
      openWaits: [],
      childSteps: [
        ...preflightOk.slice(0, 2),
        step("verificar-handoff", { ok: false, errores: ["Script citado no existe: build"] }),
        step("tech-lead-fix", { veredicto: "implementar", bloqueantes: [] }),
        step("verificar-handoff-2", { ok: true, errores: [] }),
      ],
    };
    const t = buildRunTrace(run, topo2);
    expect(t.stages[0].status).toBe("done");
    const first = t.stages[0].steps.find((s) => s.id === "verificar-handoff");
    expect(first).toMatchObject({ status: "completed", summary: "1 error, corregidos después" });
    expect(t.focusStepId).toBeNull();
  });

  test("a second lint that fails again still fails the stage, and the focus is the last failure", () => {
    const topo2 = structuredClone(topology);
    topo2.stages[0].steps.splice(4, 0, { id: "verificar-handoff-2", kind: "deterministic", conditional: true });
    const run = {
      status: "stopped",
      openWaits: [],
      childSteps: [
        ...preflightOk.slice(0, 2),
        step("verificar-handoff", { ok: false, errores: ["a"] }),
        step("tech-lead-fix", { veredicto: "implementar" }),
        step("verificar-handoff-2", { ok: false, errores: ["b"] }),
      ],
    };
    const t = buildRunTrace(run, topo2);
    expect(t.stages[0].status).toBe("failed");
    expect(t.focusStepId).toBe("verificar-handoff-2");
  });

  test("a blocked worker fails the workshop even though T3 marks its step completed", () => {
    const run = {
      status: "stopped",
      openWaits: [],
      childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" }), step("implement", { estado: "bloqueado", bloqueos: ["falta acceso"] })],
      children: [
        { workflow: "pre-check", parentWait: "pre-check", status: "completed" },
        { workflow: "implementation", parentWait: "implementation", status: "stopped" },
      ],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages.map((s) => s.status)).toEqual(["done", "failed", "skipped"]);
    expect(t.stages[1].steps.at(-1)).toMatchObject({ id: "implement", status: "failed", summary: "bloqueado" });
    expect(t.focusStepId).toBe("implement");
    expect(t.stages[2].steps).toEqual([]);
  });

  test("a stage stopped by its child workflow with no failing step points at the last step that ran", () => {
    const run = {
      status: "stopped",
      openWaits: [],
      childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" })],
      children: [{ workflow: "implementation", parentWait: "implementation", status: "stopped" }],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages[1].status).toBe("failed");
    expect(t.focusStepId).toBe("prepare-worktree");
  });

  test("a child left live under a cancelled or stopped run is never shown running", () => {
    const base = { openWaits: [], childSteps: [...preflightOk] };
    const live = [{ workflow: "pre-check", status: "completed" }, { workflow: "implementation", parentWait: "implementation", status: "running" }];
    const cancelled = buildRunTrace({ ...base, status: "cancelled", children: live }, topology);
    expect(cancelled.stages[1].status).toBe("cancelled");
    const stopped = buildRunTrace({ ...base, status: "stopped", children: live }, topology);
    expect(stopped.stages[1].status).toBe("failed");
  });

  test("a paused or queued stage reads the same as in the list", () => {
    const pausedBetweenSteps = buildRunTrace(
      { status: "paused", openWaits: [], childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" })], children: [{ workflow: "pre-check", status: "completed" }, { workflow: "implementation", parentWait: "implementation", status: "running" }] },
      topology,
    );
    expect(pausedBetweenSteps.stages[1].status).toBe("paused");
    const childPaused = buildRunTrace(
      { status: "running", openWaits: [], childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" }), step("implement", null, { status: "running", endedAt: null, durationMs: null })], children: [{ workflow: "pre-check", status: "completed" }, { workflow: "implementation", parentWait: "implementation", status: "paused" }] },
      topology,
    );
    expect(childPaused.stages[1].status).toBe("paused");
    const queued = buildRunTrace(
      { status: "stopped", detail: "Encargo stopped: encolado tras revisión de conflictos PR", openWaits: [], childSteps: [step("cargar-politica", {})], children: [{ workflow: "pre-check", parentWait: "preflight", status: "running" }] },
      topology,
    );
    expect(queued.stages[0].status).toBe("queued");
  });

  test("the human gate reads te espera even while the run is paused", () => {
    const t = buildRunTrace(
      { status: "paused", openWaits: [{ name: "revision-humana", group: "pre-check" }], childSteps: [...preflightOk, step("revision-humana", null, { status: "running", endedAt: null, durationMs: null })], children: [{ workflow: "pre-check", parentWait: "preflight", status: "paused" }] },
      topology,
    );
    expect(t.stages[0].steps.at(-1)).toMatchObject({ id: "revision-humana", status: "waiting" });
    expect(t.stages[0].status).toBe("waiting");
  });

  test("a queued stop with a step still open reads encolada, not failed", () => {
    const t = buildRunTrace(
      { status: "stopped", detail: "Encargo stopped: encolado tras revisión de conflictos PR", openWaits: [], childSteps: [step("cargar-politica", {}), step("tech-lead", null, { status: "running", endedAt: null, durationMs: null })], children: [{ workflow: "pre-check", parentWait: "preflight", status: "running" }] },
      topology,
    );
    expect(t.stages[0].status).toBe("queued");
  });

  test("a paused child under a run that already stopped on a queue is encolada, not en pausa", () => {
    const t = buildRunTrace(
      { status: "stopped", detail: "Encargo stopped: encolado tras revisión de conflictos PR", openWaits: [], childSteps: [step("cargar-politica", {}), step("tech-lead", null, { status: "running", endedAt: null, durationMs: null })], children: [{ workflow: "pre-check", parentWait: "preflight", status: "paused" }] },
      topology,
    );
    expect(t.stages[0].status).toBe("queued");
  });

  test("old preflight-only runs: finished stage hides steps that did not exist, later stages were not needed", () => {
    const run = { status: "completed", openWaits: [], childSteps: preflightOk.slice(1) };
    const t = buildRunTrace(run, topology);
    expect(ids(t)).toEqual([
      ["preflight", "done", ["tech-lead:completed", "verificar-handoff:completed"]],
      ["implementation", "notneeded", []],
      ["validation", "notneeded", []],
    ]);
  });

  test("a paused run is still alive: its step reads paused, nothing after it reads failed", () => {
    const run = {
      status: "paused",
      openWaits: [],
      childSteps: [...preflightOk, step("prepare-worktree", { branch: "feat/x" }), step("implement", null, { status: "running", endedAt: null, durationMs: null })],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages[1]).toMatchObject({ status: "paused" });
    expect(t.stages[1].steps.at(-1).status).toBe("paused");
    expect(t.stages[2].status).toBe("pending");
    expect(t.focusStepId).toBe("implement");
  });

  const withFix = () => {
    const topo2 = structuredClone(topology);
    topo2.stages[0].steps.splice(4, 0, { id: "verificar-handoff-2", kind: "deterministic", conditional: true });
    return topo2;
  };

  test("while the Tech Lead fixes the plan the stage is running, not failed, and the focus is the fix", () => {
    const run = {
      status: "running",
      openWaits: [],
      childSteps: [
        ...preflightOk.slice(0, 2),
        step("verificar-handoff", { ok: false, errores: ["a"] }),
        step("tech-lead-fix", null, { status: "running", endedAt: null, durationMs: null }),
      ],
    };
    const t = buildRunTrace(run, withFix());
    expect(t.stages[0].status).toBe("running");
    expect(t.stages[0].steps.find((s) => s.id === "verificar-handoff")).toMatchObject({ status: "completed", summary: "1 error, enviados a corregir" });
    expect(t.focusStepId).toBe("tech-lead-fix");
  });

  test("cancelled while the Tech Lead fixes the plan reads cancelled, with no focus", () => {
    const run = {
      status: "cancelled",
      openWaits: [],
      childSteps: [
        ...preflightOk.slice(0, 2),
        step("verificar-handoff", { ok: false, errores: ["a"] }),
        step("tech-lead-fix", null, { status: "running", endedAt: null, durationMs: null }),
      ],
    };
    const t = buildRunTrace(run, withFix());
    expect(t.stages[0].status).toBe("cancelled");
    expect(t.focusStepId).toBeNull();
  });

  test("a run queued behind an open PR shows its stage as queued, not failed", () => {
    const run = {
      status: "stopped",
      detail: "Encargo stopped: encolado tras el PR #12",
      openWaits: [],
      childSteps: preflightOk,
      children: [{ workflow: "pre-check", parentWait: "pre-check", status: "stopped", detail: "encolado tras el PR #12" }],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages[0].status).toBe("queued");
  });

  test("queued with no child workflow (stage ran in the root run) still reads queued", () => {
    const run = { status: "stopped", detail: "encolado tras el PR #12", openWaits: [], childSteps: preflightOk };
    expect(buildRunTrace(run, topology).stages[0].status).toBe("queued");
  });

  test("steps of another workflow version that sit before steps that ran are hidden in a cancelled stage", () => {
    const run = {
      status: "cancelled",
      openWaits: [],
      childSteps: [...preflightOk.slice(1), step("revision-humana", null, { status: "failed" })],
    };
    const t = buildRunTrace(run, topology);
    expect(t.stages[0].steps.map((s) => s.id)).toEqual(["tech-lead", "verificar-handoff", "revision-humana"]);
  });

  test("a live retry: the focus follows the running step, not the earlier failure that caused the retry", () => {
    const run = {
      status: "running",
      openWaits: [],
      childSteps: [
        ...preflightOk,
        ...implOk,
        step("verify-diff", { ok: false, violations: ["fuera del alcance"] }),
        step("implement", null, { status: "running", endedAt: null, durationMs: null }),
      ],
    };
    const t = buildRunTrace(run, topology);
    expect(t.focusStepId).toBe("implement");
  });

  test("a plan that cannot pass Pruebas fails at the policy step, with the reason as its summary", () => {
    const run = {
      status: "stopped",
      detail: "Encargo stopped: Plan inviable: ...",
      openWaits: [],
      childSteps: [...preflightOk, step("aplicar-politica", { riskLevel: 2, requiredChecks: [], viabilidad: { ok: false, errores: ["sin test"] } })],
    };
    const topo2 = structuredClone(topology);
    topo2.stages[0].steps.splice(3, 0, { id: "aplicar-politica", kind: "deterministic" });
    const t = buildRunTrace(run, topo2);
    expect(t.focusStepId).toBe("aplicar-politica");
    expect(t.stages[0].steps.find((s) => s.id === "aplicar-politica")).toMatchObject({ status: "failed", summary: "el plan no puede pasar Pruebas" });
  });

  test("no topology or no run gives an empty trace instead of throwing", () => {
    expect(buildRunTrace(null, topology)).toEqual({ stages: [], focusStepId: null });
    expect(buildRunTrace({ status: "running" }, null)).toEqual({ stages: [], focusStepId: null });
  });
});

describe("step summaries and artifacts", () => {
  test("parseResult leaves plain strings and broken JSON alone", () => {
    expect(parseResult("hecho")).toBe("hecho");
    expect(parseResult("{roto")).toBe("{roto");
    expect(parseResult('{"ok":true}')).toEqual({ ok: true });
  });

  test("summaries say the outcome in words", () => {
    expect(stepSummary("tech-lead", { veredicto: "revisar", bloqueantes: [{}] }, "completed")).toBe("revisar, 1 bloqueante");
    expect(stepSummary("detectar-conflictos", { status: "clear", openPrCount: 3 }, "completed")).toBe("sin choques (3 PRs abiertos)");
    expect(stepSummary("verify-diff", { ok: true, changedPaths: ["a", "b"] }, "completed")).toBe("2 archivos, dentro del alcance");
    expect(stepSummary("fingerprint-after", { ok: false }, "failed")).toBe("el árbol cambió tras los checks");
  });

  const artifacts = [
    "artifacts/changes.patch",
    "artifacts/diff.json",
    "artifacts/handoff.json",
    // 12 listed before 1 on purpose: a prefix match without the dash would pick it for check 1.
    "artifacts/checks/12-test.log",
    "artifacts/checks/1-lint.log",
    "artifacts/checks/2-typecheck.log",
    "events.jsonl",
    "manifest.json",
  ].map((path) => ({ path, bytes: 1 }));

  test("each step gets only its own artifacts, and only those that exist", () => {
    expect(artifactsForStep("verify-diff", artifacts)).toEqual(["artifacts/changes.patch", "artifacts/diff.json"]);
    expect(artifactsForStep("implement", artifacts)).toEqual([]);
    expect(runLevelArtifacts(artifacts)).toEqual(["events.jsonl", "manifest.json"]);
  });

  test("later iterations live under artifacts/iter-N and win over the first attempt", () => {
    const arts = [
      "artifacts/changes.patch",
      "artifacts/iter-2/changes.patch",
      "artifacts/checks/1-lint.log",
      "artifacts/iter-2/checks/1-lint.log",
      "artifacts/iter-2/checks/2-test.log",
    ].map((path) => ({ path, bytes: 1 }));
    expect(artifactsForStep("verify-diff", arts)).toEqual(["artifacts/iter-2/changes.patch"]);
    expect(artifactsForStep("checks", arts)).toEqual(["artifacts/iter-2/checks/1-lint.log", "artifacts/iter-2/checks/2-test.log"]);
    expect(checkLogPath(0, arts)).toBe("artifacts/iter-2/checks/1-lint.log");
    expect(artifactLabel("artifacts/iter-2/changes.patch")).toBe("Ver diff · intento 2");
  });

  test("check logs match by position without confusing 1 with 12", () => {
    expect(checkLogPath(0, artifacts)).toBe("artifacts/checks/1-lint.log");
    expect(checkLogPath(11, artifacts)).toBe("artifacts/checks/12-test.log");
    expect(checkLogPath(2, artifacts)).toBeNull();
    expect(artifactLabel("artifacts/checks/2-typecheck.log")).toBe("Log de typecheck");
  });
});
