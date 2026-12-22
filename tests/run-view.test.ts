// The run page: what each step is called, what it says came out of it, and what it cost.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { costOf, fmtCost, priceOf, setPrices, statsOf, turnCost } from "../apps/factory-ui/src/lib/cost.js";
import { modelName } from "../apps/factory-ui/src/lib/format.js";
import { artifactLabel, artifactsForStep, buildRunTrace, displaySteps, earlierPasses, modelLabel, runStats, stepElapsedMs, stepOutcome, stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";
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
  test("a kind of token without a price is not free", () => {
    setPrices({ m: [{ fresh: 2, output: 4 }] });
    // All of it written to the cache: nothing to go by.
    expect(fmtCost(costOf([turn({ model: "m", inputTokens: 1_000_000, cachedInputTokens: 0, cacheCreationTokens: 1_000_000, outputTokens: 0 })]))).toBe("sin dato");
    expect(costOf([turn({ model: "m", inputTokens: 1_000_000, cachedInputTokens: 0, cacheCreationTokens: 500_000, outputTokens: 0 })])).toMatchObject({ usd: 1, floor: true });
    setPrices(PRICES);
    expect(fmtCost(costOf([turn({ usageStatus: "unavailable", inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0 })]))).toBe("sin dato");
  });
  test("the least it cost is never rounded up", () => {
    const least = (usd: number) => fmtCost({ usd, floor: true } as any);
    expect([2.116, 2.11, 0.29, 0.0099, 0.006, 0.0004].map(least)).toEqual(["≥ 2,11 $", "≥ 2,11 $", "≥ 0,29 $", "≥ 0,009 $", "≥ 0,006 $", "> 0 $"]);
  });
  test("two models whose names differ in a dot keep their own price; a damaged list is no price", () => {
    setPrices({ "m-1.0": [{ fresh: 1, output: 8 }], "m-1-0": [{ fresh: 1, output: 10 }], "n-1.0": [{ fresh: 1, output: 3 }], bad: { fresh: 1, output: 2 }, "p-1.0": [{ fresh: 1, output: 5 }], "p-1_0": [], "q-1.0": [{ fresh: 1, output: 6 }], "q.1-0": [{ fresh: 1, output: 7 }] });
    // Both would be written so: neither is sure.
    expect(priceOf("q-1-0")).toBeNull();
    expect(["m-1.0", "m-1-0", "n-1-0", "n-1.0-high", "bad", "p-1-0"].map((m) => priceOf(m)?.output ?? null)).toEqual([8, 10, 3, 3, null, 5]);
    setPrices(PRICES);
  });
  test("the price shows only when all the turns share it", () => {
    expect(costOf([turn(), turn()])!.price).toMatchObject({ output: 20 });
    expect(costOf([turn(), turn({ model: "claude-sonnet-5-5" })])!.price).toBeNull();
    // It would not explain the tokens of the other one.
    expect(costOf([turn(), turn({ model: "nobody-knows" })])!.price).toBeNull();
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

  test("the cleanup shows the files it edits too", () => {
    const clean = [step("preparar-limpieza", { hacer: true, archivos: ["a.ts"], lineas: 40 }), agent("cleanup", null, [turn({ status: "running", filesChanged: ["/w/t/a.ts"] })], { status: "running", endedAt: null })].map((s) => ({ ...s, childRunId: "v" }));
    const run = runOf([{ ...step("prepare-worktree", { path: "/w/t" }), childRunId: "i" }, ...clean], [child("i", "implementation"), child("v", "validation", { status: "running", endedAt: null })], { status: "running" });
    expect(linesOf(run, "validation").map(text)).toContain("Limpiar el código · en curso, 1 archivo tocado");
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
    // Undone later, when a check failed with it: the line says how it ended.
    const undone = v.map((s) => (s.name === "checks" ? { ...s, result: { ...s.result, sinLimpieza: { command: "bun test" } } } : s));
    expect(linesOf(runOf(undone, [child("v", "validation")]), "validation").map(text)).toContain("Limpiar el código · se deshizo: con ella fallaba bun test");
    const moved = v.map((s) => (s.name === "fingerprint-after" ? { ...s, result: { ok: false } } : s));
    expect(linesOf(runOf(moved, [child("v", "validation")], { status: "stopped" }), "validation").map(text)).toContain("Pasar los checks · el árbol cambió tras los checks");
  });

  test("«blocked, but not this change's doing» is an answer when the run went on, and a failure when it did not", () => {
    const says = { estado: "bloqueado", checkAjeno: true };
    const line = (status: string) => linesOf(runOf(taller({ result: says }), [child("i", "implementation", { parentWait: "implementation-fix", status })], { status }), "implementation").at(-1)!;
    expect(text(line("completed"))).toBe("Arreglar los checks · el check no falla por este cambio");
    expect(line("stopped").status).toBe("failed");
    expect(linesOf(runOf(taller({ result: { estado: "bloqueado" } }), [child("i", "implementation")]), "implementation").at(-1)!.status).toBe("failed");
  });

  test("a review cut short is not a finished one, whatever some reviewers did", () => {
    const seats = [agent("revisor-uno", {}, [turn()]), agent("revisor-dos", null, [turn()], { status: "failed" })].map((s) => ({ ...s, childRunId: "s" }));
    const of = (status: string) => linesOf(runOf([{ ...step("preparar-inspeccion", { nivel: 1, seats: [{}, {}] }), childRunId: "s" }, ...seats], [child("s", "review", { status })], { status }), "review").find((l: any) => l.members.some((m: any) => m.id === "review-panel"))!.status;
    expect([of("cancelled"), of("stopped"), of("running")]).toEqual(["cancelled", "failed", "completed"]);
  });

  test("the minors that go along are told in the step that decides, and its agent has its row", () => {
    const steps = [step("filter-findings", { veredicto: "con_hallazgos", confirmados: [{}], sinComprobar: [] }), agent("agrupar-menores", { grupos: [] }, [turn()]), step("aplicar-decisiones", { arreglar: [{ id: "H1", nota: "" }], menoresArreglar: [{ id: "H2" }, { id: "H3" }], aceptados: [] })].map((s) => ({ ...s, childRunId: "s" }));
    const run = runOf(steps, [child("s", "review")]);
    const line = linesOf(run, "review").at(-1)!;
    expect(text(line)).toBe("Decidir qué se arregla · 1 vuelve al Taller, 2 menores de paso");
    expect(line.stats!.cost!.usd).toBeGreaterThan(0);
    expect(runStats(run, buildRunTrace(run, topology)).stages[0].rows.map((r: any) => r.label)).toEqual(["Decidir qué se arregla, menores"]);
    expect(stepLabel("reagrupar-menores")).toBe("Decidir qué se arregla");
    // The second opinion costs too: it has its row and counts in the step that checks.
    const twice = runOf([agent("verificar-hallazgos-1", {}, [turn()]), agent("segunda-opinion-1", {}, [turn()]), step("filter-findings", { veredicto: "limpia" })].map((s) => ({ ...s, childRunId: "s" })), [child("s", "review")]);
    expect(linesOf(twice, "review").map((l: any) => [l.label, l.turns.length])).toEqual([["Comprobar los hallazgos", 2]]);
    expect(runStats(twice, buildRunTrace(twice, topology)).stages[0].rows.map((r: any) => r.label)).toEqual(["Comprobar los hallazgos 1", "Comprobar los hallazgos, segunda opinión 1"]);
  });
  test("a first try that failed, or no answer at all, is not a failure of the run", () => {
    const line = (first: string, again: string | null, decided: any = { arreglar: [{ id: "H1", nota: "" }] }) => {
      const steps = [agent("agrupar-menores", null, [turn()], { status: first }), ...(again ? [agent("reagrupar-menores", again === "completed" ? { grupos: [] } : null, [turn()], { status: again })] : []), ...(decided ? [step("aplicar-decisiones", decided)] : [])].map((s) => ({ ...s, childRunId: "s" }));
      const status = again === "running" ? "running" : "completed";
      return linesOf(runOf(steps, [child("s", "review", { status })], { status }), "review").at(-1)!;
    };
    for (const again of ["completed", "failed"]) {
      const l = line("failed", again);
      expect([l.status, text(l), l.turns.length]).toEqual(["completed", "Decidir qué se arregla · 1 vuelve al Taller", 2]);
    }
    const none = line("failed", "failed").members.find((m: any) => m.id === "agrupar-menores")!;
    expect(none.summary).toBe("sin respuesta: los menores se quedan en el informe");
    expect(line("failed", "running", null).status).toBe("running");
    expect(text(line("completed", null, { arbolIntacto: false, arreglar: [] }))).toContain("el código cambió después de revisarlo");
  });

  test("a model that took another's place has its row, and one that nobody answered does not fail the run", () => {
    const of = (steps: any[], w = "review") => runOf(steps.map((s) => ({ ...s, childRunId: "s" })), [child("s", w)]);
    const run = of([agent("revisor-neon", null, [turn()], { status: "failed" }), agent("reserva-revisor-neon", {}, [turn()]), step("review-panel", { asientos: [{ id: "neon", ok: true }], hallazgos: 0, descartados: [] })]);
    expect(linesOf(run, "review").map((l: any) => [l.label, l.status, l.turns.length])).toEqual([["Revisar el código", "completed", 2]]);
    expect(runStats(run, buildRunTrace(run, topology)).stages[0].rows.map((x: any) => x.label)).toEqual(["Revisar el código, neon", "Revisar el código, neon (reserva)"]);
    expect(["reserva-advise-blocker-1-x", "reserva2-asesorar-ampliacion-2"].map(stepLabel)).toEqual(["Consultar al asesor", "Ampliar el alcance"]);
    const widen = (second: string | null) => linesOf(of([agent("asesorar-ampliacion", null, [turn()], { status: "failed" }), ...(second ? [agent("reserva-asesorar-ampliacion", { decisiones: [] }, [turn()], { status: second })] : []), step("aplicar-ampliacion", { scopeExpansions: [] })], "implementation"), "implementation").find((l: any) => l.label === "Ampliar el alcance")!;
    // Nobody answered: a person decided and the run went on. It is not shown as a failure of the step or the stage.
    expect([widen("completed"), widen("failed"), widen(null)].map((l: any) => [text(l), l.turns.length])).toEqual([2, 2, 1].map((n) => ["Ampliar el alcance · 0 archivos ampliados", n]));
    const nobody = of([agent("asesorar-ampliacion", null, [turn()], { status: "failed" }), step("aplicar-ampliacion", { scopeExpansions: [] })], "implementation");
    expect(buildRunTrace(nobody, topology).stages.find((x: any) => x.id === "implementation")!.status).toBe("done");
    expect(stepSummary("asesorar-ampliacion", { sinRespuesta: true }, "completed")).toContain("decide una persona");
    // Each one by its number, and with the doubt it was asked about.
    const doubts = of([agent("advise-blocker-1-x", null, [turn()], { status: "failed" }), ...["reserva", "reserva2", "reserva3"].map((p) => agent(`${p}-advise-blocker-1-x`, {}, [turn()])), step("advise-blockers", [{ blockerId: "x", ok: true, opcionRecomendada: "A" }])], "pre-check");
    expect(linesOf(doubts, "preflight").map((l: any) => [l.label, l.status, l.turns.length])).toEqual([["Consultar al asesor", "completed", 4]]);
    expect(runStats(doubts, buildRunTrace(doubts, topology)).stages[0].rows.map((x: any) => x.label)).toEqual(["", " (reserva)", " (reserva 2)", " (reserva 3)"].map((t) => `Consultar al asesor, duda 1${t}`));
  });

  test("nobody answered yet is not «nobody answered»: the run may ask another, or was cut there", () => {
    const at = (stage: string, name: string, status: string, next: any[] = [], more: string[] = []) => {
      const steps = [name, ...more].map((n) => agent(n, null, [turn()], { status: "failed" })).concat(next).map((s) => ({ ...s, childRunId: "s" }));
      const lines = linesOf(runOf(steps, [child("s", stage, { status })], { status }), stage);
      return lines.flatMap((l: any) => l.members).find((m: any) => m.id === name)!;
    };
    const both: [string, string, any][] = [
      ["implementation", "asesorar-ampliacion", step("preguntar-ampliacion", true)],
      ["review", "agrupar-menores", step("aplicar-decisiones", { arreglar: [] })],
    ];
    for (const [stage, name, next] of both) {
      for (const status of ["running", "cancelled", "failed"]) {
        const m = at(stage, name, status);
        expect([name, m.status]).toEqual([name, status]);
        expect(m.summary || "").not.toContain("sin respuesta");
        // Once it went on, that is what happened, however the run ended.
        const after = at(stage, name, status, [next]);
        expect([after.status, after.summary]).toEqual(["completed", expect.stringContaining("sin respuesta")]);
      }
    }
    expect(at("implementation", "asesorar-ampliacion", "cancelled", [], ["reserva-asesorar-ampliacion"]).status).toBe("cancelled");
    // The question of another round says nothing of this one.
    expect(at("implementation", "asesorar-ampliacion-2", "cancelled", [step("preguntar-ampliacion", true)]).status).toBe("cancelled");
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
  const diff2 = step("verify-diff", { ok: true, changedPaths: ["a.ts"] });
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
    // The page's line is about the pass it shows, like its time; the statistics add them all up.
    const line = (id: string) => trace.stages.find((s: any) => s.id === id)!.cost;
    expect(line("preflight")).toEqual(stats.stages[0].cost);
    expect(line("implementation")).toBeNull();
    const before = earlierPasses(run, topology).map((p: any) => p.trace.stages[0]);
    expect(before.map((s: any) => [s.id, s.cost?.usd > 0])).toEqual([["implementation", true], ["review", true]]);
    expect(before[0].cost).toEqual(costOf([turn(), turn()]));
    // Going back to the Taller hides the review that asked for it, not what it cost.
    expect(trace.stages.some((s: any) => s.id === "review")).toBe(false);
  });
  test("a stage's time is that of all its passes, like its cost, and it has its own subtotals", () => {
    const passes = [child("i", "implementation", { durationMs: 60_000 }), child("i2", "implementation", { parentWait: "implementation-fix", startedAt: at(200), durationMs: 20_000 })];
    const both = ["i", "i2"].map((childRunId) => ({ ...agent("implement", { estado: "implementado" }, [turn()]), childRunId }));
    const r2 = runOf(both, passes);
    expect(runStats(r2, buildRunTrace(r2, topology)).stages[0]).toMatchObject({ ms: 80_000, stats: { turns: 2, tokens: { output: 20_000 } } });
  });
  test("an agent whose turns nobody kept still has its row, and the sums say something is missing", () => {
    const gone = { ...step("implement", { estado: "implementado" }, { hasThread: true, metrics: null, durationMs: 60_000 }), childRunId: "i" };
    const seat = { ...step("revisor-uno", {}, { hasThread: true, metrics: null }), childRunId: "s" };
    const r2 = runOf([{ ...agent("tech-lead", plan, [turn()]), childRunId: "p" }, gone, seat], [child("p", "pre-check"), child("i", "implementation"), child("s", "review")]);
    const trace2 = buildRunTrace(r2, topology);
    const st = runStats(r2, trace2);
    expect(st.stages.map((s: any) => [s.id, fmtCost(s.rows[0].stats.cost)])).toEqual([["preflight", "≈ 1,76 $"], ["implementation", "sin dato"], ["review", "sin dato"]]);
    expect([fmtCost(st.total!.cost), st.total!.incomplete]).toEqual(["≥ 1,76 $", true]);
    expect(st.stages[1].rows[0].stats!.durationMs).toBe(60_000);
    expect(linesOf(r2, "review")[0].stats!.cost!.usd).toBeNull();
    // It never got an agent: nothing was spent.
    const none = runOf([{ ...step("implement", null, { status: "failed", metrics: null }), childRunId: "i" }], [child("i", "implementation", { status: "failed" })], { status: "failed" });
    expect(runStats(none, buildRunTrace(none, topology)).stages).toEqual([]);
  });
  test("the passes another one replaced are still there to read, with how they ended", () => {
    const named = (r: any) => earlierPasses(r, topology).map((p: any) => [p.trace.stages[0].label, displaySteps(p.trace.stages[0], p.trace).map(text)]);
    // The round back failed: the run counts what it had delivered before.
    const back = [child("i", "implementation"), child("v", "validation", { startedAt: at(100) }), child("i2", "implementation", { parentWait: "implementation-r2", startedAt: at(200), status: "stopped", detail: "x" })];
    const w = (childRunId: string, result: any) => ({ ...agent("implement", result, [turn()]), childRunId });
    const failedBack = runOf([w("i", { estado: "implementado" }), { ...diff2, childRunId: "v" }, w("i2", { estado: "bloqueado" })], back);
    expect(named(failedBack)).toEqual([["02 Taller, vuelta tras la inspección", ["Arreglar lo encontrado · bloqueado"]]]);
    expect(earlierPasses(failedBack, topology)[0].trace.stages[0].steps[0].round).toBe(2);
    // A check sent it back once: its first pass and the check that failed.
    const fix = [child("i", "implementation"), child("v", "validation", { startedAt: at(100) }), child("i2", "implementation", { parentWait: "implementation-fix", startedAt: at(200) }), child("v2", "validation", { parentWait: "validation-fix", startedAt: at(300) })];
    const c = (childRunId: string, ok: boolean) => ({ ...step("checks", { ok, results: [{ ok, command: "bun test" }] }), childRunId });
    const fixed = runOf([w("i", { estado: "implementado" }), c("v", false), w("i2", { estado: "implementado" }), c("v2", true)], fix);
    expect(named(fixed).map((x: any) => x[0])).toEqual(["02 Taller, primera pasada", "03 Pruebas, primera pasada"]);
    const firstChecks = earlierPasses(fixed, topology)[1].trace.stages[0].steps[0];
    expect([firstChecks.status, firstChecks.overwritten]).toEqual(["failed", true]);
    expect(earlierPasses(failedBack, topology)[0].trace.stages[0].steps[0].overwritten).toBe(false);
    // A second pass of the round back writes in its own folder: the first round's files are still its own.
    const later = [...back.map((c) => ({ ...c, status: "completed" })), child("v2", "validation", { parentWait: "validation-r2", startedAt: at(300) }), child("i3", "implementation", { parentWait: "implementation-fix-r2", startedAt: at(400) }), child("v3", "validation", { parentWait: "validation-fix-r2", startedAt: at(500) })];
    const both = runOf([...["i", "i2", "i3"].map((id) => w(id, { estado: "implementado" })), ...["v", "v2", "v3"].map((id) => c(id, true))], later);
    expect(earlierPasses(both, topology).map((p: any) => [p.key, p.trace.stages[0].steps[0].overwritten])).toEqual([["i", false], ["v", false], ["i2", true], ["v2", true]]);
    // The second pass wrote its diff over the first one's: only its own copy is offered.
    const files = (...n: string[]) => n.map((p) => ({ path: `artifacts/${p}` }));
    expect(artifactsForStep("verify-diff", files("changes.patch", "a1-changes.patch"), true)).toEqual(["artifacts/a1-changes.patch"]);
    expect(artifactsForStep("verify-diff", files("changes.patch"), true)).toEqual([]);
    expect(artifactsForStep("verify-diff", files("changes.patch", "a1-changes.patch"))).toEqual(["artifacts/changes.patch"]);
    expect(artifactLabel("artifacts/a1-changes.patch")).toBe("Ver diff, primera pasada");
    expect(earlierPasses(runOf(pre(), [child("p", "pre-check")]), topology)).toEqual([]);
  });
  test("a stage opened on its own has its numbers too", () => {
    const alone = { ...child("i", "implementation"), steps: [agent("implement", { estado: "implementado" }, [turn()])] };
    expect(runStats(alone, buildRunTrace(alone, topology)).stages.map((s: any) => [s.id, s.rows.length])).toEqual([["implementation", 1]]);
  });
});

test("the list and the run page name a step the same way", () => {
  expect(["implement", "advise-blocker-2-x", "ci-result-1", "revisor-uno", "aplicar-politica", "algo-nuevo"].map(stepLabel)).toEqual(["Escribir el código", "Consultar al asesor", "Esperar a la CI", "Revisar el código", "Validar el plan", "algo-nuevo"]);
});
