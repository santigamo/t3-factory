// Runs the real workflows against doubles of T3 and Effect (generators that finish at once), so a
// value that is dropped between two stages fails here instead of in a live run.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StrictSchema, undeclared } from "./schema-double.ts";
import { runFinals } from "../workflows/factory/shared/outcomes.ts";
import { wasPublished } from "../workflows/factory/shared/final.ts";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { scopedArtifactPath, writeArtifact } from "../workflows/factory/shared/telemetry.ts";
import { defineImplementationWorkflow } from "../workflows/factory/stages/implementation/workflow.ts";
import { expandPolitica } from "../workflows/factory/stages/implementation/scope-expansion.ts";
import { applyPolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { definePreflightWorkflow } from "../workflows/factory/stages/preflight/workflow.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { bodyHash } from "../workflows/factory/stages/validation/publish.ts";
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

// `journaled`: results by step name. A step found there is not run again, as on a replay.
// `sleep`: what happens while it waits; without it, the workflow halts there.
function makeT3(handlers: { agent?: (name: string, spec: any) => any; journaled?: Map<string, any>; sleep?: (name: string) => void } = {}) {
  const saved = handlers.journaled;
  const keep = (name: string, v: any) => (saved?.set(name, v), v);
  const defined: Record<string, any> = {};
  const log: string[] = [];
  const T3: any = {
    workflow: (name: string, _o: any, fn: any) => ((defined[name] = fn), { name, fn }),
    title: () => op(null),
    tags: () => op(null),
    step: (name: string, _o: any, eff: any) =>
      saved?.has(name) ? op(saved.get(name)) : (log.push(name), eff.runAsync ? ({ *[Symbol.iterator]() { return keep(name, journal(yield eff.runAsync())); } }) : op(keep(name, journal(eff.run())))),
    stop: (why: string) => ({ *[Symbol.iterator]() { throw new Error(`STOP ${why}`); } }),
    wait: () => op(null),
    sleep: (name: string) => ({ *[Symbol.iterator]() { if (!handlers.sleep) throw new Error("HALT"); handlers.sleep(name); } }),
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
    optional(j.reservas);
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

// A repo with an origin and a `gh` whose PR lives in a file: { state, headRefOid, body }.
describe("a fix round lands on the PR that is already open", () => {
  function published(prState: (s: any) => any = (s) => s, sleep?: (name: string, state: string, head: () => string) => void) {
    const r = project({ forge: "github" });
    const origin = tmp("t3f-origin-");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    r.g("remote", "add", "origin", origin);
    r.g("checkout", "-q", "-b", "feat/x");
    r.write("src/a.ts", "export const a = 2;\n");
    r.g("add", "-A");
    r.g("commit", "-qm", "first");
    r.g("push", "-q", "origin", "feat/x");
    const first = r.g("rev-parse", "HEAD");
    const bin = tmp("t3f-bin-");
    const state = path.join(bin, "pr.json");
    const calls = path.join(bin, "calls.txt");
    fs.writeFileSync(state, JSON.stringify(prState({ state: "OPEN", headRefOid: first, headRefName: "feat/x", baseRefName: "main", body: "OLD BODY" })));
    fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const fs = require("fs"); const cp = require("child_process");
const a = process.argv.slice(2); const f = ${JSON.stringify(state)};
fs.appendFileSync(${JSON.stringify(calls)}, a.slice(0, 2).join(" ") + "\\n");
const pr = JSON.parse(fs.readFileSync(f, "utf8"));
const head = () => cp.execFileSync("git", ["ls-remote", "origin", "refs/heads/feat/x"]).toString().split("\\t")[0];
if (a[0] === "repo" && pr.ci) console.log(JSON.stringify({ nameWithOwner: "o/r" }));
else if (a[0] === "api" && pr.ci) console.log(a[1].includes("/rules/") ? "[]" : "{}");
else if (a[0] === "run" && a[1] === "view") console.log(JSON.stringify(pr.run));
else if (a[0] === "run" && a[1] === "rerun") {}
else if (a[1] === "view") console.log(JSON.stringify(pr));
else if (a[1] === "list" && pr.down) { console.error("HTTP 502"); process.exit(1); }
else if (a[1] === "list") console.log(JSON.stringify(pr.state === "OPEN" && !pr.gone ? [...(pr.other ? [{ number: 9, url: "https://github.com/o/r/pull/9", headRefOid: head(), isDraft: true }] : []), { number: 5, url: "https://github.com/o/r/pull/5", headRefOid: head(), isDraft: true }] : []));
else if (a[1] === "edit") fs.writeFileSync(f, JSON.stringify({ ...pr, body: fs.readFileSync(0, "utf8") }));
else { console.error("unexpected " + a.join(" ")); process.exit(1); }
`, { mode: 0o755 });
    process.env.PATH = `${bin}:${OLD_PATH}`;
    const politica = { ...r.politica, forge: "github", requiredChecks: [], allowNoChecks: true, allowedPaths: ["src/a.ts", "src/other.ts"] };
    const payload = {
      project: r.dir, task: "abc-1: x", rootRunId: "root1", iteration: 2, politica,
      implementation: { checkout: { path: r.dir, branch: "feat/x", baseBranch: "main", baseSha: r.baseSha, reused: true, depsInstalled: false }, worker: DONE, workerThread: { threadId: "th" } },
      pr: { titulo: "Update the list", resumen: "Adjust the list of ids." },
      diffBase: r.baseSha, expectedHead: first, prPrevio: { number: 5, url: "https://github.com/o/r/pull/5", bodySha: bodyHash("OLD BODY") },
    };
    const journaled = new Map<string, any>();
    const { T3, defined } = makeT3({ journaled, ...(sleep ? { sleep: (name: string) => sleep(name, state, () => r.g("rev-parse", "HEAD")) } : {}) });
    defineValidationWorkflow({ T3, Effect, Option, Schema, schemas: makeSchemas(Schema), defaultModels: {} });
    return {
      ...r, first, payload, journaled, state, origin,
      go: (p: any = payload) => run(defined.validation(p, { id: "run1" })),
      pr: () => JSON.parse(fs.readFileSync(state, "utf8")),
      calls: () => fs.readFileSync(calls, "utf8").trim().split("\n"),
      remote: () => r.g("ls-remote", "origin", "refs/heads/feat/x").split("\t")[0],
      json: (n: string) => JSON.parse(fs.readFileSync(path.join(process.env.T3_HOME!, "factory-runs/root1/artifacts", n), "utf8")),
    };
  }

  test("only the fix is committed, on top, and the same PR gets it with its new description", async () => {
    const p = published();
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow("HALT");
    expect(p.g("rev-parse", "HEAD^")).toBe(p.first);
    expect(p.g("diff", "--name-only", p.first, "HEAD")).toBe("src/other.ts");
    expect(p.remote()).toBe(p.g("rev-parse", "HEAD"));
    expect(p.calls()).not.toContain("pr create");
    // The description is about the whole change, not the last commit.
    for (const f of ["src/a.ts", "src/other.ts"]) expect(p.pr().body).toContain(f);
    expect(p.json("iter-2/pr.json")).toMatchObject({ prNumber: 5, prReused: true, bodySha: bodyHash(p.pr().body) });
    // T3 died after the push and before writing the step down: it runs again and takes its own commit.
    const commit = p.g("rev-parse", "HEAD");
    fs.writeFileSync(p.state, JSON.stringify({ ...p.pr(), headRefOid: commit }));
    p.journaled.delete("draft-pr");
    await expect(p.go()).rejects.toThrow("HALT");
    expect(p.journaled.get("draft-pr")).toMatchObject({ ok: true, publish: { commitSha: commit, commitReused: true, bodySha: bodyHash(p.pr().body) } });
  });
  test("a correction that cannot be published gives way to the plan's text, and it is said", async () => {
    const p = published();
    p.write("src/other.ts", "export const o = 2;\n");
    const T = (texto: string) => ({ titulo: "t", resumen: texto === "PLAN" ? "PLAN" : "Fixed.", secciones: [{ titulo: "Why", texto }], seccionChecks: "Why" });
    await expect(p.go({ ...p.payload, pr: T("Renamed token: abcdefgh1234"), entrega: { desvios: [], pruebas: [], prPlan: T("PLAN") } })).rejects.toThrow("HALT");
    expect(p.pr().body).toContain("## Why\n\nPLAN");
    expect(p.pr().body).not.toContain("Renamed");
    // The commit says the same as the PR.
    expect(p.g("log", "-1", "--format=%b")).toContain("PLAN");
    expect(p.json("iter-2/pr.json").aviso).toMatch(/es la del plan/);
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed", pr: p.json("iter-2/pr.json") }).avisos).toEqual([p.json("iter-2/pr.json").aviso]);
  });
  const job = (id: number, conclusion: string) => [{ __typename: "CheckRun", name: "tests", workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: `https://github.com/o/r/actions/runs/7/job/${id}`, completedAt: `2026-01-01T00:0${id}:00Z` }];
  // `rollups`: what GitHub shows from each wait on; `run`: what it says of the run behind them.
  function ciOver(rollups: any[][], run: any) {
    let wait = 0;
    const p = published((s) => ({ ...s, ci: true, run }), (name, state, head) => {
      if (!name.startsWith("wait-ci")) return;
      const rollup = rollups[Math.min(wait++, rollups.length - 1)];
      fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), headRefOid: head(), statusCheckRollup: rollup }));
    });
    p.write("src/other.ts", "export const o = 2;\n");
    return p;
  }
  // The first try is red, and round 2 still shows it; `second` is how the jobs end when they run again.
  const redCi = (second: string) =>
    ciOver([job(1, "FAILURE"), job(1, "FAILURE"), job(2, second)], { status: "completed", attempt: 1, jobs: [{ url: job(1, "")[0].detailsUrl }] });
  test("a CI that is red and then green on the same commit goes on, and it is said", async () => {
    const p = redCi("SUCCESS");
    const res = await p.go();
    expect(res).toMatchObject({ status: "ci_passed", ci: { verdict: "passing", rounds: 3, repetidos: ["tests"] } });
    expect(res.avisos.join()).toContain("La CI falló y pasó al repetirla sin cambiar nada (tests)");
    // Round 2 still sees the old red one: it waits, and nothing is asked twice.
    expect(p.calls().filter((c) => c === "run rerun")).toHaveLength(1);
    const { senales } = buildFinalReport({ rootRunId: "r", estado: "ci_passed", validation: res });
    expect(senales).toMatchObject({ ciVeredicto: "passing", ciVerdeALaPrimera: false, ciRepetidos: ["tests"] });
  });
  const lint = { ...job(3, "FAILURE")[0], name: "lint", workflowName: "Lint" };
  test("a red check waits for the others, and all that is red runs again together", async () => {
    const running = { ...job(1, "")[0], status: "IN_PROGRESS", completedAt: undefined };
    const p = ciOver([[lint, running], [lint, ...job(1, "FAILURE")], [{ ...lint, conclusion: "SUCCESS" }, ...job(2, "SUCCESS")]], { status: "completed", attempt: 1, jobs: [] });
    expect((await p.go()).ci).toMatchObject({ verdict: "passing", rounds: 3, repetidos: ["lint", "tests"] });
    expect(p.calls().filter((c) => c === "run rerun")).toHaveLength(1);
  });
  test("a run that never ends stops as red, without saying that it ran again", async () => {
    const p = ciOver([job(1, "FAILURE")], { status: "in_progress", attempt: 1, jobs: [] });
    await expect(p.go()).rejects.toThrow(/STOP CI en rojo \(.*\): tests/);
    expect(p.calls()).not.toContain("run rerun");
    expect(p.json("iter-2/ci.json")).toMatchObject({ verdict: "failing", rounds: 6 });
  });
  test("a CI that is red twice stops the run", async () => {
    const p = redCi("FAILURE");
    await expect(p.go()).rejects.toThrow(/STOP CI en rojo también al repetirla .*: tests/);
    expect(p.calls().filter((c) => c === "run rerun")).toHaveLength(1);
    expect(p.json("iter-2/ci.json")).toMatchObject({ verdict: "failing", repetidos: ["tests"] });
  });
  test("a description somebody edited is left as it is", async () => {
    const p = published((s) => ({ ...s, body: "OLD BODY, reviewed by hand" }));
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow("HALT");
    expect(p.pr().body).toBe("OLD BODY, reviewed by hand");
    expect(p.json("iter-2/pr.json").bodySha).toBe(bodyHash("OLD BODY"));
  });
  test.each([
    ["merged meanwhile", (s: any) => ({ ...s, state: "MERGED" }), /ya no está abierto \(merged\)/],
    ["continued by somebody else", (s: any) => ({ ...s, headRefOid: "f".repeat(40) }), /Alguien empujó al PR #5/],
    ["pointed at another base", (s: any) => ({ ...s, baseRefName: "release" }), /ya no va de feat\/x a main/],
  ])("a PR %s gets nothing pushed", async (_n, change, why) => {
    const p = published(change as any);
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow(why as RegExp);
    expect([p.remote(), p.g("rev-parse", "HEAD")]).toEqual([p.first, p.first]);
  });
  test("a failure after the push never passes for a fix that did not get there", async () => {
    const p = published((s) => ({ ...s, down: true }));
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow(/STOP draft-pr: .*502/s);
    expect(p.remote()).not.toBe(p.first);
    expect(wasPublished("root1", 2)).toBe(true);
    expect(p.json("iter-2/pr.json")).toMatchObject({ commitSha: p.remote(), prNumber: 5, prUrl: "https://github.com/o/r/pull/5" });
  });
  test("a rejected push did not get there; one nobody can check counts as if it had", async () => {
    const hook = (p: any, body: string) => fs.writeFileSync(path.join(p.origin, "hooks/pre-receive"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const no = published();
    no.write("src/other.ts", "export const o = 2;\n");
    hook(no, "exit 1");
    await expect(no.go()).rejects.toThrow(/git push falló/);
    expect([no.remote(), wasPublished("root1", 2)]).toEqual([no.first, false]);
    const lost = published();
    lost.write("src/other.ts", "export const o = 2;\n");
    // The remote goes away during the push: neither the push nor the reading afterwards answers.
    hook(lost, `mv "${"$"}(pwd)/HEAD" "${"$"}(pwd)/HEAD.gone"; exit 1`);
    await expect(lost.go()).rejects.toThrow(/STOP draft-pr/);
    expect(wasPublished("root1", 2)).toBe(true);
  });
  test("another PR on the same branch is not mistaken for ours", async () => {
    const p = published((s) => ({ ...s, other: true }));
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow("HALT");
    expect(p.json("iter-2/pr.json").prNumber).toBe(5);
  });
  test("a PR closed at the last moment is not replaced with another", async () => {
    const p = published((s) => ({ ...s, gone: true }));
    p.write("src/other.ts", "export const o = 2;\n");
    await expect(p.go()).rejects.toThrow(/El PR #5 dejó de estar abierto: no se abre otro/);
    expect(p.calls()).not.toContain("pr create");
  });
  test("a Taller that changed nothing says so, and nothing is published", async () => {
    const p = published();
    await expect(p.go()).rejects.toThrow(/STOP draft-pr: el Taller no cambió nada en la vuelta/);
    expect(p.remote()).toBe(p.first);
  });
});

describe("factory.ts passes the plan in force from stage to stage", () => {
  const g: any = globalThis;
  const saved = { T3: g.T3, Effect: g.Effect, Schema: g.Schema, Option: g.Option };
  const registered: Record<string, any> = {};
  let T3log: () => string[] = () => [];
  let script: { results: Record<string, any>; calls: { name: string; payload: any }[]; subjects: string[]; tags: string[][] };

  beforeAll(async () => {
    g.Effect = Effect;
    g.Schema = Schema;
    g.Option = Option;
    // One stable T3: the module keeps it for good, each test only swaps `script`.
    const { T3, log } = makeT3();
    T3log = () => log;
    g.T3 = {
      ...T3,
      workflow: (name: string, _o: any, fn: any) => ((registered[name] = fn), { name, fn }),
      invoke: (name: string, _wf: any, payload: any) => {
        script.calls.push({ name, payload });
        const r = script.results[name];
        return op(typeof r === "function" ? r(payload) : r);
      },
      subject: (url: string) => (script.subjects.push(url), op(null)),
      tags: (list: string[]) => (script.tags.push(list), op(null)),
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
    script = { results, calls: [], subjects: [], tags: [] };
    const out = run(registered.factory({ project: "/p", task: "abc-1: x", ...extra }, { id: "run-root" }));
    return { home, out };
  }

  test("a list can tell the task and the repo apart, and every end leaves what was used", async () => {
    const before = T3log().length;
    await go({ "pre-check": pre, implementation: impl(), validation: green }, { project: "/x/my-repo" }).then((r) => r.out);
    expect(script.tags).toEqual([["factory", "repo:my-repo", "tarea:abc-1"]]);
    await expect((await go({ "pre-check": { outcome: "stopped", reason: "NO" } }, { task: "Fix it" })).out).rejects.toThrow(/STOP/);
    expect(script.tags).toEqual([["factory", "repo:p"]]);
    expect(T3log().slice(before).filter((n) => n === "resumen-uso")).toHaveLength(2);
  });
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
  test("the PR text follows the work: each pass corrects the last one, and the report says what changed", async () => {
    const pr = { titulo: "fix: a", resumen: "PLAN", secciones: [{ titulo: "Why", texto: "W" }, { titulo: "Decision", texto: "200 ms" }], seccionChecks: "Why" };
    const withPr = { ...pre, value: { ...pre.value, validacion: { veredicto: "implementar", bloqueantes: [], confirmables: [], notas: [], fuentesConsultadas: [], pr } } };
    const says = (worker: any) => ({ outcome: "completed", value: { ...impl().value, worker: { ...DONE, pruebasEjecutadas: [], ...worker } } });
    const first = { desvios: [{ plan: "200 ms", hecho: "wait for the event", motivo: "1 in 3 failed" }], pruebasEjecutadas: ["bun test a (5 times)"], pr: { secciones: [{ titulo: "Decision", texto: "waits for the event" }] } };
    const { home, out } = await go({
      "pre-check": withPr, implementation: says(first), validation: checksFailed,
      "implementation-fix": says({ pruebasEjecutadas: ["bun test b"], pr: { resumen: "DONE", secciones: [{ titulo: "Nope", texto: "x" }] } }), "validation-fix": green,
    });
    await out;
    expect(payloadOf("implementation").validacion.pr).toEqual(pr);
    const v1 = payloadOf("validation");
    expect(v1.pr).toEqual({ ...pr, secciones: [pr.secciones[0], { titulo: "Decision", texto: "waits for the event" }] });
    expect(v1.entrega).toEqual({ desvios: first.desvios, pruebas: ["bun test a (5 times)"], prPlan: pr });
    expect(payloadOf("implementation-fix").validacion.pr).toEqual(v1.pr);
    const v2 = payloadOf("validation-fix");
    expect(v2.pr).toEqual({ ...v1.pr, resumen: "DONE" });
    expect(v2.entrega).toEqual({ desvios: first.desvios, pruebas: ["bun test a (5 times)", "bun test b"], prPlan: pr });
    expect(undeclared((makeSchemas(StrictSchema) as any).ValidationPayloadSchema, v2)).toEqual([]);
    expect(finalOf(home).desvios).toEqual(first.desvios);
    expect(finalOf(home).pruebasEjecutadas).toEqual(["bun test a (5 times)", "bun test b"]);
    expect(finalOf(home).avisos.join()).toMatch(/Nope.*esa sección no existe/);
  });
  test("the round back starts from the text the first one left, and keeps what it changed", async () => {
    const pr = { titulo: "t", resumen: "PLAN" };
    const says = (worker: any) => ({ outcome: "completed", value: { ...impl().value, worker: { ...DONE, pruebasEjecutadas: [], ...worker } } });
    const d = (hecho: string) => ({ plan: "p", hecho, motivo: "m" });
    const withPr = { ...pre, value: { ...pre.value, politica: { ...P0, inspeccion: true }, validacion: { pr } } };
    const { home, out } = await go({ ...upTo04, "pre-check": withPr, implementation: says({ pr: { resumen: "ONE" }, desvios: [d("1")] }), "implementation-r2": says({ desvios: [d("2")] }), "validation-r2": green2, "review-r2": clean2 });
    await out;
    expect(payloadOf("implementation-r2").validacion.pr.resumen).toBe("ONE");
    expect(payloadOf("validation-r2")).toMatchObject({ pr: { resumen: "ONE" }, entrega: { desvios: [d("1"), d("2")] } });
    expect(finalOf(home).desvios).toEqual([d("1"), d("2")]);
  });
  test("a run stopped in Pruebas still tells where it left the plan", async () => {
    const d = [{ plan: "a", hecho: "b", motivo: "c" }];
    const { home, out } = await go({ "pre-check": pre, implementation: { outcome: "completed", value: { ...impl().value, worker: { ...DONE, desvios: d } } }, validation: { outcome: "failed", reason: "x" } });
    await expect(out).rejects.toThrow();
    expect(finalOf(home).desvios).toEqual(d);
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
    const open = { veredicto: "con_hallazgos", nivel: 1, motivos: [], commitSha: "c".repeat(40), asientos: [], confirmados: [{ id: "H1" }], sinComprobar: [], rebajados: [], menores: 0, descartados: 0, arbolIntacto: true };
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

  const eventsOf = (home: string) => fs.readFileSync(path.join(home, "factory-runs/run-root/events.jsonl"), "utf8");
  const names = () => script.calls.map((c) => c.name);

  test("a failed check goes back once, with its log, in the same worktree; the worker's turns are frozen before each Pruebas", async () => {
    const frozen: Record<string, boolean> = {};
    const val = (name: string, out: any) => () => ((frozen[name] = eventsOf(process.env.T3_HOME!).includes(`run-root:archived:${name.replace("validation", "implementation")}"`)), out);
    const { home, out } = await go({ "pre-check": pre, implementation: impl(), validation: val("validation", checksFailed), "implementation-fix": impl(), "validation-fix": val("validation-fix", green) });
    await out;
    expect(frozen).toEqual({ validation: true, "validation-fix": true });
    expect(names()).toEqual(["pre-check", "implementation", "validation", "implementation-fix", "validation-fix"]);
    const fix = payloadOf("implementation-fix");
    expect(fix).toMatchObject({ resumeWorktree: true, attempt: 2, iteration: 1 });
    expect(fix.findings).toHaveLength(1);
    expect(fix.findings[0]).toContain("boom");
    expect(payloadOf("validation-fix").attempt).toBe(2);
    expect("ajeno" in payloadOf("validation-fix")).toBe(false);
    expect(finalOf(home).arregloChecks).toEqual({ command: "bun test", ajeno: false });
  });
  test("a check the Taller calls foreign is told to Pruebas, and contradicted if the worktree changed", async () => {
    const foreign = { ...impl(), value: { ...impl().value, worker: { ...DONE, checkAjeno: true } } };
    const after = (fp: string) => ({ ...green, value: { ...green.value, fingerprintAfter: fp } });
    const a = await go({ "pre-check": pre, implementation: impl(), validation: checksFailed, "implementation-fix": foreign, "validation-fix": after("fp") });
    await a.out;
    expect(payloadOf("validation-fix").ajeno).toEqual({ command: "bun test", fingerprint: "fp" });
    expect(finalOf(a.home).arregloChecks).toEqual({ command: "bun test", ajeno: true });
    const b = await go({ "pre-check": pre, implementation: impl(), validation: checksFailed, "implementation-fix": foreign, "validation-fix": after("other") });
    await b.out;
    expect(finalOf(b.home).arregloChecks).toEqual({ command: "bun test", ajeno: false, tocoWorktree: true });
  });

  // --- 04 -> 02 -------------------------------------------------------------------------------------
  const C1 = "c".repeat(40);
  const C2 = "d".repeat(40);
  const PI = { ...P0, inspeccion: true };
  const asked = { ...pre, value: { ...pre.value, politica: PI } };
  const hall = (id: string) => ({ id, severidad: "major", titulo: `T-${id}`, archivo: "src/a.ts", linea: 1, cita: "x", escenario: `ESC-${id}`, origen: "introducido", arreglo: "y", asiento: "uno" });
  const rev = (over: any = {}) => ({ outcome: "completed", value: { veredicto: "con_hallazgos", nivel: 1, motivos: [], commitSha: C1, asientos: [], confirmados: [hall("H1"), hall("H2")], sinComprobar: [hall("H3")], rebajados: [], menores: 0, descartados: 0, arbolIntacto: true, iteration: 1, aceptados: [{ ...hall("H4"), nota: "así" }], resueltos: [], arreglar: [{ id: "H1", nota: "" }, { id: "H3", nota: "NOTA" }], ...over } });
  const green1 = { ...green, value: { ...green.value, publish: { ...green.value.publish, bodySha: "hash1" } } };
  const green2 = { ...green, value: { ...green.value, publish: { ...green.value.publish, commitSha: C2 }, ci: { ...green.value.ci, commitSha: C2 } } };
  const clean2 = rev({ veredicto: "limpia", commitSha: C2, iteration: 2, confirmados: [], sinComprobar: [], resueltos: [hall("H1")], arreglar: [] });
  const upTo04 = { "pre-check": asked, implementation: impl(), validation: green1, review: rev() };
  const root = (home: string, rel: string) => path.join(home, "factory-runs/run-root/artifacts", rel);
  const pushed = (p: any) => writeArtifact(p.rootRunId, scopedArtifactPath("pr.json", { iteration: 2 }), green2.value.publish);

  test("what the review sends back is fixed on the same worktree, commit and PR, and looked at again", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": impl(widen(PI, LIST)), "validation-r2": green2, "review-r2": clean2 }, { advisorModel: ADVISOR });
    await out;
    expect(names()).toEqual(["pre-check", "implementation", "validation", "review", "implementation-r2", "validation-r2", "review-r2"]);
    const i2 = payloadOf("implementation-r2");
    expect(i2).toMatchObject({ iteration: 2, resumeWorktree: true, politica: PI, advisorModel: ADVISOR });
    for (const s of ["ESC-H1", "ESC-H3", "NOTA", C1]) expect(i2.findings[0]).toContain(s);
    expect(i2.findings[0]).not.toContain("ESC-H2");
    expect(payloadOf("validation-r2").pr).toEqual(payloadOf("validation").pr);
    expect(payloadOf("validation-r2")).toMatchObject({ iteration: 2, diffBase: checkout.baseSha, expectedHead: C1, prPrevio: { number: 5, url: "https://github.com/o/r/pull/5", bodySha: "hash1" }, politica: widen(PI, LIST) });
    const r2 = payloadOf("review-r2");
    expect(r2).toMatchObject({ iteration: 2, publish: { commitSha: C2 }, segunda: { commitAnterior: C1, nivel: 1, confirmados: [{ id: "H2" }], sinComprobar: [], aceptados: [{ id: "H4" }] } });
    expect(r2.segunda.arreglados.map((h: any) => [h.id, h.nota])).toEqual([["H1", undefined], ["H3", "NOTA"]]);
    expect("huecos" in r2.segunda).toBe(false);
    // Nothing of what crosses is dropped on the way.
    const s = makeSchemas(StrictSchema) as any;
    expect(undeclared(s.ImplementationPayloadSchema, i2)).toEqual([]);
    expect(undeclared(s.ValidationPayloadSchema, payloadOf("validation-r2"))).toEqual([]);
    expect(undeclared(s.ReviewPayloadSchema, r2)).toEqual([]);
    expect(payloadOf("review").pruebaNegativa).toEqual({ status: "missing", path: "", nombre: "" });
    expect("segunda" in payloadOf("review")).toBe(false);
    expect("prPrevio" in payloadOf("validation")).toBe(false);
    // The report is about the fixed commit, and it is also where it always is.
    const f = JSON.parse(fs.readFileSync(root(home, "iter-2/final.json"), "utf8"));
    expect(f).toMatchObject({ iteration: 2, estado: "ci_passed", listoParaMerge: true, pr: { commitSha: C2 }, vuelta: { estado: "hecha", hallazgos: ["H1", "H3"], commitAnterior: C1 }, inspeccion: { veredicto: "limpia", resueltos: [{ id: "H1" }] } });
    expect(finalOf(home)).toEqual(f);
    // One report in two places: one iteration.
    expect(runFinals("run-root").map((x: any) => x.iteration)).toEqual([2]);
  });
  test("a minor several reviewers saw goes with the round, and the report says which were optional", async () => {
    const opt = { ...hall("H7"), severidad: "minor", opcional: true, tambien: ["dos"], juntos: ["H8"] };
    const { home, out } = await go({ ...upTo04, review: rev({ aceptados: [{ ...hall("H9"), nota: "ACCEPTED-BECAUSE" }], menoresArreglar: [opt], rebajados: [hall("H5"), hall("H7"), hall("H8")] }), "implementation-r2": impl(), "validation-r2": green2, "review-r2": clean2 });
    await out;
    expect(payloadOf("implementation-r2").findings[0]).toContain("ESC-H7");
    expect(payloadOf("review-r2").segunda.arreglados.map((h: any) => [h.id, h.opcional])).toEqual([["H1", undefined], ["H3", undefined], ["H7", true]]);
    // And so does what somebody accepted, to the Taller too.
    expect(payloadOf("implementation-r2").findings[0]).toContain("ACCEPTED-BECAUSE");
    // Brought down and not sent: it travels, or the final report would lose it.
    expect(payloadOf("review-r2").segunda.rebajados.map((h: any) => h.id)).toEqual(["H5"]);
    expect(undeclared((makeSchemas(StrictSchema) as any).ReviewPayloadSchema, payloadOf("review-r2"))).toEqual([]);
    expect(finalOf(home).vuelta).toMatchObject({ hallazgos: ["H1", "H3", "H7"], opcionales: ["H7"] });
  });
  test("a first pass with a hole goes back too, and tells the second one to read it all", async () => {
    const hole = [{ id: "codex", model: "m", ok: false, error: "quota", sinRevisar: [] }];
    const { home, out } = await go({ ...upTo04, review: rev({ veredicto: "incompleta", asientos: hole }), "implementation-r2": impl(), "validation-r2": green2, "review-r2": rev({ ...clean2.value, veredicto: "incompleta", asientos: hole }) });
    await out;
    const r2 = payloadOf("review-r2");
    expect(r2.segunda.huecos).toBe(true);
    expect(undeclared((makeSchemas(StrictSchema) as any).ReviewPayloadSchema, r2)).toEqual([]);
    // Fixed, and still not for merging: whoever was missing never answered.
    expect(finalOf(home)).toMatchObject({ listoParaMerge: false, bloqueosMerge: ["inspección incompleta (sin respuesta: codex)"], vuelta: { estado: "hecha" } });
  });
  test("one round at most, whatever the second pass says", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": impl(), "validation-r2": green2, "review-r2": rev({ commitSha: C2, iteration: 2 }) });
    await out;
    expect(names().filter((n) => n.startsWith("implementation"))).toEqual(["implementation", "implementation-r2"]);
    expect(finalOf(home)).toMatchObject({ listoParaMerge: false, vuelta: { estado: "hecha" } });
  });
  test("nothing to send back ends the run as before", async () => {
    const { home, out } = await go({ ...upTo04, review: rev({ arreglar: [] }) });
    await out;
    expect(names().at(-1)).toBe("review");
    expect(finalOf(home)).toMatchObject({ iteration: 1, vuelta: null, listoParaMerge: false });
  });
  test("a check that fails during the round has its own fix, which keeps the review's findings", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": impl(), "validation-r2": checksFailed, "implementation-fix-r2": impl(), "validation-fix-r2": green2, "review-r2": clean2 });
    await out;
    const f = payloadOf("implementation-fix-r2").findings;
    expect(f).toHaveLength(2);
    expect(f[0]).toContain("ESC-H1");
    expect(f[1]).toContain("boom");
    expect(payloadOf("validation-fix-r2")).toMatchObject({ attempt: 2, expectedHead: C1, prPrevio: { number: 5 } });
    expect(finalOf(home).arregloChecks).toMatchObject({ command: "bun test" });
  });
  test("a check fixed in the first round is still told after the second", async () => {
    const { home, out } = await go({ ...upTo04, validation: checksFailed, "implementation-fix": impl(), "validation-fix": green1, "implementation-r2": impl(), "validation-r2": green2, "review-r2": clean2 });
    await out;
    expect(finalOf(home).arregloChecks).toMatchObject({ command: "bun test" });
    const red = await go({ ...upTo04, validation: checksFailed, "implementation-fix": impl(), "validation-fix": green1, "implementation-r2": impl(), "validation-r2": (p: any) => (pushed(p), { outcome: "stopped", reason: "CI" }) });
    await expect(red.out).rejects.toThrow(/STOP/);
    expect(finalOf(red.home).arregloChecks).toMatchObject({ command: "bun test" });
  });
  test("a round that fails before publishing leaves the reviewed delivery, with its findings open", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": { outcome: "stopped", reason: "BLOCKED" } });
    await out;
    expect(names()).not.toContain("review-r2");
    const f = finalOf(home);
    expect(f).toMatchObject({ iteration: 1, estado: "ci_passed", listoParaMerge: false, pr: { commitSha: C1 }, vuelta: { estado: "fallida" }, inspeccion: { veredicto: "con_hallazgos" } });
    expect(f.vuelta.motivo).toContain("BLOCKED");
    expect(fs.existsSync(root(home, "iter-2/final.json"))).toBe(false);
    expect(eventsOf(home)).toContain("factory.rework_failed");
    expect(eventsOf(home)).not.toContain("factory.stopped");
  });
  test("what a person opened reaches the Taller of the round, and only that one", async () => {
    const arreglar = [{ id: "H1", nota: "", abre: ["packages/db/"], noAbre: ["**"] }, { id: "H3", nota: "NOTA" }];
    const { home, out } = await go({ ...upTo04, review: rev({ arreglar }), "implementation-r2": impl(), "validation-r2": green2, "review-r2": clean2 });
    await out;
    const i2 = payloadOf("implementation-r2");
    expect(i2.politica.zonasAbiertas).toEqual([{ patron: "packages/db/", por: "H1" }]);
    expect(i2.findings[0]).toContain("Rutas que abre para arreglarlo: packages/db/");
    expect(payloadOf("implementation").politica).not.toHaveProperty("zonasAbiertas");
    const s = makeSchemas(StrictSchema) as any;
    expect(undeclared(s.ImplementationPayloadSchema, i2)).toEqual([]);
    expect(undeclared(s.ReviewResultSchema, rev({ arreglar }).value)).toEqual([]);
    const f = finalOf(home);
    expect(f.vuelta.abre).toEqual([{ patron: "packages/db/", por: "H1" }]);
    expect(f.avisos.join()).toContain("No se abrieron estas rutas de la respuesta");
    expect(f.sinSubir).toBeNull();
  });
  describe("work that stays in the worktree", () => {
    // A real worktree on the commit of the PR, with two edits of the round on top.
    const left = () => {
      const r = project();
      r.write("src/done.ts", "on the PR already\n");
      r.g("add", "-A");
      r.g("commit", "-q", "-m", "delivered");
      const sha = r.g("rev-parse", "HEAD");
      const at = { ...checkout, path: r.dir, baseSha: r.baseSha };
      const first = { ...upTo04, implementation: { ...impl(), value: { ...impl().value, checkout: at } }, validation: { ...green1, value: { ...green1.value, publish: { ...green1.value.publish, commitSha: sha } } } };
      return { r, first, dirty: () => (r.write("src/a.ts", "export const a = 9;\n"), r.write("packages/db/x.ts", "1\n")) };
    };
    const files = ["packages/db/x.ts", "src/a.ts"];
    test("is told by a run that ends well with a round that never got to the PR", async () => {
      const { r, first, dirty } = left();
      const { home, out } = await go({ ...first, "implementation-r2": impl(), "validation-r2": () => (dirty(), { outcome: "stopped", reason: "verify-diff" }) });
      const result = await out;
      expect(Object.keys(result)[0]).toBe("aviso");
      expect(result.aviso).toMatch(/no llegó al PR \(validation: .*verify-diff\); quedan 2 archivos sin subir al PR en /);
      const f = finalOf(home);
      expect(f).toMatchObject({ estado: "ci_passed", listoParaMerge: false, sinSubir: { worktree: r.dir, archivos: files, total: 2 } });
      expect(f.bloqueosMerge.join()).toContain("quedan 2 archivos sin subir");
      // Committed there but never pushed is the same.
      const b = left();
      const c = await go({ ...b.first, "implementation-r2": impl(), "validation-r2": () => (b.dirty(), b.r.g("add", "-A"), b.r.g("commit", "-q", "-m", "x"), { outcome: "stopped", reason: "push" }) });
      await c.out;
      expect(finalOf(c.home).sinSubir.archivos).toEqual(files);
    });
    test("is told by a run that stops, and there is nothing to tell when all of it is there", async () => {
      const { r, first, dirty } = left();
      const a = await go({ ...first, validation: () => (dirty(), { outcome: "stopped", reason: "verify-diff" }) });
      await expect(a.out).rejects.toThrow(/STOP .*verify-diff.*quedan 3 archivos sin subir al PR en/);
      expect(finalOf(a.home)).toMatchObject({ estado: "stopped", sinSubir: { worktree: r.dir, archivos: [files[0], files[1], "src/done.ts"] } });
      // Nothing had been published: all of it is only there.
      expect(finalOf(a.home).stopReason).not.toContain("sin subir");
      const b = left();
      const clean = await go({ ...b.first, "implementation-r2": { outcome: "stopped", reason: "BLOCKED" } });
      expect((await clean.out).aviso).toMatch(/BLOCKED\)$/);
      expect(finalOf(clean.home).sinSubir).toBeNull();
      const none = await go({ "pre-check": { outcome: "stopped", reason: "x" } });
      await expect(none.out).rejects.toThrow(/STOP/);
      expect(finalOf(none.home).sinSubir).toBeNull();
    });
    test("not being able to look is said, not taken for nothing left", async () => {
      const { home, out } = await go({ ...upTo04, "implementation-r2": { outcome: "stopped", reason: "BLOCKED" } });
      expect((await out).aviso).toContain("no se pudo mirar si queda trabajo sin subir en /wt");
      expect(finalOf(home).sinSubir).toEqual({ worktree: "/wt", archivos: [], total: null });
    });
  });
  test("a round that fails after publishing stops the run on the new commit", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": impl(), "validation-r2": (p: any) => (pushed(p), { outcome: "stopped", reason: "CI en rojo" }) });
    await expect(out).rejects.toThrow(/STOP .*CI en rojo/);
    expect(finalOf(home)).toMatchObject({ iteration: 2, estado: "stopped", stopStage: "validation", listoParaMerge: false, pr: { commitSha: C2 }, vuelta: { estado: "fallida" } });
  });
  test("a second pass that breaks stops the run without losing the fixed PR", async () => {
    const { home, out } = await go({ ...upTo04, "implementation-r2": impl(), "validation-r2": green2, "review-r2": { outcome: "stopped", reason: "x" } });
    await expect(out).rejects.toThrow(/Inspección/);
    expect(finalOf(home)).toMatchObject({ iteration: 2, stopStage: "review", pr: { commitSha: C2 }, listoParaMerge: false });
  });
});
