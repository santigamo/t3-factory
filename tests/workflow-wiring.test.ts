// Runs the real workflows against doubles of T3 and Effect (generators that finish at once), so a
// value that is dropped between two stages fails here instead of in a live run.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { scopedArtifactPath, writeArtifact } from "../workflows/factory/shared/telemetry.ts";
import { defineImplementationWorkflow } from "../workflows/factory/stages/implementation/workflow.ts";
import { expandPolitica } from "../workflows/factory/stages/implementation/scope-expansion.ts";
import { applyPolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { definePreflightWorkflow } from "../workflows/factory/stages/preflight/workflow.ts";
import { defineValidationWorkflow } from "../workflows/factory/stages/validation/workflow.ts";

// --- doubles -------------------------------------------------------------------------------------

const rec = (kind: string) => Object.assign((...args: unknown[]) => ({ kind, args }), { kind });
const Schema: any = new Proxy({}, { get: (_t, k) => rec(String(k)) });
const op = (v: any) => ({ *[Symbol.iterator]() { return v; } }) as any;
// What a step returns is what T3 journals: plain JSON.
const journal = (v: any) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const Effect: any = {
  fn: (g: any) => (...a: any[]) => g(...a),
  gen: (g: any) => ({ *[Symbol.iterator]() { return yield* g(); } }),
  sync: (f: any) => ({ run: f, *[Symbol.iterator]() { return f(); } }),
  try: ({ try: t }: any) => ({ run: t }),
  tryPromise: ({ try: t }: any) => ({ runAsync: t }),
  // Archiving is not under test: the freeze "succeeds" without reading anything.
  promise: () => op({ frozen: { ok: true, summary: {} } }),
};
const Option: any = { isNone: (x: any) => x === null, isOption: () => false };

// Runs a workflow's generator to its return value, awaiting what it yields (only async steps yield).
async function run(it: any) {
  let r = it.next();
  while (!r.done) r = it.next(await r.value);
  return r.value;
}

function makeT3(handlers: { agent?: (name: string, spec: any) => any; sleep?: () => any } = {}) {
  const defined: Record<string, any> = {};
  const log: string[] = [];
  const T3: any = {
    workflow: (name: string, _o: any, fn: any) => ((defined[name] = fn), { name, fn }),
    title: () => op(null),
    tags: () => op(null),
    step: (name: string, _o: any, eff: any) => (log.push(name), eff.runAsync ? ({ *[Symbol.iterator]() { return journal(yield eff.runAsync()); } }) : op(journal(eff.run()))),
    stop: (why: string) => ({ *[Symbol.iterator]() { throw new Error(`STOP ${why}`); } }),
    wait: () => op(null),
    sleep: () => ({ *[Symbol.iterator]() { throw new Error("HALT"); } }),
    agent: Object.assign((name: string, spec: any) => handlers.agent!(name, spec), { try: (name: string, spec: any) => op(handlers.agent!(name, spec)) }),
  };
  return { T3, defined, log };
}

// --- temp repo and T3_HOME -----------------------------------------------------------------------

const OLD_HOME = process.env.T3_HOME;
const OLD_PATH = process.env.PATH;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  if (OLD_HOME === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = OLD_HOME;
  process.env.PATH = OLD_PATH;
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

const LIST = "packages/core/list.test.ts";
const LIST_DIFF = '-  expect(ids).toEqual(["a"]);\n+  expect(ids).toEqual(["a", "b"]);';
const editList = (dir: string) => fs.writeFileSync(path.join(dir, LIST), 'test("ids", () => {\n  expect(ids).toEqual(["a", "b"]);\n});\n');
const ask = (...paths: string[]) => ({ estado: "ampliar", resumen: "", pruebasEjecutadas: [], pruebaNegativa: null, bloqueos: [], ampliaciones: paths.map((p) => ({ path: p, motivo: "m", diff: LIST_DIFF })) });
const DONE = { estado: "implementado", resumen: "ok", pruebasEjecutadas: [], pruebaNegativa: null, bloqueos: [] };
const ADVISOR = { instanceId: "inst", model: "advisor-model" };

function project(policy: any = {}, branch = "main") {
  process.env.T3_HOME = tmp("t3f-home-");
  const dir = tmp("t3f-wire-");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  g("init", "-q", "-b", branch);
  g("config", "user.email", "a@b.c");
  g("config", "user.name", "n");
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("src/a.ts", "export const a = 1;\n");
  write("src/other.ts", "export const o = 1;\n");
  write(LIST, 'test("ids", () => {\n  expect(ids).toEqual(["a"]);\n});\n');
  write(".t3/factory.policy.json", JSON.stringify({ defaultChecks: ["true"], forge: "none", scopeExpansion: {}, ...policy }));
  g("add", "-A");
  g("commit", "-qm", "base");
  const politica = applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: ["packages/"], riskSuggested: 1 }, { task: "abc-1: x" });
  return { dir, g, write, politica, baseSha: g("rev-parse", "HEAD") };
}

