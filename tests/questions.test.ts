// The questions as T3 gets them, and the answers as T3 hands them back.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ui from "../apps/factory-ui/src/lib/answers.js";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { askGroup, blockerQuestion, FINDING_CHOICES, findingQuestion, OPTIONS_TITLE, OWN, questionNames, readReason, SCOPE_CHOICES, scopeQuestion, STOP, VERDICT_CHOICES, verdictQuestion, writeReason } from "../workflows/factory/shared/questions.ts";
import { runUsage } from "../workflows/factory/shared/usage.ts";
import { makeHumanReviewNode } from "../workflows/factory/stages/preflight/human-review.ts";
import { checkAsk } from "./ask-double.ts";
import { Effect, makeT3, Option, Stopped, StrictSchema } from "./t3-double.ts";

const B = { id: "b1", pregunta: "Q?", consecuenciaSiFalla: "BAD", opciones: ["Sí", "No"], efectos: ["ea", "eb"], recomendada: "Sí", contexto: "CTX", hoy: "TODAY" };
const PR = { id: "pr-conflict", pregunta: "PR?", consecuenciaSiFalla: "c", opciones: ["Wait", "Go"], recomendada: "Wait", contexto: "x", optionIds: [{ id: "enqueue", label: "Wait" }, { id: "parallel", label: "Go" }] };
const ADV = { blockerId: "b1", ok: true, opcionRecomendada: "No", explicacion: "ADVISOR SAYS" };
const values = (q: any) => q.choices.map((c: any) => c.value);
const asT3 = (q: any) => checkAsk(`revision-humana.${q.id}`, { title: q.title, choices: q.choices, kind: "plan", data: { body: q.body, factory: q.data } });

