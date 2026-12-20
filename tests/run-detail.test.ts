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
  step("cargar-politica", { ok: true, source: "/x/policies/eccos.json" }),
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

  test("check logs match by position without confusing 1 with 12", () => {
    expect(checkLogPath(0, artifacts)).toBe("artifacts/checks/1-lint.log");
    expect(checkLogPath(11, artifacts)).toBe("artifacts/checks/12-test.log");
    expect(checkLogPath(2, artifacts)).toBeNull();
    expect(artifactLabel("artifacts/checks/2-typecheck.log")).toBe("Log de typecheck");
  });
});