// --- the schemas keep the new fields --------------------------------------------------------------

// Effect's Struct drops a field nobody declared: every field the widening needs must be declared where it crosses.
describe("schemas declare the scope-widening fields", () => {
  const s = makeSchemas(Schema);
  const arg = (x: any) => x.args[0];
  const fields = (x: any) => arg(x);
  const optional = (x: any) => expect(x).toMatchObject({ kind: "optional" });

  test("the request and the plan", () => {
    optional(fields(s.FactoryPayloadSchema).stayClearPaths);
    const p = fields(s.PoliticaSchema);
    optional(p.hardStayClearPaths);
    optional(p.scopeExpansion);
    expect(Object.keys(fields(arg(p.scopeExpansion)))).toEqual(expect.arrayContaining(["advisor", "autoMatch", "maxFiles", "maxLinesPerFile"]));
    optional(p.scopeExpansions);
    const entry = fields(arg(arg(p.scopeExpansions)));
    expect(Object.keys(entry)).toEqual(expect.arrayContaining(["motivo", "nota", "path", "por", "razon"]));
    optional(entry.nota);
  });
  test("the worker's request, the advisor's model and the plan coming back", () => {
    const w = fields(s.WorkerResultSchema);
    expect(w.estado.args[0]).toContain("ampliar");
    optional(w.ampliaciones);
    expect(Object.keys(fields(arg(arg(w.ampliaciones))))).toEqual(expect.arrayContaining(["diff", "motivo", "path"]));
    optional(fields(s.ImplementationPayloadSchema).advisorModel);
    optional(fields(s.ImplementationResultSchema).politica);
  });
  test("the judgement, the advice and the person's answer", () => {
    const j = fields(s.ExpansionJudgementSchema);
    expect(Object.keys(fields(arg(j.items)))).toEqual(expect.arrayContaining(["diff", "motivo", "medida", "path", "razon", "via"]));
    expect(Object.keys(j)).toEqual(expect.arrayContaining(["asesor", "invalidas", "items"]));
    expect(Object.keys(fields(arg(fields(s.ExpansionAdviceSchema).decisiones)))).toEqual(expect.arrayContaining(["explicacion", "path", "veredicto"]));
    const review = fields(s.ExpansionReviewSchema);
    expect(review.accion.args[0]).toEqual(["ampliar", "parar"]);
    optional(review.nota);
  });
});

// --- Taller ----------------------------------------------------------------------------------------

describe("the Taller carries a widened plan out", () => {
  // The worker asks for `ask`, then edits in the same thread; returns what the stage returns.
  async function taller({ policy = {}, first, edit = () => {}, advisorModel = undefined as any, advice = null as any }: any) {
    const r = project(policy);
    const calls: { name: string; spec: any }[] = [];
    let wt = "";
    const { T3, defined } = makeT3({
      agent: (name, spec) => {
        calls.push({ name, spec });
        if (name === "implement") {
          wt = spec.workspace.worktreePath;
          return { outcome: "done", thread: { threadId: "th" }, value: first };
        }
        if (name.startsWith("asesorar")) return advice;
        edit(wt);
        return { outcome: "done", thread: spec.thread, value: DONE };
      },
    });
    defineImplementationWorkflow({ T3, Effect, Option, Schema, schemas: {}, defaultModels: { advisor: { instanceId: "d", model: "default-advisor" } } });
    const payload = { project: r.dir, task: "abc-1: x", rootRunId: "root1", iteration: 1, politica: r.politica, validacion: {}, revision: null, ...(advisorModel ? { advisorModel } : {}) };
    return { r, calls, result: () => run(defined.implementation(payload, { id: "run1" })), payload };
  }

  test("an automatic approval reaches the result as the plan in force", async () => {
    const t = await taller({ first: ask(LIST), edit: editList });
    const out = await t.result();
    expect(out.worker.estado).toBe("implementado");
    expect(out.politica.allowedPaths).toEqual(["src/a.ts", LIST]);
    expect(out.politica.scopeExpansions.map((e: any) => [e.path, e.por])).toEqual([[LIST, "juez"]]);
    expect(out.checkout.path).toContain("worktrees");
  });
  test("a plan that was not widened is not repeated in the result", async () => {
    const out = await (await taller({ first: DONE })).result();
    expect("politica" in out).toBe(false);
  });
  test("a request when the repo's policy does not allow it stops the run", async () => {
    const t = await taller({ policy: { scopeExpansion: undefined }, first: ask(LIST) });
    await expect(t.result()).rejects.toThrow(/STOP Worker bloqueado: pidió ampliar el alcance y la política del repo no lo permite: packages\/core\/list\.test\.ts/);
  });
  test("the advisor named in the request is the one asked about a doubtful file", async () => {
    const advice = { outcome: "done", value: { decisiones: [{ path: "src/other.ts", veredicto: "consecuencia_directa", explicacion: "e" }] } };
    const t = await taller({ first: ask("src/other.ts"), advisorModel: ADVISOR, advice });
    const out = await t.result();
    expect(t.calls.find((c) => c.name === "asesorar-ampliacion")!.spec.model).toEqual(ADVISOR);
    expect(out.politica.scopeExpansions.map((e: any) => e.por)).toEqual(["asesor"]);
  });
});

