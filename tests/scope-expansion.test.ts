import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerTo } from "./ask-double.ts";
import { decode, StrictSchema } from "./schema-double.ts";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { readOpened } from "../workflows/factory/shared/glob.ts";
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
    expect(next.scopeExpansions).toEqual([{ path: LIST, motivo: "m", por: "juez", razon: "z", lineas: 0 }]);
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
    // A reason that cannot be published is left out instead of stopping the PR.
    const local = buildPrBody({ ...base, ampliaciones: [{ ...scopeExpansions[0], motivo: "see /home/someone/repo/x.ts" }], secciones: [{ titulo: "Why", texto: "x" }] });
    expect(local).toContain("(approved by automatic rule)");
    expect(local).not.toContain("/home/");
    // The repo's headings, and no others.
    expect(local.match(/^#+ .*$/gm)).toEqual(["## Why"]);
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
function drive(r: any, { first, turns = [], advice = null, answer = null, extra = {}, saved = new Map() }: any) {
  const log: string[] = [];
  const measured: string[] = [];
  const op = (v: any) => ({ *[Symbol.iterator]() { return v; } }) as any;
  const Effect = {
    fn: (g: any) => (...a: any[]) => g(...a),
    sync: (f: any) => ({ run: f, *[Symbol.iterator]() { return f(); } }),
    try: ({ try: t }: any) => ({ run: t }),
    // The questions are asked together; any other `gen` is the freeze before them: note it, without running the archiver.
    gen: (body: any) => ({ body, *[Symbol.iterator]() { log.push("(freeze)"); } }),
    all: (list: any[]) => ({ *[Symbol.iterator](): any { const out = []; for (const x of list) out.push(yield* x.body()); return out; } }),
  };
  const calls: { name: string; spec: any }[] = [];
  const asked: { name: string; spec: any }[] = [];
  // A turn may return `{ __outcome }` to hand back a whole agent result (a failure, a result without thread).
  const turn = (spec: any) => {
    const v = turns.shift()();
    return v?.__outcome ?? { outcome: "done", thread: spec.thread, value: v };
  };
  const agent = { try: (name: string, spec: any) => (log.push(name), calls.push({ name, spec }), op(/asesorar/.test(name) ? (typeof advice === "function" ? advice(spec) : advice) : turn(spec))) };
  const T3 = {
    agent,
    // Kept and read back through its schema, as T3 does; one already in `saved` is not run again.
    step: (name: string, o: any, eff: any) => {
      // Taken after every turn: kept apart, or every list of steps would have it.
      if (!saved.has(name)) (/^fuera-del-plan/.test(name) ? measured : log).push(name), saved.set(name, JSON.parse(JSON.stringify(eff.run())));
      return op(decode(o.returns, saved.get(name), name));
    },
    stop: (why: string) => ({ *[Symbol.iterator]() { throw new Error(`STOP ${why}`); } }),
    ask: (name: string, spec: any) => (log.push(name), asked.push({ name, spec }), op(answerTo(name, spec, answer))),
  };
  const Option = { isNone: (x: any) => x === null };
  const node = makeScopeExpansionNode({ T3, Effect, Option, Schema: StrictSchema, schemas: makeSchemas(StrictSchema), defaultModels: {} });
  const it = node({ project: r.dir, task: "t", politica: r.politica, ...extra }, { id: "run1" }, r.checkout, { outcome: "done", thread: { threadId: "th" }, value: first }, { rootRunId: "root1", iteration: 1, timeout: "25 minutes" });
  return { log, measured, calls, asked, out: () => it.next().value };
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
  test("when the advisor does not answer about the plan, the ones the policy names do", () => {
    const r = repo();
    const model = (m: string) => ({ instanceId: "p", model: m });
    const policy = JSON.parse(fs.readFileSync(path.join(r.dir, ".t3/factory.policy.json"), "utf8"));
    r.write(".t3/factory.policy.json", JSON.stringify({ ...policy, models: { advisor: model("neon"), advisorFallbacks: [model("astra")] } }));
    // The repo is its own worktree here: its policy is not part of the change.
    execFileSync("git", ["update-index", "--assume-unchanged", ".t3/factory.policy.json"], { cwd: r.dir });
    const run = (alive: string, saved = new Map()) => {
      const d = drive(r, { saved, first: ask("src/other.ts"), turns: [() => DONE], advice: (spec: any) => (spec.model.model === alive ? { outcome: "done", value: { decisiones: [{ path: "src/other.ts", veredicto: "consecuencia_directa", explicacion: "e" }] } } : { outcome: "failed", reason: "quota" }) });
      return { d, out: () => d.out(), names: () => d.calls.filter((c) => c.name.includes("asesorar")).map((c) => [c.name, c.spec.model.model]) };
    };
    const ok = run("astra");
    expect(ok.out().politica.scopeExpansions.map((e: any) => e.por)).toEqual(["asesor"]);
    expect(ok.names()).toEqual([["asesorar-ampliacion", "neon"], ["reserva-asesorar-ampliacion", "astra"]]);
    // Nobody: a person decides, as always.
    const none = run("nobody");
    expect(none.out).toThrow(/nadie respondió/);
    expect(none.names()).toHaveLength(2);
    // A restart asks whom the run kept, whatever the policy says now; one from before they existed, only its advisor.
    const saved = new Map();
    run("astra", saved).out();
    const kept = saved.get("juzgar-ampliacion");
    r.write(".t3/factory.policy.json", JSON.stringify({ ...policy, models: { advisor: model("glm"), advisorFallbacks: [model("opus")] } }));
    const again = run("astra", new Map([["juzgar-ampliacion", kept]]));
    again.out();
    expect(again.names().map(([, m]) => m)).toEqual(["neon", "astra"]);
    const { reservas, ...older } = kept;
    expect(reservas).toHaveLength(1);
    const old = run("astra", new Map([["juzgar-ampliacion", older]]));
    expect(old.out).toThrow(/nadie respondió/);
    expect(old.names().map(([, m]) => m)).toEqual(["neon"]);
  });
  test("an automatic approval that outgrew its limits goes up after the edit", () => {
    const r = repo();
    const advice = { outcome: "done", value: { decisiones: [{ path: LIST, veredicto: "cambio_de_diseno", explicacion: "no" }] } };
    const run = (answer: any) => drive(r, { first: ask(LIST), turns: [() => (r.write(LIST, "x\n".repeat(40)), DONE)], advice, answer });
    const yes = run({ value: { accion: "ampliar" } });
    expect(yes.out().politica.scopeExpansions.map((e: any) => e.por)).toEqual(["humano"]);
    expect(yes.log.slice(3)).toEqual(["juzgar-ampliacion-2", "asesorar-ampliacion-2", "preguntar-ampliacion-2", "(freeze)", "ampliar-alcance-2.decision", "ampliar-alcance-2", "aplicar-ampliacion-2"]);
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
    expect(stepLabel("ampliar-alcance-2")).toBe("Decidir si se amplía");
  });
});

const commitAll = (r: any, msg = "next") => {
  execFileSync("git", ["add", "-A"], { cwd: r.dir });
  execFileSync("git", ["commit", "-qm", msg], { cwd: r.dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: r.dir }).toString().trim();
};
const eventsOf = (r: any) =>
  fs.readFileSync(path.join(r.home, "factory-runs/root1/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const NONE = () => ({ added: [], removed: [], borrado: false });

describe("measuring and judging, rule by rule", () => {
  test("only hunks are measured: a removed or added line that looks like a header still counts", () => {
    const r = repo();
    r.write("n.sql", "-- old\n");
    const base = commitAll(r);
    r.write("n.sql", "++ new\n");
    expect(measurePath(r.dir, base, "n.sql")).toMatchObject({ added: ["++ new"], removed: ["-- old"] });
  });
  test("a binary file that changed cannot be measured: it counts as a doubt", () => {
    const r = repo();
    fs.writeFileSync(path.join(r.dir, "b.bin"), Buffer.from([0, 1, 2, 3]));
    const base = commitAll(r);
    fs.writeFileSync(path.join(r.dir, "b.bin"), Buffer.from([0, 9, 9, 9]));
    expect(measurePath(r.dir, base, "b.bin").borrado).toBe(true);
  });
  test("approvals already edited use up the file limit of the round", () => {
    const r = repo({ scopeExpansion: { maxFiles: 1 } });
    const politica = { ...r.politica, scopeExpansions: [{ path: "a.test.ts", motivo: "m", por: "juez", razon: "z" }] };
    const small = () => ({ added: ["a"], removed: [], borrado: false, diff: "+a" });
    const { items } = judgeRound({ peticiones: [{ path: "b.test.ts", motivo: "m", diff: "+x" }], politica, riskRules: RULES, measure: small });
    expect(items.map((i: any) => i.via)).toEqual(["asesor"]);
  });
  test("the worker's reason and diff are cut before they travel", () => {
    const r = repo();
    const { items } = judgeRound({ peticiones: [{ path: "a.test.ts", motivo: "m".repeat(700), diff: "+x".repeat(5000) }], politica: r.politica, riskRules: RULES, measure: NONE });
    expect(items[0].motivo).toHaveLength(600);
    expect(items[0].diff).toHaveLength(6000);
  });
  test("the advisor's word applies only to the advisor's items, by path, one answer each", () => {
    const A = { path: "src/other.ts", via: "asesor", razon: "r" };
    const B = { path: "src/b.ts", via: "asesor", razon: "r" };
    const H = { path: "x.ts", via: "humano", razon: "h" };
    const J = { path: "y.test.ts", via: "juez", razon: "j" };
    const said = (path: string, veredicto = "consecuencia_directa") => ({ path, veredicto, explicacion: "e" });
    const [a, b, h, j] = mergeAdvice([A, B, H, J], { outcome: "done", value: { decisiones: [said(A.path), said(B.path, "cambio_de_diseno")] } });
    expect(a).toMatchObject({ via: "asesor", aprobada: true });
    expect(b.via).toBe("humano");
    expect([h, j]).toEqual([H, J]);
    // Two answers for one path are no answer.
    expect(mergeAdvice([A], { outcome: "done", value: { decisiones: [said(A.path), said(A.path, "dudoso")] } })[0].via).toBe("humano");
  });
  test("the advisor's reasons are cut like the worker's", () => {
    const it = { path: "src/other.ts", via: "asesor", razon: "r" };
    const [a] = mergeAdvice([it], { outcome: "done", value: { decisiones: [{ path: it.path, veredicto: "consecuencia_directa", explicacion: "e".repeat(900) }] } });
    expect(a.razon).toHaveLength(600);
  });
});

describe("the widened plan, rule by rule", () => {
  // `infra/**` asks for the full check and brings its own checks; the full check already runs `lint`.
  function wide() {
    const r = repo({
      fullCheck: "pnpm run check",
      riskRules: [
        { match: ["infra/**"], risk: 2, reason: "Infra", requiresFullCheck: true, checks: ["pnpm run infra"], structuredChecks: [{ label: "infra-lint", bin: "echo", args: ["ok"] }] },
        RULES[1],
      ],
    });
    r.write("package.json", JSON.stringify({ scripts: { check: "pnpm run lint && pnpm run core", lint: "x", core: "y" } }));
    return r;
  }
  const item = (p: string, via = "humano") => ({ path: p, motivo: "m", via, razon: "z" });

  test("risk floor and reasons, the full check and structured checks of the new path are kept", () => {
    const r = wide();
    const next = expandPolitica(r.dir, r.politica, [item("infra/a.ts")]);
    expect(next).toMatchObject({ riskFloor: 2, riskLevel: 2, requiresFullCheck: true, riskReasons: ["Infra"] });
    expect(next.structuredChecks.map((c: any) => c.label)).toEqual(["infra-lint"]);
    expect(next.requiredChecks.sort()).toEqual(["pnpm run check", "pnpm run infra"]);
  });
  test("what the full check already runs is not run twice, and the full check itself stays", () => {
    const r = wide();
    const first = expandPolitica(r.dir, r.politica, [item("infra/a.ts")]);
    expect(first.requiredChecks).not.toContain("pnpm run lint");
    // A second widening starts from a plan whose old checks include the full check.
    expect(expandPolitica(r.dir, first, [item(LIST, "juez")]).requiredChecks).toContain("pnpm run check");
  });
  test("the Tech Lead's suggested risk is still honoured", () => {
    const r = repo();
    expect(expandPolitica(r.dir, { ...r.politica, riskSuggested: 2, riskLevel: 1 }, [item(LIST, "juez")]).riskLevel).toBe(2);
  });
  test("a person's note is kept on what the person approved, not on the automatic approvals beside it", () => {
    const r = repo();
    const next = expandPolitica(r.dir, r.politica, [item(LIST, "juez"), item("infra/a.ts")], { nota: "ok" });
    expect(next.scopeExpansions.map((e: any) => e.nota)).toEqual([undefined, "ok"]);
  });
});

describe("the round trip, rule by rule", () => {
  test("a blocked worker ends the loop even with automatic approvals waiting to be measured", () => {
    const r = repo();
    const politica = { ...r.politica, scopeExpansions: [{ path: LIST, motivo: "m", por: "juez", razon: "z" }] };
    const d = drive({ ...r, politica }, { first: { ...DONE, estado: "bloqueado", bloqueos: ["x"] } });
    expect(d.out().res.value.estado).toBe("bloqueado");
    expect(d.log).toEqual([]);
  });
  test("the limit of two requests counts requests, not the measuring pass after the last turn", () => {
    const r = repo();
    const d = drive(r, { first: ask("a.test.ts"), turns: [() => ask("b.test.ts"), () => DONE] });
    const out = d.out();
    expect(out.res.value.estado).toBe("implementado");
    expect(out.politica.scopeExpansions.map((e: any) => e.path)).toEqual(["a.test.ts", "b.test.ts"]);
    expect(d.log.at(-1)).toBe("juzgar-ampliacion-3");
  });
  test("a person's answer is recorded: events, note in the plan and in the worker's brief", () => {
    const r = repo();
    const d = drive(r, { first: ask("infra/a.ts"), turns: [() => DONE], answer: { value: { accion: "ampliar", nota: "  solo eso  " } } });
    const out = d.out();
    const ev = eventsOf(r);
    expect(ev.find((e: any) => e.event === "implementation.scope_asked")).toMatchObject({ iteration: 1, paths: ["infra/a.ts"] });
    expect(ev.find((e: any) => e.event === "implementation.scope_expanded")).toMatchObject({ archivos: [{ path: "infra/a.ts", por: "humano" }] });
    expect(out.politica.scopeExpansions[0].nota).toBe("solo eso");
    expect(d.calls.find((c) => c.name === "implement-ampliado")!.spec.brief).toContain("solo eso");
  });
  test("a failed follow-up ends the loop with its failure", () => {
    const r = repo();
    const d = drive(r, { first: ask(LIST), turns: [() => ({ __outcome: { outcome: "failed", reason: "timeout" } })] });
    expect(d.out().res).toMatchObject({ outcome: "failed", reason: "timeout" });
  });
  test("what each turn ran and changed adds up in the report", () => {
    const r = repo();
    const says = (v: any, t: string) => ({ ...v, pruebasEjecutadas: [t], desvios: [{ plan: "p", hecho: t, motivo: "m" }] });
    const d = drive(r, { first: says(ask("a.test.ts"), "one"), turns: [() => says(ask("b.test.ts"), "two"), () => says(DONE, "three")] });
    const v = d.out().res.value;
    expect(v).toMatchObject({ estado: "implementado", pruebasEjecutadas: ["one", "two", "three"] });
    expect(v.desvios.map((x: any) => x.hecho)).toEqual(["one", "two", "three"]);
  });
  test("a reason is never cut through a secret", () => {
    const r = repo();
    const req = ask("a.test.ts");
    const motivo = `${"x".repeat(580)} ghp_${"a1".repeat(18)}`;
    const d = drive(r, { first: { ...req, ampliaciones: req.ampliaciones.map((a: any) => ({ ...a, motivo })) }, turns: [() => DONE] });
    expect(JSON.stringify(d.out().politica.scopeExpansions)).not.toContain("ghp_");
  });
  test("every follow-up goes on in the worker's thread, even if T3 does not repeat it", () => {
    const r = repo();
    const d = drive(r, {
      first: ask("a.test.ts"),
      turns: [() => ({ __outcome: { outcome: "done", thread: { threadId: "t2" }, value: ask("b.test.ts") } }), () => ({ __outcome: { outcome: "done", value: DONE } })],
    });
    const out = d.out();
    const thread = (n: string) => d.calls.find((c) => c.name === n)!.spec.thread;
    expect(thread("implement-ampliado")).toEqual({ threadId: "th" });
    expect(thread("implement-ampliado-2")).toEqual({ threadId: "t2" });
    // The last turn came back without a thread: the worker's first one stands.
    expect(out.res.thread).toEqual({ threadId: "th" });
    const lone = drive(r, { first: ask(LIST), turns: [() => ({ __outcome: { outcome: "done", value: DONE } })] });
    expect(lone.out().res.thread).toEqual({ threadId: "th" });
  });
});

describe("limits, reports and closed paths, rule by rule", () => {
  test("scopeExpansion limits have a ceiling", () => {
    expect(() => validatePolicy({ scopeExpansion: { maxLinesPerFile: 501 } })).toThrow(/maxLinesPerFile/);
    expect(() => validatePolicy({ scopeExpansion: { maxFiles: 21 } })).toThrow(/maxFiles/);
    expect(() => validatePolicy({ scopeExpansion: { maxLinesPerFile: 500, maxFiles: 20 } })).not.toThrow();
  });
  test("the launcher's closed paths are listed once", () => {
    expect(hardStayClearOf(["infra/", "infra/", "docs/"]).paths).toEqual(["infra/", "docs/"]);
  });
  test("a decision to run in parallel adds to the closed paths already there", () => {
    const { politica } = applyConflictDecisions(
      { allowedPaths: ["a.ts"], stayClearPaths: ["infra/"], hardStayClearPaths: ["infra/"] },
      { decisiones: [{ id: "pr-conflict", optionId: "parallel" }] },
      { conflicts: [{ otherPaths: ["b.test.ts"] }] },
    );
    expect(politica.hardStayClearPaths).toEqual(["infra/", "b.test.ts"]);
  });
  test("final.json: a run that never reached a plan has no count, and a person's note is kept", () => {
    expect(buildFinalReport({ rootRunId: "r", estado: "stopped" }).senales.ampliaciones).toBeNull();
    const scopeExpansions = [{ path: LIST, motivo: "m", por: "humano", razon: "z", nota: "solo eso" }];
    expect(buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: { politica: { scopeExpansions } } }).ampliaciones[0].nota).toBe("solo eso");
  });
  test("the PR carries a short reason only where the body may carry decisions", () => {
    const base = { summary: "s", changedPaths: [LIST], checks: null, negativeTestStatus: "", riskLevel: 1, rootRunId: "r", iteration: 1 };
    const body = buildPrBody({ ...base, ampliaciones: [{ path: LIST, motivo: "m".repeat(400), por: "asesor" }], secciones: [{ titulo: "Why", texto: "x" }] });
    expect(body).toContain(`(approved by advisor): ${"m".repeat(300)}\n`);
    expect(body).not.toContain("m".repeat(301));
  });
});

describe("what the worker edits outside the plan without asking", () => {
  const pending = (r: any) => JSON.parse(fs.readFileSync(path.join(r.home, "factory-runs/root1/artifacts/ampliacion-pendiente.json"), "utf8"));
  const says = (veredicto: string) => (spec: any) => ({ outcome: "done", value: { decisiones: [...spec.brief.matchAll(/^- `([^`]+)`$/gm)].map(([, p]) => ({ path: p, veredicto, explicacion: "e" })) } });
  const yes = { value: { accion: "ampliar" } };
  test("is judged as if it had asked, instead of stopping the run later", () => {
    const r = repo();
    editList(r);
    r.write("src/new.ts", "export const n = 1;\n");
    const d = drive(r, { first: DONE, advice: says("consecuencia_directa") });
    const out = d.out();
    expect(d.log).toEqual(["juzgar-ampliacion", "asesorar-ampliacion", "aplicar-ampliacion"]);
    expect(out.politica.scopeExpansions.map((e: any) => [e.path, e.por])).toEqual([[LIST, "juez"], ["src/new.ts", "asesor"]]);
    expect(verifyDiff(r.checkout, out.politica).violations.filter((v: string) => /fuera|prohibido/.test(v))).toEqual([]);
    // The advisor looks at the real edit, not at what somebody says of it.
    expect(d.calls[0].spec.brief).toContain("El archivo ya está editado");
    expect(d.calls[0].spec.brief).toContain("(no lo pidió: lo editó directamente)");
    // That stays inside: the PR only says who approved it.
    const body = buildPrBody({ summary: "s", changedPaths: [LIST], checks: null, negativeTestStatus: "", riskLevel: 1, rootRunId: "r", iteration: 1, ampliaciones: out.politica.scopeExpansions, secciones: [{ titulo: "Why", texto: "x" }] });
    expect(body).toMatch(/- `src\/new\.ts` \(approved by [^)]*\)$/m);
    expect(body).not.toContain("pedirlo");
  });
  test("asked for some and edited others too: the person sees them all, and only once", () => {
    const r = repo();
    r.politica.hardStayClearPaths = ["packages/"];
    r.politica.stayClearPaths = ["packages/"];
    r.write("packages/db/one.ts", "1\n");
    r.write("packages/db/two.ts", "2\n");
    r.write("docs/x.md", "x\n");
    const d = drive(r, { first: ask("docs/x.md"), turns: [() => DONE], advice: says("dudoso"), answer: yes });
    const out = d.out();
    expect(pending(r).archivos.map((a: any) => [a.path, a.razon.startsWith("ya editado sin pedirlo")])).toEqual([["docs/x.md", false], ["packages/db/one.ts", true], ["packages/db/two.ts", true]]);
    expect(pending(r).archivos[1].diff).toContain("1");
    expect(d.calls.at(-1)!.spec.brief).toContain("También queda aprobado lo que ya editaste en `packages/db/one.ts`, `packages/db/two.ts`");
    expect(d.log.filter((n) => n.startsWith("ampliar-alcance"))).toEqual(["ampliar-alcance.decision", "ampliar-alcance"]);
    expect(verifyDiff(r.checkout, out.politica).violations.filter((v: string) => /fuera|prohibido/.test(v))).toEqual([]);
    expect(drive(r, { first: DONE, advice: says("dudoso"), answer: { value: { accion: "parar", nota: "no" } } }).out).toThrow(/packages\/db\/one\.ts.* no se aprobó: no/);
  });
  test("an edit made in the turn it was given is looked at too, and too many are not a question", () => {
    const r = repo();
    const d = drive(r, { first: ask(LIST), turns: [() => (r.write("src/late.ts", "x\n"), DONE)], advice: says("consecuencia_directa") });
    expect(d.out().politica.scopeExpansions.map((e: any) => e.path)).toEqual([LIST, "src/late.ts"]);
    expect(d.measured).toEqual(["fuera-del-plan", "fuera-del-plan-2"]);
    const many = repo();
    for (let i = 0; i < 31; i++) many.write(`src/gen/${i}.ts`, "x\n");
    expect(drive(many, { first: DONE }).out).toThrow(/cambió 31 archivos fuera del plan sin pedirlos/);
  });
  test("nothing outside asks nothing, and a restart does not measure again", () => {
    const r = repo();
    r.write("src/a.ts", "export const a = 2;\n");
    const clean = drive(r, { first: DONE });
    expect(clean.out().politica).toBe(r.politica);
    expect(clean.log).toEqual([]);
    const saved = new Map([["fuera-del-plan", []]]);
    r.write("src/new.ts", "x\n");
    const again = drive(r, { first: DONE, saved });
    expect(again.out().politica).toBe(r.politica);
    expect(again.measured).toEqual([]);
  });
});

describe("what a person opened when answering", () => {
  const open = (r: any, ...patrones: string[]) => ({ ...r, politica: { ...r.politica, stayClearPaths: ["packages/"], hardStayClearPaths: ["packages/"], zonasAbiertas: patrones.map((patron) => ({ patron, por: "H2" })) } });
  const db = (r: any) => (r.write("packages/db/one.ts", "1\n"), r.write("packages/db/two.sql", "2\n"));
  test("comes in without asking again, also where it was closed, and the diff check takes it", () => {
    const r = repo();
    db(r);
    const d = drive(open(r, "packages/db"), { first: DONE });
    const out = d.out();
    expect(d.log).toEqual(["juzgar-ampliacion", "aplicar-ampliacion"]);
    expect(out.politica.scopeExpansions).toMatchObject([{ path: "packages/db/one.ts", por: "humano", razon: "la persona abrió packages/db al responder a H2" }, { path: "packages/db/two.sql" }]);
    expect(verifyDiff(r.checkout, out.politica).violations.filter((v: string) => /fuera|prohibido/.test(v))).toEqual([]);
    // Many files of an opened folder are what was asked for.
    for (let i = 0; i < 40; i++) r.write(`packages/db/gen/${i}.ts`, "x\n");
    expect(drive(open(r, "packages/db/"), { first: DONE }).out().politica.scopeExpansions).toHaveLength(42);
  });
  test("is only that: next to it, and what decides dependencies or agents, is still asked", () => {
    const r = repo();
    db(r);
    r.write("packages/db/package.json", "{}\n");
    r.write("packages/dbx/one.ts", "1\n");
    const d = drive(open(r, "packages/db/"), { first: DONE, answer: null });
    expect(d.out).toThrow(/ampliar el alcance a packages\/db\/package\.json, packages\/dbx\/one\.ts nadie respondió/);
  });
  test("works in a repo that does not let the worker ask, and lets in nothing else", () => {
    const r = repo();
    db(r);
    r.write("src/new.ts", "x\n");
    const { scopeExpansion, ...closed } = open(r, "packages/db/").politica;
    const out = drive({ ...r, politica: closed }, { first: DONE }).out();
    expect(out.politica.scopeExpansions.map((e: any) => e.path)).toEqual(["packages/db/one.ts", "packages/db/two.sql"]);
    expect(verifyDiff(r.checkout, out.politica).violations.join()).toContain("src/new.ts");
  });
  test("is told to the worker, and has to name something", () => {
    const r = repo();
    expect(buildWorkerPrompt({ task: "x", politica: open(r, "packages/db/").politica, validacion: {}, revision: null }, r.checkout)).toContain('abrió para este arreglo ["packages/db/"]');
    expect(buildWorkerPrompt({ task: "x", politica: r.politica, validacion: {}, revision: null }, r.checkout)).not.toContain("abrió para este arreglo");
    expect(readOpened(["packages/db/", " src/a.ts ", "docs/*.md", "src/a.ts"])).toEqual({ abre: ["packages/db/", "src/a.ts", "docs/*.md"], noAbre: [] });
    expect(readOpened(["**", "*", "/etc", "../x", ".git/hooks", "**/x.ts", ""])).toEqual({ abre: [], noAbre: ["**", "*", "/etc", "../x", ".git/hooks", "**/x.ts"] });
    // Text next to the wildcard does not make it a name: each of these opens every folder.
    expect(readOpened(["**.ts", "**.*", "*a/**", "?rc/x.ts", "app/[id]/"])).toEqual({ abre: ["app/[id]/"], noAbre: ["**.ts", "**.*", "*a/**", "?rc/x.ts"] });
    expect(readOpened(undefined)).toEqual({ abre: [], noAbre: [] });
  });
});

describe("what a person opened, next to the rest of the plan", () => {
  const open = (politica: any, ...patrones: string[]) => ({ ...politica, zonasAbiertas: patrones.map((patron) => ({ patron, por: "H2" })) });
  const outside = (r: any, politica: any) => verifyDiff(r.checkout, politica).violations.filter((v: string) => /fuera|prohibido|Symlink/.test(v));
  test("a file approved before is not asked about again because its folder is now open", () => {
    for (const por of ["juez", "asesor"]) {
      const r = repo();
      editList(r);
      const politica = open(expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: por, razon: "z", lineas: 2 }]), "packages/core/");
      const same = drive({ ...r, politica }, { first: DONE });
      expect(same.out().politica.scopeExpansions.map((e: any) => e.por)).toEqual([por]);
      // It outgrew what was approved: the zone lets it in, and says so.
      r.write(LIST, "x\n".repeat(80));
      // Nobody has to read it: the report does not carry it.
      expect(judgeRound({ politica, riskRules: RULES, measure: (p: string) => measurePath(r.dir, r.checkout.baseSha, p) }).items).toMatchObject([{ path: LIST, abierta: true, diff: "", lineas: 83 }]);
      const more = drive({ ...r, politica }, { first: DONE });
      expect(more.out().politica.scopeExpansions).toMatchObject([{ path: LIST, por: "humano", razon: "la persona abrió packages/core/ al responder a H2" }]);
      expect(more.log).toEqual(["juzgar-ampliacion", "aplicar-ampliacion"]);
    }
  });
  test("a zone that asks for a negative test gives the worker a turn to write it, once", () => {
    const r = repo();
    r.write("infra/a.ts", "1\n");
    const politica = open(r.politica, "infra/");
    const proof = { ...DONE, pruebaNegativa: { path: "infra/a.test.ts", nombre: "rejects it" } };
    const d = drive({ ...r, politica }, { first: DONE, turns: [() => (r.write("infra/a.test.ts", "test('rejects it', () => expect(1).toBe(1));\n"), proof)] });
    const out = d.out();
    expect(d.log).toEqual(["juzgar-ampliacion", "aplicar-ampliacion", "implement-ampliado", "juzgar-ampliacion-2", "aplicar-ampliacion-2"]);
    expect(d.calls[0].spec.brief).toContain("Lo que ya editaste en `infra/a.ts` entra en el plan.");
    expect(d.calls[0].spec.brief).toContain("aún no has declarado. `requiresNegativeTest = true`: añade una prueba");
    expect(d.calls[0].spec.brief).toContain("pídelo con `ampliaciones`");
    expect(verifyDiff(r.checkout, out.politica, out.res.value).violations).toEqual([]);
    // Told once: if it still does not declare it, the diff check says so.
    const lazy = drive({ ...r, politica }, { first: DONE, turns: [() => DONE] });
    const left = lazy.out();
    expect(lazy.calls).toHaveLength(1);
    expect(verifyDiff(r.checkout, left.politica, left.res.value).violations.join()).toContain("requiresNegativeTest");
    // One that was told from the start is not told again.
    const told = drive({ ...r, politica: { ...politica, requiresNegativeTest: true } }, { first: DONE });
    told.out();
    expect(told.calls).toEqual([]);
    // Already declared: nothing to say.
    expect(drive({ ...r, politica }, { first: proof }).out().politica.requiresNegativeTest).toBe(true);
    // Where the worker may not ask, it is told where that test can go.
    fs.rmSync(path.join(r.dir, "infra/a.test.ts"));
    const { scopeExpansion, ...closed } = politica;
    const quiet = drive({ ...r, politica: closed }, { first: DONE, turns: [() => DONE] });
    quiet.out();
    expect(quiet.calls[0].spec.brief).toContain('pon esa prueba en uno dentro de ["infra/"]');
    expect(quiet.calls[0].spec.brief).not.toContain("ampliaciones");
  });
  test("a person's yes without a note gives that turn too, while there are turns left", () => {
    const r = repo();
    r.write("infra/a.ts", "1\n");
    const yes = { value: { accion: "ampliar" } };
    const d = drive(r, { first: DONE, answer: yes, turns: [() => DONE] });
    d.out();
    expect(d.calls.map((c) => c.name)).toEqual(["implement-ampliado"]);
    expect(d.calls[0].spec.brief).not.toContain("la nota de abajo");
    const noted = drive(r, { first: DONE, answer: { value: { accion: "ampliar", nota: "NOTE" } }, turns: [() => DONE] });
    noted.out();
    expect(noted.calls[0].spec.brief).toContain("lo aprueba con la nota de abajo: aplícala");
    const late = repo();
    const e = drive(late, { first: ask("a.test.ts"), turns: [() => ask("b.test.ts"), () => (late.write("infra/a.ts", "1\n"), DONE)], answer: yes });
    e.out();
    expect(e.log.at(-1)).toBe("aplicar-ampliacion-3");
    // On its last turn it is not told to ask: that would end the run.
    const last = (...abre: string[]) => {
      const x = repo();
      const politica = abre.length ? open(x.politica, ...abre) : x.politica;
      const l = drive({ ...x, politica }, { first: ask("src/other.ts"), advice: { outcome: "done", value: { decisiones: [{ path: "src/other.ts", veredicto: "consecuencia_directa", explicacion: "e" }] } }, turns: [() => (x.write("infra/a.ts", "1\n"), DONE), () => DONE], answer: yes });
      l.out();
      expect(l.calls.at(-1)!.name).toBe("implement-ampliado-2");
      return l.calls.at(-1)!.spec.brief;
    };
    expect(last("infra/")).toContain('pon esa prueba en uno dentro de ["infra/"]');
    expect(last()).toContain("di en `resumen` qué prueba falta");
    expect(last() + last("infra/")).not.toContain("pídelo con");
  });
  test("a protected file in an opened zone is asked for even where the worker may not ask", () => {
    const r = repo();
    r.write("packages/db/package.json", "{}\n");
    const { scopeExpansion, ...closed } = open(r.politica, "packages/db/") as any;
    expect(drive({ ...r, politica: closed }, { first: DONE }).out).toThrow(/packages\/db\/package\.json nadie respondió/);
  });
  test("a name with brackets is a file, and never the folder next to it", () => {
    const r = repo();
    r.write("app/[id]/page.tsx", "1\n");
    r.write("app/i/page.tsx", "1\n");
    r.checkout.baseSha = commitAll(r);
    r.write("app/[id]/page.tsx", "2\n");
    r.write("app/i/page.tsx", "NEXT DOOR\n");
    expect(measurePath(r.dir, r.checkout.baseSha, "app/[id]/page.tsx").added).toEqual(["2"]);
    const out = drive({ ...r, politica: open(r.politica, "app/") }, { first: DONE }).out();
    expect(out.politica.scopeExpansions.map((e: any) => e.path)).toEqual(["app/[id]/page.tsx", "app/i/page.tsx"]);
    expect(outside(r, out.politica)).toEqual([]);
    // And it can be asked for by its name.
    const measure = NONE;
    expect(judgeRound({ peticiones: [{ path: "app/[id]/x.test.ts", motivo: "m", diff: "+x" }], politica: r.politica, riskRules: RULES, measure })).toMatchObject({ invalidas: [], items: [{ via: "juez" }] });
  });
  test("a broken link does not get to the PR through an opened zone", () => {
    const r = repo();
    fs.mkdirSync(path.join(r.dir, "packages/db"), { recursive: true });
    fs.symlinkSync("/does/not/exist", path.join(r.dir, "packages/db/link"));
    const out = drive({ ...r, politica: open(r.politica, "packages/db/") }, { first: DONE }).out();
    expect(outside(r, out.politica)).toEqual(['Symlink roto o ilegible: "packages/db/link".']);
    // A deleted file is nothing there, not a broken link.
    fs.rmSync(path.join(r.dir, "packages/db/link"));
    fs.rmSync(path.join(r.dir, "src/a.ts"));
    expect(outside(r, r.politica)).toEqual([]);
  });
  test("a change of permissions is shown and is not a small text edit", () => {
    const r = repo();
    fs.chmodSync(path.join(r.dir, LIST), 0o755);
    const { items } = judgeRound({ fuera: [LIST], politica: r.politica, riskRules: RULES, measure: (p: string) => measurePath(r.dir, r.checkout.baseSha, p) });
    expect(items[0]).toMatchObject({ via: "asesor", razon: expect.stringContaining("permisos"), huella: expect.any(String) });
    expect(items[0].diff).toContain("new mode 100755");
    // Nor along with one, nor in a new file. The text of a file can say anything.
    const via = (p: string) => judgeRound({ fuera: [p], politica: r.politica, riskRules: RULES, measure: (x: string) => measurePath(r.dir, r.checkout.baseSha, x) }).items[0].via;
    editList(r);
    expect(via(LIST)).toBe("asesor");
    r.write("run.test.ts", "x\n");
    expect(via("run.test.ts")).toBe("juez");
    fs.chmodSync(path.join(r.dir, "run.test.ts"), 0o755);
    expect(via("run.test.ts")).toBe("asesor");
    fs.chmodSync(path.join(r.dir, LIST), 0o644);
    r.write(LIST, `${fs.readFileSync(path.join(r.dir, LIST), "utf8")}new mode 1\n`);
    expect(via(LIST)).toBe("juez");
  });
  test("what was opened is not held against the worker, nor told as if somebody had to decide", () => {
    const r = repo();
    r.write("packages/db/one.ts", "1\n");
    const d = drive({ ...r, politica: open(r.politica, "packages/db/") }, { first: ask("a.test.ts"), turns: [() => DONE] });
    d.out();
    expect(d.calls[0].spec.brief).toContain("- `a.test.ts`");
    expect(d.calls[0].spec.brief).not.toContain("packages/db/one.ts` ");
    expect(d.calls[0].spec.brief).not.toContain("pídelo antes");
    const topology = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../workflows/factory/topology.json"), "utf8"));
    const child = { runId: "c", workflow: "implementation", status: "completed", startedAt: "2026-01-01T00:00:00Z" };
    const items = [{ path: "a", via: "humano", abierta: true }, { path: "b", via: "humano" }, { path: "c", via: "juez" }];
    const run = { runId: "r", status: "completed", children: [child], childSteps: [{ name: "juzgar-ampliacion", status: "completed", result: { items, invalidas: [] } }] };
    const steps = buildRunTrace(run, topology).stages.find((s: any) => s.id === "implementation").steps;
    expect(steps.find((s: any) => s.id === "juzgar-ampliacion").summary).toBe("1 en lo que abriste, 1 sin preguntar, 1 a una persona");
  });
});

describe("what was approved is what ends up in the worktree", () => {
  const yes = (p: string) => ({ outcome: "done", value: { decisiones: [{ path: p, veredicto: "consecuencia_directa", explicacion: "ok" }] } });
  const no = (p: string) => ({ outcome: "done", value: { decisiones: [{ path: p, veredicto: "cambio_de_diseno", explicacion: "no" }] } });

  test("an edit approved by the advisor is looked at again when it is not what it saw", () => {
    const r = repo();
    // As proposed: nobody is asked again.
    let d = drive(r, { first: ask("src/other.ts"), turns: [() => (r.write("src/other.ts", "export const o = 2;\n"), DONE)], advice: yes("src/other.ts") });
    expect(d.out().politica.scopeExpansions.map((e: any) => e.por)).toEqual(["asesor"]);
    expect(d.log.filter((n) => n.startsWith("asesorar"))).toHaveLength(1);
    // 200 lines instead: the advisor sees the real diff, and a second yes is remembered.
    const r2 = repo();
    d = drive(r2, { first: ask("src/other.ts"), turns: [() => (r2.write("src/other.ts", "x\n".repeat(200)), DONE)], advice: yes("src/other.ts") });
    const out = d.out();
    expect(d.log.filter((n) => n.startsWith("asesorar"))).toEqual(["asesorar-ampliacion", "asesorar-ampliacion-2"]);
    expect(out.politica.scopeExpansions[0].lineas).toBe(201);
    const measure = (p: string) => measurePath(r2.dir, r2.checkout.baseSha, p);
    expect(judgeRound({ politica: out.politica, riskRules: RULES, measure }).items).toEqual([]);
    r2.write("src/other.ts", "y\n".repeat(400));
    expect(judgeRound({ politica: out.politica, riskRules: RULES, measure }).items).toHaveLength(1);
  });
  test("a test the advisor approved cannot be emptied after", () => {
    const r = repo();
    const politica = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "asesor", razon: "z", lineas: 2 }]);
    const items = () => judgeRound({ politica, riskRules: RULES, measure: (p: string) => measurePath(r.dir, r.checkout.baseSha, p) }).items;
    r.write(LIST, 'test("ids", () => {\n});\n');
    expect(items()[0]).toMatchObject({ via: "asesor", medida: true });
    expect(items()[0].diff).toContain("-  expect(ids)");
    fs.rmSync(path.join(r.dir, LIST));
    expect(items()).toHaveLength(1);
    // Code has no assertions to count: deleting it is caught as such.
    const code = expandPolitica(r.dir, r.politica, [{ path: "src/other.ts", motivo: "m", via: "asesor", razon: "z", lineas: 2 }]);
    fs.rmSync(path.join(r.dir, "src/other.ts"));
    const measure = (p: string) => measurePath(r.dir, r.checkout.baseSha, p);
    const [gone] = judgeRound({ politica: code, riskRules: RULES, measure }).items;
    expect(gone).toMatchObject({ path: "src/other.ts", via: "asesor" });
    // Once it said yes to that very diff, it is not asked again.
    expect(judgeRound({ politica: expandPolitica(r.dir, code, [gone]), riskRules: RULES, measure }).items).toEqual([]);
    // A person approves the path, as if it had been in the plan.
    const human = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "humano", razon: "z" }]);
    expect(judgeRound({ politica: human, riskRules: RULES, measure: (p: string) => measurePath(r.dir, r.checkout.baseSha, p) }).items).toEqual([]);
  });
  test("saying 'not my doing' on a fix pass does not skip the measuring; a plain blocked does", () => {
    const r = repo();
    const politica = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "juez", razon: "z", lineas: 2 }]);
    r.write(LIST, 'test("ids", () => {\n});\n');
    const blocked = { estado: "bloqueado", resumen: "", bloqueos: ["x"], checkAjeno: true };
    const d = drive({ ...r, politica }, { first: blocked, advice: no(LIST), extra: { attempt: 2 } });
    expect(() => d.out()).toThrow(/nadie respondió/);
    const first = drive({ ...r, politica }, { first: blocked });
    first.out();
    expect(first.log).toEqual([]);
  });
  test("a person's note on work already edited gets a turn, or is not offered", () => {
    const r = repo();
    const pending = () => JSON.parse(fs.readFileSync(path.join(r.home, "factory-runs/root1/artifacts/ampliacion-pendiente.json"), "utf8"));
    const big = () => (r.write(LIST, "x\n".repeat(40)), DONE);
    const d = drive(r, { first: ask(LIST), turns: [big, () => DONE], advice: no(LIST), answer: { value: { accion: "ampliar", nota: "quita el bucle" } } });
    d.out();
    expect(pending()).toMatchObject({ admiteNota: true });
    expect(pending().archivos[0].diff).toContain("+x");
    expect(d.calls.at(-1)).toMatchObject({ name: "implement-ampliado-2" });
    expect(d.calls.at(-1)!.spec.brief).toContain("quita el bucle");
    // No turns left: the note is not offered and nobody is called.
    r.write(LIST, 'test("ids", () => {\n  expect(ids).toEqual(["a"]);\n});\n');
    const e = drive(r, { first: ask(LIST), turns: [() => ask("b.test.ts"), big], advice: no(LIST), answer: { value: { accion: "ampliar", nota: "n" } } });
    e.out();
    expect(pending()).toMatchObject({ admiteNota: false, wait: "ampliar-alcance-3" });
    expect(e.log.at(-1)).toBe("aplicar-ampliacion-3");
  });
  test("commented out, Go, options, focused tests and early returns count as weaker", () => {
    const w = (d: string) => weakensTests(diffLines(d));
    for (const d of [
      "-  expect(x).toBe(1);\n+  // expect(x).toBe(1);",
      '-test("a", () => {\n+// test("a", () => {',
      "-    assert x == 1\n+    # assert x == 1",
      "-func TestAuth(t *testing.T) {",
      '-\tt.Errorf("bad")',
      '+\tt.Skip("later")',
      '+test("a", { skip: true }, () => {',
      '+fit("a", () => {',
      "+  return;",
    ]) expect([d, w(d)]).not.toEqual([d, null]);
    expect(w("+  // a note\n+  expect(y).toBe(2);")).toBeNull();
  });
  test("binaries and links are never read as small text edits", () => {
    const r = repo();
    const measure = (p: string) => measurePath(r.dir, r.checkout.baseSha, p);
    fs.writeFileSync(path.join(r.dir, "a.test.bin"), Buffer.from([1, 0, 2]));
    fs.symlinkSync("/does/not/exist", path.join(r.dir, "b.test.ts"));
    expect(measure("a.test.bin").borrado).toBe(true);
    expect(measure("b.test.ts").borrado).toBe(true);
  });
  test("another casing does not slip past closed paths, risk or protected files", () => {
    const p = repo().politica;
    const via = (file: string, politica = p) => judgePath({ path: file, diff: LIST_DIFF }, { politica, riskRules: RULES }).via;
    expect(via("INFRA/x.test.ts")).toBe("humano");
    expect(via("Docs/x.test.ts", { ...p, hardStayClearPaths: ["docs/"] })).toBe("humano");
    for (const f of ["AGENTS.MD", "Package.json", "dockerfile", ".claude/settings.json", "apps/x/Makefile", "docker-compose.dev.yml", ".husky/pre-commit"]) expect(isProtectedPath(f)).toBe(true);
    // An app's own config is code, not tooling.
    expect(isProtectedPath("src/auth/oauth.config.ts")).toBe(false);
  });
  test("a rule that asks for the full check needs one, before any run", () => {
    expect(() => validatePolicy({ riskRules: [{ match: ["a/**"], requiresFullCheck: true }] })).toThrow(/fullCheck/);
  });
  test("the worker is told which closed paths were opened for it", () => {
    const r = repo();
    const politica = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "juez", razon: "z" }]);
    expect(buildWorkerPrompt({ task: "t", politica, validacion: {}, revision: null }, r.checkout)).toContain(`ya se te ampliaron: ["${LIST}"]`);
  });
});
