import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, hardStayClearOf, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { applyConflictDecisions } from "../workflows/factory/stages/preflight/workflow.ts";
import { buildTechLeadPrompt } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyHandoff } from "../workflows/factory/stages/preflight/verify-handoff.ts";
import { buildWorkerPrompt } from "../workflows/factory/stages/implementation/worker.ts";
import { checksFixFinding } from "../workflows/factory/stages/validation/checks.ts";
import { buildPrBody } from "../workflows/factory/stages/validation/publish.ts";
import { verifyDiff } from "../workflows/factory/stages/validation/verify-diff.ts";
import { buildFinalReport, writeFinalReport } from "../workflows/factory/shared/final.ts";
import { buildRunTrace } from "../apps/factory-ui/src/lib/runDetail.js";
import { stepLabel } from "../apps/factory-ui/src/lib/runList.js";
import {
  expandPolitica, isProtectedPath, judgePath, judgeRound, makeScopeExpansionNode, measurePath, mergeAdvice, weakensTests, diffLines,
} from "../workflows/factory/stages/implementation/scope-expansion.ts";

const OLD_HOME = process.env.T3_HOME;
afterEach(() => {
  if (OLD_HOME === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = OLD_HOME;
});
const tmp = (p = "t3f-scope-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const RULES = [
  { match: ["infra/**"], risk: 2, reason: "Infra", checks: ["pnpm run infra"] },
  { match: ["packages/core/**"], risk: 1, checks: ["pnpm run core"] },
  { match: ["legal/**"], risk: 1, requiresHumanApproval: true, reason: "Legal" },
];

// A repo with a base commit; the "worktree" is the repo itself.
function repo(policy: any = {}) {
  const home = tmp("t3f-home-");
  process.env.T3_HOME = home;
  const dir = tmp();
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  g("init", "-q", "-b", "feat/x");
  g("config", "user.email", "a@b.c");
  g("config", "user.name", "n");
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("src/a.ts", "export const a = 1;\n");
  write("packages/core/list.test.ts", 'test("ids", () => {\n  expect(ids).toEqual(["a"]);\n});\n');
  write("src/other.ts", "export const o = 1;\n");
  write(".t3/factory.policy.json", JSON.stringify({ defaultChecks: ["pnpm run lint"], riskRules: RULES, scopeExpansion: {}, ...policy }));
  g("add", "-A");
  g("commit", "-qm", "base");
  const baseSha = g("rev-parse", "HEAD");
  const politica = applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: ["packages/"], riskSuggested: 1 }, { task: "abc-1: x" });
  return { dir, home, write, politica, checkout: { path: dir, branch: "feat/x", baseBranch: "main", baseSha, reused: false, depsInstalled: false } };
}
const LIST = "packages/core/list.test.ts";
const LIST_DIFF = '-  expect(ids).toEqual(["a"]);\n+  expect(ids).toEqual(["a", "b"]);';
const editList = (r: any) => r.write(LIST, 'test("ids", () => {\n  expect(ids).toEqual(["a", "b"]);\n});\n');