// --- Encargo ----------------------------------------------------------------------------------------

describe("the Encargo takes the launcher's closed paths", () => {
  async function encargo(stayClearPaths: any, change = (policy: any) => policy) {
    const r = project();
    const file = path.join(r.dir, ".t3/factory.policy.json");
    fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
    const briefs: string[] = [];
    const { T3, defined, log } = makeT3({ agent: (_n, spec) => (briefs.push(spec.brief), (() => { throw new Error("HALT"); })()) });
    definePreflightWorkflow({ T3, Effect, Option, Schema, schemas: makeSchemas(Schema), defaultModels: {} });
    const payload = { project: r.dir, task: "abc-1: x", ...(stayClearPaths ? { stayClearPaths } : {}) };
    return { briefs, log, result: () => run(defined["pre-check"](payload, { id: "run1" })) };
  }

  test("an invalid closed path stops the run before anything is read", async () => {
    const e = await encargo(["../x"]);
    await expect(e.result()).rejects.toThrow(/STOP stayClearPaths inválidas en la petición: "\.\.\/x"/);
    expect(e.log).toEqual([]);
    expect(e.briefs).toEqual([]);
  });
  test("valid ones are told to the Tech Lead, once each", async () => {
    const e = await encargo(["infra/", "infra/"]);
    await expect(e.result()).rejects.toThrow("HALT");
    expect(e.briefs[0]).toContain('RUTAS CERRADAS POR QUIEN LANZA EL RUN (nunca en `allowedPaths`; si la tarea no se puede hacer sin ellas, escálalo en `bloqueantes`): ["infra/"]');
  });
  test("a lens the policy names and is not there stops the run before the Tech Lead", async () => {
    const e = await encargo(undefined, (policy) => {
      const seats = [{ id: "a", model: ADVISOR, lenses: ["/does/not/exist.md"] }];
      return { ...policy, review: { levels: { "1": { seats }, "2": { seats } }, verifier: ADVISOR } };
    });
    await expect(e.result()).rejects.toThrow(/no se pueden leer estas lentes: \/does\/not\/exist\.md/);
    expect(e.briefs).toEqual([]);
  });
  test("without any, the prompt does not mention them", async () => {
    const e = await encargo(undefined);
    await expect(e.result()).rejects.toThrow("HALT");
    expect(e.briefs[0]).not.toContain("RUTAS CERRADAS");
  });
});

// --- Pruebas -----------------------------------------------------------------------------------------