describe("what is asked", () => {
  test("a doubt: its options with what each changes and who recommends it, one's own words, and stopping", () => {
    const q = blockerQuestion(B, ADV);
    expect(asT3(q)).toEqual(["Sí", "No", OWN, STOP]);
    expect(q.choices[0].description).toBe("ea. La recomienda el Tech Lead.");
    expect(q.choices[1].description).toBe("eb. La recomienda el asesor.");
    expect(q.choices[2]).toMatchObject({ requireReason: true });
    for (const s of ["TODAY", "BAD", "CTX", "ADVISOR SAYS"]) expect(q.body).toContain(s);
    expect(q.data).toEqual({ duda: B, asesor: ADV });
  });
  test("an advisor that failed or was replaced by the Tech Lead's pick recommends nothing", () => {
    for (const bad of [{ ...ADV, ok: false }, { ...ADV, sustituida: true }]) {
      const q = blockerQuestion(B, bad);
      expect([q.choices[1].description, q.body.includes("ADVISOR SAYS")]).toEqual(["eb.", false]);
    }
    // Effects that do not line up with the options would be told of the wrong one.
    expect(blockerQuestion({ ...B, efectos: ["only one"] }).choices.slice(0, 2)).toEqual([{ value: "Sí", description: "La recomienda el Tech Lead." }, { value: "No" }]);
  });
  test("long options go in the text as well, at its end: T3's list cuts them", () => {
    expect(blockerQuestion(B, ADV).body).not.toContain(OPTIONS_TITLE);
    for (const over of [{ opciones: ["o".repeat(41), "No"] }, { efectos: ["e".repeat(91), "eb"] }]) {
      const b = { ...B, recomendada: "No", ...over };
      const [, list] = blockerQuestion(b).body.split(`\n\n${OPTIONS_TITLE}\n`);
      expect(list.split("\n")).toEqual([`- **${b.opciones[0]}**: ${b.efectos[0]}.`, "- **No**: eb. La recomienda el Tech Lead."]);
    }
    expect(blockerQuestion({ ...B, efectos: ["¿Seguro?", "eb"] }).choices[0].description).toBe("¿Seguro? La recomienda el Tech Lead.");
  });
  test("one about a PR has only its own options, and nobody's recommendation", () => {
    const q = blockerQuestion(PR);
    expect(values(q)).toEqual(["Wait", "Go", STOP]);
    expect(q.choices[0].description).toBe("Opción por defecto.");
  });
  test("whether to go on: closing only what is said to be done, implementing only what has files", () => {
    expect(values(verdictQuestion({ veredicto: "yaResuelto", allowedPaths: ["a"], notas: ["N1"] }))).toEqual([VERDICT_CHOICES.cerrar, VERDICT_CHOICES.implementar, STOP]);
    expect(values(verdictQuestion({ veredicto: "yaResuelto" }))).toEqual([VERDICT_CHOICES.cerrar, STOP]);
    expect(values(verdictQuestion({ veredicto: "revisar", allowedPaths: ["a"] }))).toEqual([VERDICT_CHOICES.implementar, STOP]);
  });
  test("a finding: leaving it as it is needs a reason", () => {
    const h = { id: "H2", titulo: "TITLE", archivo: "a.ts", linea: 3, severidad: "major", escenario: "SCENE", comprobacion: "CHECK", arreglo: "FIX", tocaDiseno: true };
    const q = findingQuestion(h);
    expect(asT3(q)).toEqual(Object.values(FINDING_CHOICES));
    expect(q.choices.filter((c) => c.requireReason).map((c) => c.value)).toEqual([FINDING_CHOICES.aceptar]);
    for (const s of ["a.ts:3", "toca el diseño", "SCENE", "CHECK", "FIX"]) expect(q.body).toContain(s);
    expect(findingQuestion({ ...h, tocaDiseno: undefined }).body).toContain("no se pudo comprobar");
  });
  test("files outside the plan: all of them, with diffs that fit, and whether a note is of any use", () => {
    const files = Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.ts`, motivo: "WHY", razon: "ASK", diff: "x".repeat(6000) }));
    const q = scopeQuestion(files, false);
    expect(asT3(q)).toEqual(Object.values(SCOPE_CHOICES));
    expect(q.data.archivos).toHaveLength(30);
    expect(JSON.stringify(q.data).length).toBeLessThan(60000);
    expect(q.body).toContain("`f29.ts`");
    expect(q.body).toContain("no la leería nadie");
    expect(scopeQuestion(files.slice(0, 1), true)).toMatchObject({ title: expect.stringContaining("f0.ts"), data: { admiteNota: true, archivos: [{ diff: "x".repeat(6000) }] } });
    expect(scopeQuestion(files, true).body).not.toContain("no la leería nadie");
  });
  test("names are safe for T3 and never repeat, whatever a model called them", () => {
    expect(questionNames("g", ["b1", "b1", "¿Qué tal?", "a/b c", "", "x".repeat(90)])).toEqual(["g.b1", "g.b1-2", "g.Qu-tal", "g.a-b-c", "g.5", `g.${"x".repeat(40)}`]);
    // The name made up for one can be the one another has.
    expect(questionNames("g", ["b-3", "b?", "b!", "b"])).toEqual(["g.b-3", "g.b", "g.b-2", "g.b-4"]);
  });
});

describe("the reason of an answer", () => {
  test("words are the note; an object says more; words that only look like one stay words", () => {
    expect(readReason("  keep it ")).toEqual({ nota: "keep it" });
    expect(readReason(undefined)).toEqual({ nota: "" });
    expect(readReason('{"nota":" n ","abre":["a/",3],"calidad":"necesario","enviadaPor":"X"}')).toEqual({ nota: "n", abre: ["a/"], calidad: "necesario", enviadaPor: "X" });
    for (const words of ['{"nota": broken', "{}", '{"nota":"n","other":1}', "[1]", '{a} is the format']) expect(readReason(words)).toEqual({ nota: words });
  });
  test("both sides write it so that it reads back the same", () => {
    const cases = [{ nota: "n" }, { respuesta: "mine" }, { nota: "{x}" }, { nota: "n", abre: ["a/"] }, { respuesta: "mine", nota: "n" }, { nota: " ", abre: [] }];
    for (const c of cases) {
      const page = (ui.reason(c) as any).reason;
      expect(page).toBe(writeReason(c) as any);
      const back = readReason(page);
      // On its own, one's answer travels as plain words: the choice says it is the answer.
      const alone = (c as any).respuesta && !c.nota;
      expect(back.nota).toBe(alone ? "mine" : (c.nota || "").trim());
      expect(back.abre ?? []).toEqual((c as any).abre ?? []);
    }
    expect(writeReason({ nota: "n" })).toBe("n");
  });
  test("the page uses the same words as the factory", () => {
    const py = fs.readFileSync(path.join(import.meta.dir, "../apps/factory-ui/server.py"), "utf8");
    expect(py).toContain(`CLOSE_CHOICE = ${JSON.stringify(VERDICT_CHOICES.cerrar)}\nSTOP_CHOICES = {${JSON.stringify(STOP)}, ${JSON.stringify(SCOPE_CHOICES.parar)}}`);
    expect([ui.STOP, ui.OWN, ui.CLOSE, ui.GO_ON, ui.FINDING, ui.SCOPE]).toEqual([STOP, OWN, VERDICT_CHOICES.cerrar, VERDICT_CHOICES.implementar, FINDING_CHOICES, SCOPE_CHOICES]);
  });
});

describe("the human review", () => {
  const schemas = makeSchemas(StrictSchema) as any;
  // `said`: the raw answer to each question, by its id.
  const review = (said: Record<string, any>, { bloqueantes = [B, PR], veredicto = "revisar", allowedPaths = ["a.ts"] } = {}) => {
    const t = makeT3({ wait: (name: string) => (said[name.split(".")[1]] ? { value: said[name.split(".")[1]] } : null) });
    const node = makeHumanReviewNode({ T3: t.T3, Effect, Option, schemas });
    return { ...t, go: () => node(bloqueantes, { rootRunId: "root1", veredicto, notas: [], allowedPaths, asesorias: [ADV] }).next().value };
  };
  test("each answer becomes the decision the run reads, once, in one step", () => {
    const r = review({ b1: { choice: OWN, reason: "MY WAY" }, "pr-conflict": { choice: "Go", reason: "careful" } });
    expect(r.go()).toEqual({ accion: "implementar", enviadaPor: "Phone", decisiones: [{ id: "b1", pregunta: "Q?", respuesta: "MY WAY", personalizada: true, nota: "" }, { id: "pr-conflict", pregunta: "PR?", respuesta: "Go", optionId: "parallel", nota: "careful" }] });
    expect(r.ran).toEqual(["revision-humana.b1", "revision-humana.pr-conflict", "revision-humana"]);
    expect(r.asked.map((a) => [a.spec.kind, a.spec.timeout, a.spec.data.factory.indice, a.spec.data.factory.total, a.spec.data.factory.rootRunId])).toEqual([["plan", "2 days", 1, 2, "root1"], ["plan", "2 days", 2, 2, "root1"]]);
    const full = review({ b1: { choice: OWN, reason: '{"respuesta":"MINE","nota":"N","calidad":"incorrecto"}' }, "pr-conflict": { choice: "Wait", reason: '{"nota":"","calidad":"whatever"}' } }).go();
    expect(full.decisiones[0]).toMatchObject({ respuesta: "MINE", nota: "N", calidad: "incorrecto" });
    expect(full.decisiones[1]).not.toHaveProperty("calidad");
  });
  test("stopping in one stops the run; one left without answer too", () => {
    expect(review({ b1: { choice: STOP }, "pr-conflict": { choice: "Go" } }).go).toThrow(new Stopped("parado por revisión humana"));
    expect(review({ b1: { choice: "Sí" } }).go).toThrow(new Stopped("parado por revisión humana"));
  });
  test("whether to go on is asked when nothing else asks it", () => {
    const names = (over: any) => { const r = review({ veredicto: { choice: VERDICT_CHOICES.implementar }, b1: { choice: "Sí" } }, over); r.go(); return r.ran.slice(0, -1); };
    expect(names({ bloqueantes: [B] })).toEqual(["revision-humana.b1"]);
    expect(names({ bloqueantes: [] })).toEqual(["revision-humana.veredicto"]);
    expect(names({ bloqueantes: [B], veredicto: "yaResuelto" })).toEqual(["revision-humana.veredicto", "revision-humana.b1"]);
    // The answers do not slip one place.
    expect(review({ veredicto: { choice: VERDICT_CHOICES.implementar }, b1: { choice: "No" } }, { bloqueantes: [B], veredicto: "yaResuelto" }).go().decisiones).toMatchObject([{ id: "b1", respuesta: "No" }]);
    expect(review({ veredicto: { choice: VERDICT_CHOICES.cerrar } }, { bloqueantes: [], veredicto: "yaResuelto" }).go).toThrow(new Stopped("ticket cerrado como ya resuelto"));
  });
  test("a doubt with an option that reads like closing the task, or called like the verdict, is still a doubt", () => {
    const odd = { ...B, id: "veredicto", opciones: [VERDICT_CHOICES.cerrar, "No"], efectos: ["e", "f"] };
    expect(review({ veredicto: { choice: VERDICT_CHOICES.cerrar } }, { bloqueantes: [odd] }).go().decisiones[0]).toMatchObject({ respuesta: VERDICT_CHOICES.cerrar });
  });
  test("a terminal is nobody's name", () => {
    const t = makeT3();
    const ask = () => ({ *[Symbol.iterator](): any { return { value: { choice: "A", answeredBy: "t3 workflow signal" } }; } });
    const [a] = askGroup({ T3: { ...t.T3, ask }, Effect, Option }, { grupo: "g-g", rootRunId: "r", kind: "k", preguntas: [{ id: "1", title: "t", choices: ["A"], body: "" }] }).next().value;
    expect(a.quien).toBeNull();
  });
});

describe("what the page sends", () => {
  const qs = [{ wait: "g.v", id: "veredicto", factory: { veredicto: "yaResuelto" } }, { wait: "g.1", id: "b1" }, { wait: "g.2", id: "b2" }];
  test("one answer per open question, or the only one that ends the run", () => {
    const dec = { b1: { choice: "Sí", note: "n" }, b2: { custom: true, choice: " MINE ", note: "", calidad: "necesario" } };
    expect(ui.reviewAnswers(qs, "implementar", dec)).toEqual([{ wait: "g.v", choice: ui.GO_ON }, { wait: "g.1", choice: "Sí", reason: "n" }, { wait: "g.2", choice: OWN, reason: '{"respuesta":" MINE ","calidad":"necesario"}' }]);
    expect(ui.reviewAnswers(qs, "parar", dec)).toEqual([{ wait: "g.v", choice: STOP }]);
    expect(ui.reviewAnswers(qs, "cerrar", dec)).toEqual([{ wait: "g.v", choice: ui.CLOSE }]);
    // The verdict was answered elsewhere: there is nothing left to close with. And a doubt called like it is a doubt.
    expect([Boolean(ui.canClose(qs)), Boolean(ui.canClose(qs.slice(1))), Boolean(ui.canClose(undefined))]).toEqual([true, false, false]);
    expect(ui.reviewAnswers([{ wait: "g.v", id: "veredicto", factory: { duda: {} } }], "implementar", { veredicto: { choice: "No" } })).toEqual([{ wait: "g.v", choice: "No" }]);
  });
  test("findings: paths only to fix, nothing with one left open", () => {
    const f = [{ wait: "d.H1", id: "H1" }, { wait: "d.H2", id: "H2" }, { wait: "d.H3", id: "H3" }];
    expect(ui.findingAnswers(f, { H1: { accion: "arreglar", nota: "n", abre: ["a/"] }, H2: { accion: "aceptar", nota: "why", abre: ["a/"] }, H3: { accion: "dejar", nota: "x" } })).toEqual([
      { wait: "d.H1", choice: "Arreglar", reason: '{"nota":"n","abre":["a/"]}' }, { wait: "d.H2", choice: "Aceptar así", reason: "why" }, { wait: "d.H3", choice: "Dejar abierto" },
    ]);
    expect(ui.scopeAnswers([{ wait: "a.decision", id: "decision" }], "ampliar", " n ")).toEqual([{ wait: "a.decision", choice: "Ampliar y seguir", reason: "n" }]);
  });
});

describe("what the run used, for T3 to show", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const turn = (over = {}) => ({ model: "m-1", status: "completed", usageStatus: "complete", startedAt: "2026-06-01T00:00:00Z", durationMs: 1000, inputTokens: 1000, cachedInputTokens: 600, cacheCreationTokens: 0, outputTokens: 100, ...over });
  const used = (turns: any[], prices: any = { "m-1": [{ fresh: 10, read: 1, output: 50 }] }, more: any[] = []) => {
    const runsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-use-"));
    dirs.push(runsRoot);
    fs.mkdirSync(path.join(runsRoot, "r1/artifacts"), { recursive: true });
    fs.writeFileSync(path.join(runsRoot, "r1/artifacts/metrics.json"), JSON.stringify({ steps: [{ metrics: { turnsDetail: turns } }, { metrics: null }, ...more] }));
    if (prices) fs.writeFileSync(path.join(runsRoot, "prices.json"), JSON.stringify({ models: prices }));
    return runUsage("r1", { runsRoot });
  };
  test("tokens and cost, as the page counts them", async () => {
    // 400 new at 10, 600 read at 1 and 100 out at 50, per million.
    expect(await used([turn(), turn()])).toEqual({ turnos: 2, modelos: ["m-1"], agentesMs: 2000, tokens: { entrada: 2000, deCache: 1200, salida: 200 }, incompleto: false, coste: { usd: 0.0192, minimo: false } });
  });
  test("what is not known is said or left out, never zero", async () => {
    expect(await used([turn(), turn({ inputTokens: null, usageStatus: "unavailable" })])).toMatchObject({ incompleto: true, coste: { minimo: true } });
    expect(await used([turn()], null)).toMatchObject({ coste: null, tokens: { entrada: 1000 } });
    expect(await used([])).toBeNull();
    // An agent whose turns T3 dropped: one turn more that told nothing, as the page counts it.
    const lost = { name: "implement", status: "completed", threadId: "t", startedAt: "2026-06-01T00:00:00Z", endedAt: "2026-06-01T00:00:05Z", metrics: null };
    expect(await used([turn()], undefined, [lost])).toMatchObject({ turnos: 2, agentesMs: 6000, incompleto: true, coste: { minimo: true } });
    // T3 would pause the run over a number that is not one.
    expect(await used([turn()], { "m-1": [{ fresh: "bad", read: 1, output: 50 }] })).toBeNull();
    expect(await runUsage("../x", { runsRoot: "/nowhere" })).toBeNull();
    expect(await runUsage("r1", { runsRoot: "/nowhere", costModule: "/nope.js" })).toBeNull();
  });
});