describe("the judge", () => {
  const politica = () => repo().politica;
  const judge = (over: any, p = politica(), autoUsed = 0) => judgePath({ path: LIST, diff: LIST_DIFF, ...over }, { politica: p, riskRules: RULES, autoUsed });

  test("a small test edit enters alone, even where the Tech Lead said to stay clear", () => {
    expect(judge({}).via).toBe("juez");
  });
  test("risk, protected files and the launcher's closed paths go to a person", () => {
    expect(judge({ path: "infra/a.test.ts" })).toMatchObject({ via: "humano" });
    expect(judge({ path: "legal/a.test.ts" })).toMatchObject({ via: "humano" });
    expect(judge({ path: "package.json" })).toMatchObject({ via: "humano" });
    expect(judge({}, { ...politica(), hardStayClearPaths: ["packages/"] })).toMatchObject({ via: "humano" });
    // The run already works under that rule: nothing new to ask.
    expect(judge({ path: "infra/a.test.ts" }, { ...politica(), allowedPaths: ["infra/main.ts"] }).via).toBe("juez");
  });
  test("code, big edits, too many files, no diff, a deletion or a weaker test go to the advisor", () => {
    expect(judge({ path: "src/other.ts" }).via).toBe("asesor");
    expect(judge({ diff: "+x\n".repeat(31) }).via).toBe("asesor");
    expect(judge({ diff: "+x\n".repeat(30) }).via).toBe("juez");
    expect(judge({}, politica(), 3).via).toBe("asesor");
    expect(judge({ diff: "" }).via).toBe("asesor");
    expect(judge({ medida: { added: [], removed: ["x"], borrado: true } }).via).toBe("asesor");
    expect(judge({ diff: "-  expect(a).toBe(1);" }).via).toBe("asesor");
    // Without an advisor in the policy, doubts go to the person.
    const p = politica();
    expect(judge({ path: "src/other.ts" }, { ...p, scopeExpansion: { ...p.scopeExpansion, advisor: false } }).via).toBe("humano");
  });
  test("weaker tests: fewer assertions, fewer tests or a new skip", () => {
    const w = (d: string) => weakensTests(diffLines(d));
    expect(w(LIST_DIFF)).toBeNull();
    expect(w("-  expect(x).toBe(1);\n+  foo();")).toBe("quita comprobaciones");
    expect(w('-test("a", () => {')).toBe("quita tests");
    expect(w('-test("a", () => {\n+test.skip("a", () => {')).toBe("salta tests");
    expect(diffLines("--- a/x\n+++ b/x\n+y").added).toEqual(["y"]);
  });
  test("protected files at any depth", () => {
    for (const p of ["package.json", "apps/x/package.json", ".github/workflows/ci.yml", "tsconfig.json", "apps/x/vite.config.ts", ".t3/factory.policy.json", "AGENTS.md"]) expect(isProtectedPath(p)).toBe(true);
    for (const p of ["src/config.ts", "src/package.ts", "docs/a.md"]) expect(isProtectedPath(p)).toBe(false);
  });
  test("a round measures what is already edited, not what the worker says", () => {
    const r = repo();
    r.write(LIST, "x\n".repeat(40));
    const measure = (p: string) => measurePath(r.dir, r.checkout.baseSha, p);
    const { items } = judgeRound({ peticiones: [{ path: LIST, motivo: "m", diff: LIST_DIFF }], politica: r.politica, riskRules: RULES, measure });
    expect(items[0].via).toBe("asesor");
    // Untracked, deleted and lines that look like headers.
    r.write("n.test.ts", "a\nb\n");
    expect(measure("n.test.ts")).toMatchObject({ added: ["a", "b"], borrado: false });
    fs.rmSync(path.join(r.dir, "src/other.ts"));
    expect(measure("src/other.ts").borrado).toBe(true);
    r.write("src/a.ts", "-- x\n");
    expect(measure("src/a.ts")).toMatchObject({ added: ["-- x"], removed: ["export const a = 1;"] });
  });
  test("globs, escapes and .git are invalid; paths already in the plan are dropped; files count in the round", () => {
    const r = repo({ scopeExpansion: { maxFiles: 1 } });
    const measure = () => ({ added: [], removed: [], borrado: false });
    const ask = (paths: string[]) => judgeRound({ peticiones: paths.map((p) => ({ path: p, motivo: "m", diff: "+x" })), politica: r.politica, riskRules: RULES, measure });
    expect(ask(["../x.test.ts", "src/*.test.ts", "src/", ".git/config"]).invalidas).toHaveLength(4);
    expect(ask(["src/a.ts"]).items).toEqual([]);
    expect(ask(["a.test.ts", "a.test.ts", "b.test.ts"]).items.map((i: any) => i.via)).toEqual(["juez", "asesor"]);
  });
  test("only a clear yes from the advisor widens", () => {
    const it = { path: "src/other.ts", via: "asesor", razon: "r" };
    const adv = (decisiones: any[]) => mergeAdvice([it], { outcome: "done", value: { decisiones } })[0].via;
    expect(adv([{ path: it.path, veredicto: "consecuencia_directa", explicacion: "e" }])).toBe("asesor");
    expect(adv([{ path: it.path, veredicto: "cambio_de_diseno", explicacion: "e" }])).toBe("humano");
    expect(adv([{ path: it.path, veredicto: "dudoso", explicacion: "e" }])).toBe("humano");
    expect(adv([])).toBe("humano");
    expect(mergeAdvice([it], { outcome: "failed", reason: "timeout" })[0].via).toBe("humano");
  });
});