describe("Pruebas puts what was added to the plan in the PR", () => {
  test("the PR body, as gh receives it, lists the widened paths", async () => {
    const r = project({ forge: "github" });
    // A bare origin to push to, and a gh that only reads the body it is given.
    const origin = tmp("t3f-origin-");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    r.g("remote", "add", "origin", origin);
    const bin = tmp("t3f-bin-");
    const bodyFile = path.join(bin, "body.txt");
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in\n"pr list") echo "[]";;\n"pr create") cat > "${bodyFile}"; echo "https://github.com/o/r/pull/5";;\n*) echo "unexpected $*" >&2; exit 1;;\nesac\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${OLD_PATH}`;

    const checkout = { path: r.dir, branch: "main", baseBranch: "main", baseSha: r.baseSha, reused: false, depsInstalled: false };
    const widened = expandPolitica(r.dir, r.politica, [{ path: LIST, motivo: "m", via: "juez", razon: "z" }]);
    r.write("src/a.ts", "export const a = 2;\n");
    editList(r.dir);
    const { T3, defined } = makeT3();
    defineValidationWorkflow({ T3, Effect, Option, Schema, schemas: makeSchemas(Schema), defaultModels: {} });
    const payload = {
      project: r.dir,
      task: "abc-1: x",
      rootRunId: "root1",
      iteration: 1,
      politica: { ...widened, forge: "github", requiredChecks: [], allowNoChecks: true },
      implementation: { checkout, worker: DONE, workerThread: { threadId: "th" } },
      pr: { titulo: "Update the list", resumen: "Adjust the list of ids." },
    };
    // The workflow halts when it starts waiting for CI: the PR already exists by then.
    await expect(run(defined.validation(payload, { id: "run1" }))).rejects.toThrow("HALT");
    expect(fs.readFileSync(bodyFile, "utf8")).toContain(`**Added to the plan during the work**\n\n- \`${LIST}\` (approved by automatic rule)`);
  });
});

// --- factory.ts ---------------------------------------------------------------------------------------

