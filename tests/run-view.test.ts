// The run page: what each step is called, what it says came out of it, and what it cost.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { costOf, fmtCost, priceOf, setPrices, statsOf, turnCost } from "../apps/factory-ui/src/lib/cost.js";
import { modelName } from "../apps/factory-ui/src/lib/format.js";
import { buildRunTrace, displaySteps, modelLabel, runStats, stepElapsedMs, stepOutcome, stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";
import { STEP_GROUPS, stepGroup, stepLabel } from "../apps/factory-ui/src/lib/runList.js";

const topology = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../workflows/factory/topology.json"), "utf8"));
const at = (s: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, s)).toISOString();
const turn = (o: any = {}) => ({ model: "claude-opus-5-5", provider: "claudeAgent", status: "completed", usageStatus: "complete", startedAt: at(0), durationMs: 100_000, toolMs: 20_000, toolCalls: 3, errors: 1, inputTokens: 1_000_000, cachedInputTokens: 800_000, cacheCreationTokens: 150_000, outputTokens: 10_000, reasoningTokens: 4_000, contextUsed: 90_000, contextMax: 1_000_000, ...o });

// As the server gives them (prices.py), under OpenRouter's names.
const PRICES = {
  "claude-opus-5.5": [{ fresh: 4, read: 0.2, write: 5, write1h: 8, output: 20 }],
  "claude-opus-5": [{ fresh: 5, read: 0.5, write: 6.25, write1h: 10, output: 25 }],
  "claude-sonnet-5.5": [{ fresh: 2, read: 0.1, write: 2.5, write1h: 4, output: 10 }],
  "claude-haiku-4.5": [{ fresh: 1, read: 0.1, write: 1.25, write1h: 2, output: 5 }],
  "gemini-4-neon": [{ fresh: 3, read: 0.15, output: 15 }, { fresh: 3, read: 0.15, output: 15, write: 3.75, from: "2027-01-12" }],
  "gpt-6.3-astra": [{ fresh: 8, read: 0.4, write: 10, output: 40, longFrom: 272000 }],
  "deepseek-v4.1-flash": [{ fresh: 0.13, read: 0.002, output: 0.59 }],
  "by-the-hour": [{ fresh: 1, output: 2, varies: true }],
};
setPrices(PRICES);

describe("what a turn costs", () => {
  test("new input, cache writes, cache reads and output, each at its own price", () => {
    const c = turnCost(turn())!;
    // 50k new at 4, 150k written at 8, 800k read at 0.20 and 10k out at 20 (thinking is already in it).
    expect(c.parts).toEqual({ fresh: 0.2, write: 1.2, read: 0.16, output: 0.2 });
    expect(c.usd).toBeCloseTo(1.76);
    expect(fmtCost(costOf([turn()]))).toBe("≈ 1,76 $");
  });
  test("a model is found under the names its providers give it, and no other takes its price", () => {
    for (const m of ["claude-opus-5-5", "claude-opus-5-5-high", "anthropic/claude-opus-5-5", "claude-opus-5-5[1m]"]) expect(priceOf(m)!.output).toBe(20);
    expect(priceOf("claude-haiku-4-5-20251001")!.output).toBe(5);
    expect(priceOf("claude-opus-5")!.output).toBe(25);
    expect(priceOf("opencode-go/deepseek-v4.1-flash")!.output).toBe(0.59);
    for (const m of ["claude-opus-6", "gemini-4", "opencode-go/deepseek-v4.1-flash-fast", "", null]) expect(priceOf(m as any)).toBeNull();
  });
  test("a price that starts on a date leaves earlier runs alone", () => {
    expect(priceOf("gemini-4-neon-high", "2027-01-11T23:00:00Z")!.write).toBeUndefined();
    expect(priceOf("gemini-4-neon-high", "2027-01-12T00:00:00Z")!.write).toBe(3.75);
  });
  test("reading the cache is charged as input when it has no price of its own; no prices, no cost", () => {
    expect(priceOf("by-the-hour")!.read).toBe(1);
    setPrices(null);
    expect(fmtCost(costOf([turn()]))).toBe("sin dato");
    setPrices(PRICES);
  });
  test("nothing known is no cost, never zero", () => {
    for (const o of [{ inputTokens: null, usageStatus: "unavailable" }, { model: "who-knows" }, { modelOptions: "effort high, speed fast" }]) {
      expect(costOf([turn(o)])).toMatchObject({ usd: null });
      expect(fmtCost(costOf([turn(o)]))).toBe("sin dato");
    }
    expect(fmtCost(costOf([turn({ inputTokens: 100, cachedInputTokens: 0, cacheCreationTokens: 100, outputTokens: 1 })]))).toBe("< 0,01 $");
  });
  test("a turn still going has no cost yet, and leaves the finished ones alone", () => {
    for (const live of [turn({ status: "running" }), turn({ usageStatus: "pending" })]) {
      expect(costOf([live])).toBeNull();
      expect(fmtCost(costOf([live]))).toBe("");
      expect(costOf([turn(), live])).toEqual(costOf([turn()]));
    }
  });
  test("what is only part of it says so", () => {
    const floors = [
      [turn(), turn({ inputTokens: null, usageStatus: "unavailable" })],
      [turn({ usageStatus: "partial" })],
      [turn({ hasSubagents: true })],
      // It charges for writing to the cache and the provider reported none.
      [turn({ cacheCreationTokens: 0 })],
      [turn({ model: "gpt-6.3-astra", cacheCreationTokens: 10, contextUsed: 300_000 })],
      [turn({ model: "by-the-hour" })],
    ];
    for (const turns of floors) expect(fmtCost(costOf(turns))).toStartWith("≥ ");
    for (const t of [turn(), turn({ model: "gpt-6.3-astra", cacheCreationTokens: 10 }), turn({ model: "gemini-4-neon-high", cacheCreationTokens: 0 })]) expect(costOf([t])!.floor).toBe(false);
  });
  test("the price shows only when all the turns share it", () => {
    expect(costOf([turn(), turn()])!.price).toMatchObject({ output: 20 });
    expect(costOf([turn(), turn({ model: "claude-sonnet-5-5" })])!.price).toBeNull();
  });
});