describe("the widened plan", () => {
  test("adds the path, its checks and who approved it; never lowers risk nor changes the branch", () => {
    const r = repo();
    const next = expandPolitica(r.dir, { ...r.politica, riskLevel: 2, requiresNegativeTest: true }, [{ path: LIST, motivo: "m", via: "juez", razon: "z" }]);
    expect(next.allowedPaths).toEqual(["src/a.ts", LIST]);
    expect(next.requiredChecks.sort()).toEqual(["pnpm run core", "pnpm run lint"]);
    expect(next).toMatchObject({ riskLevel: 2, requiresNegativeTest: true, branch: r.politica.branch, worker: r.politica.worker });
    expect(next.scopeExpansions).toEqual([{ path: LIST, motivo: "m", por: "juez", razon: "z" }]);
    const infra = expandPolitica(r.dir, r.politica, [{ path: "infra/a.ts", motivo: "m", via: "humano", razon: "z" }], { nota: "ok" });
    expect(infra).toMatchObject({ riskLevel: 2, requiresNegativeTest: true });
    expect(infra.scopeExpansions[0].nota).toBe("ok");
    // Approved again by someone else: one entry, the latest.
    expect(expandPolitica(r.dir, next, [{ path: LIST, motivo: "m", via: "asesor", razon: "y" }]).scopeExpansions.map((e: any) => e.por)).toEqual(["asesor"]);
  });
  test("verify-diff accepts widened paths over the Tech Lead's stayClearPaths, and nothing else", () => {
    const r = repo();
    r.write("src/a.ts", "export const a = 2;\n");
    editList(r);
    expect(verifyDiff(r.checkout, r.politica).ok).toBe(false);
    const next = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "juez", razon: "z" }]);
    expect(verifyDiff(r.checkout, next).violations).toEqual([]);
    r.write("packages/core/x.test.ts", "x\n");
    expect(verifyDiff(r.checkout, next).ok).toBe(false);
  });
  test("final.json and the PR say what was added and who approved it", () => {
    const scopeExpansions = [{ path: LIST, motivo: "the list\nchanged", por: "juez", razon: "z" }];
    const f = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight: { politica: { scopeExpansions } } });
    expect(f.ampliaciones).toEqual([{ path: LIST, motivo: "the list\nchanged", por: "juez", razon: "z", nota: null }]);
    expect(f.senales.ampliaciones).toBe(1);
    const base = { summary: "s", changedPaths: [LIST], checks: null, negativeTestStatus: "", riskLevel: 1, rootRunId: "r", iteration: 1 };
    const pub = buildPrBody({ ...base, ampliaciones: scopeExpansions });
    expect(pub).toContain(`- \`${LIST}\` (approved by automatic rule)`);
    // Without the repo's template the body may be public: no reasons.
    expect(pub).not.toContain("the list");
    expect(buildPrBody({ ...base, ampliaciones: scopeExpansions, secciones: [{ titulo: "Why", texto: "x" }] })).toContain("(approved by automatic rule): the list changed");
    expect(buildPrBody(base)).not.toContain("Added to the plan");
  });
  test("a run that stops later still reports what was widened", () => {
    const r = repo();
    fs.mkdirSync(path.join(r.home, "factory-runs", "root1", "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(r.home, "factory-runs", "root1", "artifacts", "policy-ampliada.json"), JSON.stringify({ scopeExpansions: [{ path: LIST, motivo: "m", por: "juez", razon: "z" }] }));
    expect(writeFinalReport({ rootRunId: "root1", estado: "stopped", preflight: { politica: r.politica } }).ampliaciones).toHaveLength(1);
  });
});