describe("factory.ts passes the plan in force from stage to stage", () => {
  const g: any = globalThis;
  const saved = { T3: g.T3, Effect: g.Effect, Schema: g.Schema, Option: g.Option };
  const registered: Record<string, any> = {};
  let script: { results: Record<string, any>; calls: { name: string; payload: any }[]; subjects: string[] };

  beforeAll(async () => {
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    // One stable T3: the module keeps it for good, each test only swaps `script`.
    const { T3 } = makeT3();
    g.T3 = {
      ...T3,
      workflow: (name: string, _o: any, fn: any) => ((registered[name] = fn), { name, fn }),
      invoke: (name: string, _wf: any, payload: any) => {
        script.calls.push({ name, payload });
        const r = script.results[name];
        return op(typeof r === "function" ? r(payload) : r);
      },
      subject: (url: string) => (script.subjects.push(url), op(null)),
    };
    await import("../workflows/factory.ts");
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  });

  const P0: any = { allowedPaths: ["src/a.ts"], stayClearPaths: ["packages/"], riskLevel: 1, riskSuggested: 1, riskFloor: 1, requiresNegativeTest: false, requiresFullCheck: false, requiredChecks: ["true"], approvalRules: [], worker: { instanceId: "w", model: "m" }, branch: "feat/x", taskId: "abc-1" };
  const entry = (p: string) => ({ path: p, motivo: "m", por: "juez", razon: "z" });
  const widen = (base: any, p: string) => ({ ...base, allowedPaths: [...base.allowedPaths, p], scopeExpansions: [...(base.scopeExpansions || []), entry(p)] });
  const P1 = widen(P0, LIST);
  const P2 = widen(P1, "src/other.ts");
  const checkout = { path: "/wt", branch: "feat/x", baseBranch: "main", baseSha: "b".repeat(40), reused: false, depsInstalled: false };
  const impl = (politica?: any) => ({ outcome: "completed", value: { checkout, workerThread: { threadId: "th" }, worker: DONE, ...(politica ? { politica } : {}) } });
  const pre = { outcome: "completed", value: { accionFinal: "implementar", politica: P0, validacion: {}, revision: null, planCorregido: false } };
  const green = { outcome: "completed", value: { status: "ci_passed", diff: { ok: true, changedPaths: ["src/a.ts"] }, checks: { ok: true, results: [] }, fingerprintAfter: "fp", publish: { prNumber: 5, prUrl: "https://github.com/o/r/pull/5", commitSha: "c".repeat(40) }, ci: { verdict: "passing", rounds: 1, commitSha: "c".repeat(40) } } };
  const checksFailed = { outcome: "completed", value: { status: "checks_failed", diff: { ok: true, changedPaths: ["src/a.ts"] }, checks: { ok: false, results: [] }, fingerprintAfter: "fp", arreglar: { command: "bun test", log: "boom" } } };
  const payloadOf = (name: string) => script.calls.find((c) => c.name === name)!.payload;
  const finalOf = (home: string) => JSON.parse(fs.readFileSync(path.join(home, "factory-runs", "run-root", "artifacts", "final.json"), "utf8"));

  async function go(results: any, extra: any = {}) {
    const home = tmp("t3f-home-");
    process.env.T3_HOME = home;
    script = { results, calls: [], subjects: [] };
    const out = run(registered.factory({ project: "/p", task: "abc-1: x", ...extra }, { id: "run-root" }));
    return { home, out };
  }

  test("the widened plan reaches Pruebas, the fix pass, the second Pruebas and final.json", async () => {
    const seen: string[] = [];
    const { home, out } = await go(
      {
        "pre-check": pre,
        implementation: impl(P1),
        validation: () => (seen.push("validation"), checksFailed),
        "implementation-fix": impl(P2),
        "validation-fix": green,
      },
      { advisorModel: ADVISOR },
    );
    await out;
    expect(payloadOf("implementation").politica).toEqual(P0);
    expect(payloadOf("validation").politica).toEqual(P1);
    expect(payloadOf("implementation-fix").politica).toEqual(P1);
    expect(payloadOf("validation-fix").politica).toEqual(P2);
    expect(finalOf(home).ampliaciones.map((e: any) => e.path)).toEqual([LIST, "src/other.ts"]);
    expect(finalOf(home).senales.ampliaciones).toBe(2);
  });
  test("a stage that did not widen leaves the plan as it was", async () => {
    const { out } = await go({ "pre-check": pre, implementation: impl(), validation: green });
    await out;
    expect(payloadOf("validation").politica).toEqual(P0);
  });
  test("the advisor of the request goes to the Taller, also on the fix pass", async () => {
    const { out } = await go({ "pre-check": pre, implementation: impl(), validation: checksFailed, "implementation-fix": impl(), "validation-fix": green }, { advisorModel: ADVISOR });
    await out;
    expect(payloadOf("implementation").advisorModel).toEqual(ADVISOR);
    expect(payloadOf("implementation-fix").advisorModel).toEqual(ADVISOR);
  });
  test("without an advisor in the request, the Taller gets none", async () => {
    const { out } = await go({ "pre-check": pre, implementation: impl(), validation: green });
    await out;
    expect("advisorModel" in payloadOf("implementation")).toBe(false);
  });
  test("a run that stops after widening still counts what was widened in final.json", async () => {
    const { home, out } = await go({
      "pre-check": pre,
      // The Taller writes the plan it ended with before it returns, as the real node does.
      implementation: (p: any) => (writeArtifact(p.rootRunId, scopedArtifactPath("policy-ampliada.json", { iteration: 1 }), P1), impl(P1)),
      validation: { outcome: "stopped", reason: "CI en rojo" },
    });
    await expect(out).rejects.toThrow(/STOP Pruebas stopped: CI en rojo/);
    expect(payloadOf("validation").politica).toEqual(P1);
    const f = finalOf(home);
    expect(f).toMatchObject({ estado: "stopped", stopStage: "validation" });
    expect(f.ampliaciones.map((e: any) => e.path)).toEqual([LIST]);
    expect(f.senales.ampliaciones).toBe(1);
  });
  test("the review runs on what was published, with the plan in force, and only if the policy asks", async () => {
    const open = { veredicto: "con_hallazgos", nivel: 1, motivos: [], commitSha: "c".repeat(40), asientos: [], confirmados: [{ id: "H1" }], sinComprobar: [], menores: [], descartados: [], duplicados: [], arbolIntacto: true };
    const asked = { ...pre, value: { ...pre.value, politica: { ...P0, inspeccion: true } } };
    const P = widen({ ...P0, inspeccion: true }, LIST);
    const a = await go({ "pre-check": asked, implementation: impl(P), validation: green, review: { outcome: "completed", value: open } });
    await a.out;
    expect(payloadOf("review")).toMatchObject({ politica: P, checkout, publish: green.value.publish, changedPaths: ["src/a.ts"] });
    expect(finalOf(a.home)).toMatchObject({ estado: "ci_passed", listoParaMerge: false, inspeccion: { veredicto: "con_hallazgos" } });
    // A review that breaks stops the run without losing the PR.
    const b = await go({ "pre-check": asked, implementation: impl(P), validation: green, review: { outcome: "stopped", reason: "x" } });
    await expect(b.out).rejects.toThrow(/Inspección/);
    expect(finalOf(b.home)).toMatchObject({ estado: "stopped", stopStage: "review", pr: { number: 5 }, listoParaMerge: false });
    const c = await go({ "pre-check": pre, implementation: impl(), validation: green });
    await c.out;
    expect(script.calls.map((x) => x.name)).not.toContain("review");
    expect(finalOf(c.home).inspeccion).toBeNull();
  });
});
