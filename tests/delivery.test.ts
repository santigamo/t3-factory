// What the PR says once the work is done.
import { describe, expect, test } from "bun:test";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { deliveryBlocks, foldDelivery, initialDelivery } from "../workflows/factory/shared/delivery.ts";
import { applyPolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildWorkerPrompt } from "../workflows/factory/stages/implementation/worker.ts";
import { buildPrBody } from "../workflows/factory/stages/validation/publish.ts";
import { StrictSchema } from "./t3-double.ts";
import { undeclared } from "./schema-double.ts";

const PR = { titulo: "fix: a", resumen: "PLAN", secciones: [{ titulo: "Why", texto: "W" }, { titulo: "Validation", texto: "three runs" }], seccionChecks: "Validation" };
const D = (o = {}) => ({ plan: "200 ms", hecho: "waits for the event", motivo: "1 in 3 failed", ...o });

describe("the Taller corrects the PR's text", () => {
  test("only what it sends, by the exact title, and the plan's stays untouched", () => {
    const before = initialDelivery(PR);
    const out = foldDelivery(before, { pr: { resumen: " DONE ", secciones: [{ titulo: "Validation ", texto: "five runs" }] }, desvios: [D()], pruebasEjecutadas: ["bun test a", "bun test a"] });
    expect(out.pr).toEqual({ ...PR, resumen: "DONE", secciones: [PR.secciones[0], { titulo: "Validation", texto: "five runs" }] });
    expect(out).toMatchObject({ desvios: [D()], pruebas: ["bun test a"], avisos: [] });
    expect(before).toEqual(initialDelivery(PR));
    // Said again in the next pass: once.
    expect(foldDelivery(out, { desvios: [D({ motivo: "other words" })] }).desvios).toEqual([D()]);
  });
  test.each([
    ["a local path", { resumen: "see /Users/someone/x.ts" }, /no es publicable/],
    ["a secret", { secciones: [{ titulo: "Why", texto: `ghp_${"a".repeat(36)}` }] }, /Why.*no es publicable/],
    ["a heading", { secciones: [{ titulo: "Why", texto: "x\n## Mine" }] }, /encabezados/],
    ["too long", { resumen: "x".repeat(601) }, /demasiado largo/],
    ["empty", { secciones: [{ titulo: "Why", texto: " " }] }, /vacío/],
    ["a section that is not there", { secciones: [{ titulo: "Other", texto: "x" }] }, /no existe/],
  ])("%s is left out and said, and the PR goes on with what it had", (_n, pr, why) => {
    const out = foldDelivery(initialDelivery(PR), { pr });
    expect(out.pr).toEqual(PR);
    expect(out.avisos).toHaveLength(1);
    expect(out.avisos[0]).toMatch(why);
  });
  test("a run without PR text, or an older worker, changes nothing", () => {
    expect(foldDelivery(initialDelivery(undefined), { pr: { resumen: "x" } })).toEqual({ desvios: [], pruebas: [], avisos: [] });
    expect(foldDelivery(initialDelivery(PR), null)).toEqual(initialDelivery(PR));
  });
});

describe("the PR's body", () => {
  const base = { summary: "S", changedPaths: ["a.ts"], checks: { results: [{ ok: true, command: "x", durationMs: 1000 }] }, negativeTestStatus: "missing", riskLevel: 1, rootRunId: "r1", iteration: 1, entrega: { desvios: [D()], pruebas: ["bun test a (5 times)"] } };
  test("with the repo's template: what changed and why, and what the implementer ran next to the checks", () => {
    const body = buildPrBody({ ...base, secciones: PR.secciones, seccionChecks: PR.seccionChecks });
    expect(body).toContain("- ✅ `x` (1 s)\n\nRun by the implementer:\n\n- bun test a (5 times)\n\n**Changed from the plan**\n\n- 200 ms → waits for the event. 1 in 3 failed\n\n---");
    expect(body.match(/^## .+$/gm)).toEqual(["## Why", "## Validation"]);
  });
  test("without it the repo may be public: none of that", () => {
    const body = buildPrBody(base);
    for (const s of ["Changed from the plan", "implementer", "200 ms"]) expect(body).not.toContain(s);
  });
  test("nothing to tell adds nothing", () => {
    for (const entrega of [null, { desvios: [], pruebas: [] }]) expect(buildPrBody({ ...base, entrega, secciones: PR.secciones, seccionChecks: "Validation" })).not.toMatch(/Changed|implementer/);
  });
  test("a line that cannot be published is counted, not shown; a name in it calls nobody", () => {
    const { desvios, pruebas } = deliveryBlocks({ desvios: [D(), D({ hecho: "read /home/someone/x" }), ...Array.from({ length: 10 }, (_, i) => D({ hecho: `h${i}` }))], pruebas: ["cat /Users/someone/log", "ask @someone about `@types/node`"] });
    expect(desvios).not.toContain("/home/");
    expect(desvios).toEndWith("- 3 more, not shown here");
    expect(pruebas).toBe("Run by the implementer:\n\n- ask @\u200bsomeone about `@types/node`");
  });
});

describe("the implementer's brief", () => {
  const ask = (pr: any) => buildWorkerPrompt({ task: "x", politica: { allowedPaths: ["a.ts"], stayClearPaths: [] }, validacion: { pr }, revision: null }, { path: "/wt", branch: "b", baseBranch: "main", baseSha: "a".repeat(40) });
  test("has the text to compare with, and its sections only when the repo has them", () => {
    expect(ask(PR)).toContain('"texto": "three runs"');
    expect(ask(PR)).toContain("`secciones`, cada una con su `titulo` exacto");
    expect(ask({ titulo: "t", resumen: "R" })).not.toContain("`secciones`");
    expect(ask(undefined)).not.toContain("DESCRIPCIÓN DEL PR");
  });
  test("what it may answer is declared", () => {
    const worker = { estado: "implementado", resumen: "r", pruebasEjecutadas: [], pruebaNegativa: null, bloqueos: [], desvios: [D()], pr: { resumen: "x", secciones: [{ titulo: "Why", texto: "x" }] } };
    expect(undeclared((makeSchemas(StrictSchema) as any).WorkerResultSchema, worker)).toEqual([]);
  });
});

test("the branch says it is a fix when the task is one", () => {
  const branch = (tipo: any, payload = {}) => applyPolicy(import.meta.dir, { allowedPaths: ["a.ts"], stayClearPaths: [], riskSuggested: 1, ficha: tipo ? { tipo } : undefined }, { task: "abc-1: x", ...payload }).branch;
  expect([branch("fix"), branch("feature"), branch("docs"), branch(null), branch("feature", { kind: "review-fixes" })]).toEqual(["fix/abc-1", "feat/abc-1", "feat/abc-1", "feat/abc-1", "fix/abc-1"]);
});