// Drives the real node with fakes: agents and waits answer from a script, steps run for real.
function drive(r: any, { first, turns = [], advice = null, answer = null }: any) {
  const log: string[] = [];
  const op = (v: any) => ({ *[Symbol.iterator]() { return v; } }) as any;
  const Effect = {
    fn: (g: any) => (...a: any[]) => g(...a),
    sync: (f: any) => ({ run: f, *[Symbol.iterator]() { return f(); } }),
    try: ({ try: t }: any) => ({ run: t }),
  };
  const agent = { try: (name: string, spec: any) => (log.push(name), op(name.startsWith("asesorar") ? advice : { outcome: "done", thread: spec.thread, value: turns.shift()() })) };
  const T3 = {
    agent,
    step: (name: string, _o: any, eff: any) => (log.push(name), op(JSON.parse(JSON.stringify(eff.run())))),
    stop: (why: string) => ({ *[Symbol.iterator]() { throw new Error(`STOP ${why}`); } }),
    wait: (name: string) => (log.push(name), op(answer)),
  };
  const Option = { isNone: (x: any) => x === null };
  const node = makeScopeExpansionNode({ T3, Effect, Option, schemas: {}, defaultModels: {} });
  const it = node({ project: r.dir, task: "t", politica: r.politica }, { id: "run1" }, r.checkout, { outcome: "done", thread: { threadId: "th" }, value: first }, { rootRunId: "root1", iteration: 1, timeout: "25 minutes" });
  return { log, out: () => it.next().value };
}
const ask = (...paths: string[]) => ({ estado: "ampliar", resumen: "", bloqueos: [], ampliaciones: paths.map((p) => ({ path: p, motivo: "m", diff: LIST_DIFF })) });
const DONE = { estado: "implementado", resumen: "ok", bloqueos: [] };

describe("the round trip", () => {
  test("without the policy key, or without a request, nothing runs", () => {
    const r = repo();
    const { scopeExpansion, ...closed } = r.politica;
    const a = drive({ ...r, politica: closed }, { first: ask(LIST) });
    expect(a.out().politica).toBe(closed);
    const b = drive(r, { first: DONE });
    expect(b.out().politica).toBe(r.politica);
    expect([...a.log, ...b.log]).toEqual([]);
  });
  test("an automatic approval goes on in the same thread and is measured after", () => {
    const r = repo();
    const d = drive(r, { first: ask(LIST), turns: [() => (editList(r), DONE)] });
    const out = d.out();
    expect(d.log).toEqual(["juzgar-ampliacion", "aplicar-ampliacion", "implement-ampliado", "juzgar-ampliacion-2"]);
    expect(out.res.value.estado).toBe("implementado");
    expect(out.politica.scopeExpansions.map((e: any) => e.por)).toEqual(["juez"]);
    expect(fs.existsSync(path.join(r.home, "factory-runs/root1/artifacts/policy-ampliada.json"))).toBe(true);
  });
  test("an automatic approval that outgrew its limits goes up after the edit", () => {
    const r = repo();
    const advice = { outcome: "done", value: { decisiones: [{ path: LIST, veredicto: "cambio_de_diseno", explicacion: "no" }] } };
    const run = (answer: any) => drive(r, { first: ask(LIST), turns: [() => (r.write(LIST, "x\n".repeat(40)), DONE)], advice, answer });
    const yes = run({ value: { accion: "ampliar" } });
    expect(yes.out().politica.scopeExpansions.map((e: any) => e.por)).toEqual(["humano"]);
    expect(yes.log.slice(3)).toEqual(["juzgar-ampliacion-2", "asesorar-ampliacion-2", "ampliar-alcance-2", "aplicar-ampliacion-2"]);
    r.write(LIST, 'test("ids", () => {\n  expect(ids).toEqual(["a"]);\n});\n');
    expect(() => run({ value: { accion: "parar" } }).out()).toThrow(/STOP Worker bloqueado: ampliar el alcance a packages/);
  });
  test("a person decides on risk; no answer stops the run and the question is on disk", () => {
    const r = repo();
    const d = drive(r, { first: ask("infra/a.ts"), answer: null });
    expect(() => d.out()).toThrow(/nadie respondió/);
    const p = JSON.parse(fs.readFileSync(path.join(r.home, "factory-runs/root1/artifacts/ampliacion-pendiente.json"), "utf8"));
    expect(p).toMatchObject({ waitRunId: "run1", wait: "ampliar-alcance" });
    expect(p.archivos.map((a: any) => a.path)).toEqual(["infra/a.ts"]);
  });
  test("asks at most twice, never with an empty or invalid request", () => {
    const r = repo();
    const again = drive(r, { first: ask("a.test.ts"), turns: [() => ask("b.test.ts"), () => ask("c.test.ts")] });
    expect(() => again.out()).toThrow(/más de 2 veces/);
    expect(() => drive(r, { first: ask() }).out()).toThrow(/sin decir qué archivos/);
    expect(() => drive(r, { first: ask("../x") }).out()).toThrow(/rutas inválidas/);
  });
});