describe("a step's numbers", () => {
  test("the model's time leaves the tools out, and the speed is over that time", () => {
    expect(statsOf([turn(), turn()])).toMatchObject({ turns: 2, durationMs: 200_000, modelMs: 160_000, toolMs: 40_000, toolCalls: 6, errors: 2, speed: 125, cacheRatio: 0.8, reasoning: 8_000, tokens: { fresh: 100_000, write: 300_000, read: 1_600_000, output: 20_000 }, incomplete: false });
  });
  test("a turn without tokens does not slow the speed down or pass for complete", () => {
    const s = statsOf([turn(), turn({ inputTokens: null, outputTokens: null, usageStatus: "unavailable", contextUsed: 200_000 })])!;
    expect(s).toMatchObject({ speed: 125, incomplete: true, context: { used: 200_000 } });
    expect(statsOf([turn({ inputTokens: null, usageStatus: "unavailable" })])).toMatchObject({ tokens: null, speed: null, reasoning: null, cacheRatio: null });
    expect(statsOf([turn({ status: "running" })])).toBeNull();
  });
});

const step = (name: string, result: any, o: any = {}) => ({ name, kind: "step", status: "completed", startedAt: at(1), endedAt: at(2), durationMs: 1000, result, ...o });
const agent = (name: string, result: any, turns: any[], o: any = {}) => step(name, result, { metrics: { models: [turns[0].model], turnsDetail: turns }, ...o });
const child = (runId: string, workflow: string, o: any = {}) => ({ runId, workflow, parentWait: workflow, status: "completed", startedAt: at(1), endedAt: at(90), durationMs: 89_000, ...o });
const plan = { veredicto: "implementar", allowedPaths: ["a.ts", "b.ts"], bloqueantes: [] };
const conflict = { status: "conflict", conflicts: [{ number: 198 }] };
const decision = { accion: "implementar", decisiones: [{ id: "pr-conflict", respuesta: "Seguir en paralelo asumiendo rebase" }] };
const pre = (o: any = {}) => [
  step("cargar-politica", { ok: true, source: "/x.json" }),
  step("leer-plantilla-pr", { path: "p.md", headings: ["A"] }),
  agent("tech-lead", plan, [turn()], { startedAt: at(2), endedAt: at(62), durationMs: 60_000 }),
  step("verificar-handoff", { ok: true }),
  step("aplicar-politica", { riskLevel: 1, requiredChecks: ["c"], ...o.policy }),
  step("detectar-conflictos", conflict),
  agent("advise-blocker-1-pr-conflict", {}, [turn({ model: "gemini-4-neon-high", cacheCreationTokens: 0 })]),
  step("advise-blockers", [{ blockerId: "pr-conflict", ok: true, opcionRecomendada: "Seguir en paralelo asumiendo rebase" }]),
  step("revision-humana", decision, { kind: "wait" }),
].map((s) => ({ ...s, childRunId: "p" }));
const runOf = (childSteps: any[], children: any[], o: any = {}) => ({ runId: "r", workflow: "factory", status: "completed", startedAt: at(0), childSteps, children, ...o });
const linesOf = (run: any, id: string) => {
  const trace = buildRunTrace(run, topology);
  return displaySteps(trace.stages.find((s: any) => s.id === id), trace);
};
const text = (s: any) => [s.label, stepOutcome(s)].filter(Boolean).join(" · ");