describe("policy, prompts and the launcher's closed paths", () => {
  test("scopeExpansion is off by default, validated and filled with defaults", () => {
    expect(repo({ scopeExpansion: undefined }).politica.scopeExpansion).toBeUndefined();
    expect(repo({ scopeExpansion: { maxFiles: 0 } }).politica.scopeExpansion).toMatchObject({ maxFiles: 0, maxLinesPerFile: 30, advisor: true });
    for (const bad of [true, { x: 1 }, { maxFiles: -1 }, { maxLinesPerFile: 0 }, { autoMatch: ["../x"] }, { advisor: "yes" }]) {
      expect(() => validatePolicy({ scopeExpansion: bad })).toThrow(/scopeExpansion/);
    }
  });
  test("the worker is told to ask only when the policy allows it", () => {
    const r = repo();
    const prompt = (politica: any) => buildWorkerPrompt({ task: "t", politica, validacion: {}, revision: null }, r.checkout);
    expect(prompt(r.politica)).toContain('`estado: "ampliar"`');
    expect(prompt({ ...r.politica, scopeExpansion: undefined })).not.toContain("ampliar");
    expect(checksFixFinding({ command: "c", log: "" }, { ampliar: true })).toContain('`estado: "ampliar"`');
    expect(checksFixFinding({ command: "c", log: "" })).not.toContain("ampliar");
  });
  test("closed paths reach the plan as hard, the Tech Lead's prompt and the plan's lint", () => {
    const r = repo();
    const p = applyPolicy(r.dir, { allowedPaths: ["src/a.ts"], stayClearPaths: ["docs/"], riskSuggested: 1 }, { task: "t", stayClearPaths: ["infra/"] });
    expect(p.stayClearPaths).toEqual(["docs/", "infra/"]);
    expect(p.hardStayClearPaths).toEqual(["infra/"]);
    expect(hardStayClearOf(["/etc", "a/"]).errores).toHaveLength(1);
    expect(buildTechLeadPrompt("t", [], { hardStayClearPaths: ["infra/"] })).toContain('["infra/"]');
    const v = { veredicto: "implementar", allowedPaths: ["infra/a.ts"], stayClearPaths: [], bloqueantes: [], confirmables: [], notas: [], fuentesConsultadas: [], ficha: null };
    expect(verifyHandoff(r.dir, v, { hardStayClearPaths: ["infra/"] }).errores.join()).toContain("cerró esa ruta");
  });
  test("files another open PR is changing need a person too", () => {
    const { politica } = applyConflictDecisions(
      { allowedPaths: ["a.ts"], stayClearPaths: [] },
      { decisiones: [{ id: "pr-conflict", optionId: "parallel" }] },
      { conflicts: [{ otherPaths: ["b.test.ts", "a.ts"] }] },
    );
    expect(politica.hardStayClearPaths).toEqual(["b.test.ts"]);
  });
  test("the UI shows a request as a question, not as a failure", () => {
    const topology = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../workflows/factory/topology.json"), "utf8"));
    const child = { runId: "c", workflow: "implementation", status: "waiting", startedAt: "2026-01-01T00:00:00Z" };
    const run = { runId: "r", status: "waiting", children: [child], openWaits: [{ name: "ampliar-alcance-2" }], childSteps: [{ name: "implement", status: "completed", result: ask(LIST) }] };
    const steps = buildRunTrace(run, topology).stages.find((s: any) => s.id === "implementation").steps;
    expect(steps.find((s: any) => s.id === "implement")).toMatchObject({ status: "completed", summary: "pide 1 archivo más" });
    expect(steps.find((s: any) => s.id === "ampliar-alcance-2").status).toBe("waiting");
    expect(stepLabel("ampliar-alcance-2")).toBe("Ampliar alcance");
  });
});