describe("the steps a person reads", () => {
  test("every step of the workflow belongs to one, in the order they happen", () => {
    for (const stage of topology.stages.filter((s: any) => s.status === "active")) {
      const seen = stage.steps.map((s: any) => stepGroup(s.id));
      expect(stage.steps.filter((_: any, i: number) => !seen[i]).map((s: any) => s.id)).toEqual([]);
    }
    const members = STEP_GROUPS.flatMap((g: any) => g.members || [g.id]);
    expect(new Set(members).size).toBe(members.length);
    expect(new Set(STEP_GROUPS.map((g: any) => g.id)).size).toBe(STEP_GROUPS.length);
  });

  test("the name says what the step does and the rest what came out", () => {
    const run = runOf(pre(), [child("p", "pre-check")]);
    expect(linesOf(run, "preflight").map(text)).toEqual([
      "Planificar · 2 archivos, riesgo 1",
      "Validar el plan · 4 comprobaciones bien",
      "Buscar choques con otros PR · coincide con el #198",
      "Consultar al asesor · recomienda seguir en paralelo asumiendo rebase",
      "Decidir cómo seguir · seguir en paralelo asumiendo rebase",
    ]);
  });

  test("a small check that fails is the one that speaks, and opens the step", () => {
    const run = runOf(pre({ policy: { viabilidad: { ok: false, errores: ["x"] } } }), [child("p", "pre-check", { status: "stopped" })], { status: "stopped" });
    const line = linesOf(run, "preflight").find((s: any) => s.id === "validar-plan")!;
    expect(text(line)).toBe("Validar el plan · el plan no puede pasar Pruebas");
    expect([line.status, line.lead.id]).toEqual(["failed", "aplicar-politica"]);
    expect(stepGroup(buildRunTrace(run, topology).focusStepId)!.id).toBe("validar-plan");
  });

  test("a corrected plan counts its second check, not the first", () => {
    const steps = [...pre().map((s) => (s.name === "verificar-handoff" ? { ...s, result: { ok: false, errores: ["e"] } } : s)), { ...step("tech-lead-fix", plan), childRunId: "p" }, { ...step("verificar-handoff-2", { ok: true }), childRunId: "p" }];
    const lines = linesOf(runOf(steps, [child("p", "pre-check")]), "preflight").map(text);
    expect(lines.slice(0, 3)).toEqual(["Planificar · 2 archivos, riesgo 1", "Corregir el plan · 2 archivos, riesgo 1", "Validar el plan · 4 comprobaciones bien"]);
  });

  test("while the plan is being written its checks are still to come, though one already ran", () => {
    const run = runOf([{ ...step("cargar-politica", { ok: true }), childRunId: "p" }, { ...agent("tech-lead", null, [turn({ status: "running" })], { status: "running", endedAt: null }), childRunId: "p" }], [child("p", "pre-check", { status: "running", endedAt: null })], { status: "running" });
    const lines = linesOf(run, "preflight");
    expect(lines.slice(0, 2).map((s: any) => [text(s), s.status])).toEqual([["Planificar · en curso", "running"], ["Validar el plan", "pending"]]);
    expect(lines[0].stats).toBeNull();
  });

  const taller = (o: any, extra: any[] = []) => [
    { ...step("prepare-worktree", { path: "/w/t", branch: "feat/x" }), childRunId: "i" },
    { ...agent("implement", o.result ?? null, [turn(o.turn)], o.step), childRunId: "i" },
    ...extra,
  ];
  test("the files the agent edits show while it writes: only the worktree's", () => {
    const run = runOf(taller({ step: { status: "running", endedAt: null, durationMs: null, startedAt: at(5) }, turn: { status: "running", filesChanged: ["/w/t/src/a.ts", "/w/t/b.ts", "/tmp/x", "/w/t2/c.ts"] } }), [child("i", "implementation", { status: "running", endedAt: null })], { status: "running" });
    const line = linesOf(run, "implementation").at(-1)!;
    expect(text(line)).toBe("Escribir el código · en curso, 2 archivos tocados");
    expect(line.files).toEqual(["src/a.ts", "b.ts"]);
    expect(stepElapsedMs(line, Date.parse(at(65)))).toBe(60_000);
  });

  const diff = { ...step("verify-diff", { ok: true, changedPaths: ["a.ts", "b.ts"] }), childRunId: "v" };
  const done = { result: { estado: "implementado" } };
  test("once done, the real diff says how many; the round back has its own name", () => {
    const first = runOf(taller(done, [diff]), [child("i", "implementation"), child("v", "validation")]);
    expect(linesOf(first, "implementation").map(text)).toEqual(["Preparar la rama · feat/x", "Escribir el código · 2 archivos cambiados"]);
    expect(linesOf(first, "validation").map(text)).toEqual(["Revisar qué archivos cambió · 2 archivos, todos previstos"]);
    const named = (parentWait: string) => linesOf(runOf(taller(done), [child("i", "implementation", { parentWait })]), "implementation").at(-1)!.label;
    expect([named("implementation-r2"), named("implementation-fix")]).toEqual(["Arreglar lo encontrado", "Arreglar los checks"]);
  });

  test("the checks, the cleanup and the review are one line each", () => {
    const v = [
      diff,
      step("preparar-limpieza", { hacer: true, archivos: ["a.ts"], lineas: 40 }),
      agent("cleanup", { cambios: [{ path: "a.ts" }] }, [turn()]),
      step("aplicar-limpieza", { limpieza: { estado: "aplicada" } }),
      step("checks", { results: [{ ok: true }, { ok: true }] }),
      step("fingerprint-after", { ok: true }),
      step("draft-pr", { ok: true, publish: { prNumber: 7 } }),
      step("ci-result-1", { verdict: "passing" }),
    ].map((s) => ({ ...s, childRunId: "v" }));
    const r = [step("preparar-inspeccion", { nivel: 1, seats: [{}] }), agent("revisor-uno", {}, [turn()]), step("review-panel", { hallazgos: 2, asientos: [{ ok: true }, { ok: true }] }), step("filter-findings", { veredicto: "limpia" })].map((s) => ({ ...s, childRunId: "s" }));
    const run = runOf([...v, ...r], [child("v", "validation"), child("s", "review")]);
    expect(linesOf(run, "validation").map(text)).toEqual(["Revisar qué archivos cambió · 2 archivos, todos previstos", "Limpiar el código · se queda", "Pasar los checks · 2 de 2 bien", "Abrir el PR · #7, en borrador", "Esperar a la CI · en verde"]);
    expect(linesOf(run, "review").map(text)).toEqual(["Revisar el código · 2 revisores, 2 hallazgos", "Comprobar los hallazgos · ninguno grave"]);
    const moved = v.map((s) => (s.name === "fingerprint-after" ? { ...s, result: { ok: false } } : s));
    expect(linesOf(runOf(moved, [child("v", "validation")], { status: "stopped" }), "validation").map(text)).toContain("Pasar los checks · el árbol cambió tras los checks");
  });

  test("the words next to a name: the state only when the icon is not enough", () => {
    expect(stepOutcome({ status: "waiting", summary: "x" })).toBe("te espera");
    expect(stepOutcome({ status: "failed", summary: "falló bun test" })).toBe("falló bun test");
    expect(stepOutcome({ status: "failed", summary: "" })).toBe("falló");
    expect(stepOutcome({ status: "pending", summary: "x" })).toBe("");
    expect(stepOutcome({ status: "skipped", summary: "" })).toBe("no se ejecutó");
    expect(stepElapsedMs({ status: "completed", endedAt: at(1), durationMs: 900 }, 0)).toBeNull();
    // An acronym keeps its capitals inside a sentence; what a person answered shows as they wrote it otherwise.
    expect(stepSummary("revision-humana", { accion: "implementar", decisiones: [{ respuesta: "CI primero" }] }, "completed")).toBe("CI primero");
    expect(stepSummary("revision-humana", { accion: "parar", decisiones: [] }, "completed")).toBe("parar");
    expect(stepSummary("advise-blockers", [{ ok: false, opcionRecomendada: "X" }], "completed")).toBe("sin segunda opinión");
  });

  test("models go by the name people use", () => {
    expect(["claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-sonnet-5", "gemini-4-neon-high", "gemini-helium", "gpt-6.3-astra", "opencode-go/deepseek-v4.1-flash", null].map((m) => modelName(m))).toEqual(["Opus 5.5", "Haiku 4.5", "Sonnet 5", "Neon", "Helium", "GPT-6.3 Astra", "deepseek-v4.1-flash", null]);
    expect(modelLabel(["claude-opus-5-5", "claude-opus-5-5-high"])).toBe("Opus 5.5");
    expect(modelLabel(["claude-opus-5-5", "gpt-6.3-astra"])).toBe("2 modelos");
  });
});

describe("the run's table", () => {
  const kids = [child("p", "pre-check"), child("i", "implementation"), child("v", "validation", { startedAt: at(100) }), child("s", "review", { startedAt: at(110) }), child("i2", "implementation", { parentWait: "implementation-r2", startedAt: at(200) })];
  const steps = [
    ...pre(),
    { ...agent("implement", { estado: "implementado" }, [turn(), turn()], { startedAt: at(95) }), childRunId: "i" },
    { ...agent("revisor-seguridad", {}, [turn({ model: "gpt-6.3-astra" })], { startedAt: at(111) }), childRunId: "s" },
    { ...agent("reintento-seguridad", {}, [turn({ inputTokens: null, usageStatus: "unavailable" })], { startedAt: at(120) }), childRunId: "s" },
    { ...agent("verificar-hallazgos-1", {}, [turn()], { startedAt: at(130) }), childRunId: "s" },
    { ...agent("implement", null, [turn({ status: "running" })], { startedAt: at(201), status: "running", endedAt: null }), childRunId: "i2" },
  ];
  const run = runOf(steps, kids, { status: "running" });
  const trace = buildRunTrace(run, topology);
  const stats = runStats(run, trace);

  test("a row per agent and pass, the retry and the round back included", () => {
    expect(stats.stages.map((s: any) => [s.id, s.rows.map((r: any) => r.label)])).toEqual([
      ["preflight", ["Consultar al asesor, duda 1", "Planificar"]],
      ["implementation", ["Escribir el código", "Arreglar lo encontrado"]],
      ["review", ["Revisar el código, seguridad", "Revisar el código, seguridad (reintento)", "Comprobar los hallazgos 1"]],
    ]);
    expect(stats.stages[1].rows.at(-1).stats).toBeNull();
    expect(new Set(stats.stages.flatMap((s: any) => s.rows.map((r: any) => r.key))).size).toBe(7);
  });
  test("subtotals and total add every finished turn once, and match the stage line", () => {
    const sum = stats.stages.reduce((a: number, s: any) => a + s.cost.usd, 0);
    expect(stats.total!.cost!.usd).toBeCloseTo(sum);
    expect(stats.total!.turns).toBe(7);
    expect(stats.total!.cost!.floor).toBe(true);
    for (const s of trace.stages) expect(s.cost).toEqual(stats.stages.find((x: any) => x.id === s.id)?.cost ?? null);
    // Going back to the Taller hides the review that asked for it, not what it cost.
    expect(trace.stages.some((s: any) => s.id === "review")).toBe(false);
  });
  test("a stage opened on its own has its numbers too", () => {
    const alone = { ...child("i", "implementation"), steps: [agent("implement", { estado: "implementado" }, [turn()])] };
    expect(runStats(alone, buildRunTrace(alone, topology)).stages.map((s: any) => [s.id, s.rows.length])).toEqual([["implementation", 1]]);
  });
});

test("the list and the run page name a step the same way", () => {
  expect(["implement", "advise-blocker-2-x", "ci-result-1", "revisor-uno", "aplicar-politica", "algo-nuevo"].map(stepLabel)).toEqual(["Escribir el código", "Consultar al asesor", "Esperar a la CI", "Revisar el código", "Validar el plan", "algo-nuevo"]);
});
