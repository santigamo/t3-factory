import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { buildExpandedBrief } from "../workflows/factory/stages/implementation/scope-expansion.ts";
import { buildWorkerPrompt, checksRule } from "../workflows/factory/stages/implementation/worker.ts";
import { applyPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildFacts } from "../workflows/factory/stages/review/prompts.ts";
import { quickChecks, runTallerChecks } from "../workflows/factory/stages/validation/checks.ts";
import { changeParts, checkProtection, copyTree, guardEnd, isProductionCode, parseHunks, testCommands } from "../workflows/factory/stages/validation/protection.ts";
import { defineValidationWorkflow } from "../workflows/factory/stages/validation/workflow.ts";
import { decode } from "./schema-double.ts";
import { Effect, makeT3, Option, StrictSchema } from "./t3-double.ts";

const dirs: string[] = [];
const tmp = (p: string) => (dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), p))), fs.realpathSync(dirs.at(-1)!));
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function repo(base: Record<string, string>, change: Record<string, string | null>, { commit = true } = {}) {
  const dir = tmp("t3f-prot-");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (files: Record<string, string | null>) => {
    for (const [p, t] of Object.entries(files)) {
      if (t === null) { fs.rmSync(path.join(dir, p)); continue; }
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), t);
    }
  };
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "T");
  write({ "package.json": '{"name":"x"}', "run.js": RUNNER, ".gitignore": "node_modules\n*.gen.js\nbig/\n", ...base });
  g("add", "-A"); g("commit", "-qm", "base");
  const sha = g("rev-parse", "HEAD");
  write(change);
  if (commit && Object.keys(change).length) { g("add", "-A"); g("commit", "-qm", "change"); }
  return { dir, g, write, sha, head: g("rev-parse", "HEAD"), changed: Object.keys(change) };
}
// One test per file, in plain node: exit 1 and the title when it fails.
const T = (title: string, body: string) => `const assert = require("node:assert");\ntry { ${body} ; console.log("ok ${title} 12ms") } catch (e) { console.log("not ok ${title} 3ms"); process.exit(1) }\n`;
const RUNNER = 'let bad = 0;\nfor (const f of process.argv.slice(2)) {\n  const r = require("child_process").spawnSync("node", [f], { encoding: "utf8" });\n  console.log(r.stdout + r.stderr);\n  bad ||= r.status;\n}\nprocess.exit(bad);\n';
const RUN = { runners: [{ match: ["**/*.test.js"], argv: ["node", "run.js"] }], minutes: 1, parallel: 2 };

const BASE = { "src/pay.js": "exports.pay = (u, n) => {\n  return n;\n};\nexports.label = () => \"a\";\n" };
const CHANGE = {
  "src/pay.js": "exports.pay = (u, n) => {\n  if (n < 0) throw new Error(\"no\");\n  if (!u.admin) {\n    return 0;\n  }\n  return n;\n};\nexports.label = () => \"b\";\n",
  "src/pay.test.js": T("refuses a negative amount", 'const { pay } = require("./pay.js"); assert.throws(() => pay({ admin: true }, -1)); assert.equal(pay({ admin: true }, 2), 2)'),
};
const look = (r: any, more: any = {}) => checkProtection({ cwd: r.dir, base: r.sha, head: r.head, changedPaths: r.changed, protection: RUN, copiesDir: path.join(tmp("t3f-copies-"), "run"), ...more });

describe("what the tests of a change protect", () => {
  test("a part no test misses comes out, and one a test guards does not", async () => {
    const r = repo(BASE, CHANGE);
    const copiesDir = path.join(tmp("t3f-copies-"), "run");
    const res = await look(r, { copiesDir, pruebaNegativa: { path: "src/pay.test.js", nombre: "refuses a negative amount" } });
    expect(res).toMatchObject({ estado: "comprobada", motivo: null, partes: 4, sinProbar: 0, archivosNuevos: 0 });
    // Each guard alone, the hunk that brought both, and the label.
    expect(res.sinDetectar).toEqual([
      { tipo: "guarda", archivo: "src/pay.js", linea: 3, codigo: "if (!u.admin) { return 0; }" },
      { tipo: "trozo", archivo: "src/pay.js", linea: 8, codigo: 'exports.label = () => "b";' },
    ]);
    expect([res.detectadas, res.sinDetectarTotal]).toEqual([2, 2]);
    expect(res.negativa).toEqual({ vistaFallar: true, donde: "src/pay.js:2" });
    // Nothing was touched where the work is, and the copies are gone.
    expect(r.g("status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(r.dir, "src/pay.js"), "utf8")).toBe(CHANGE["src/pay.js"]);
    expect(fs.existsSync(copiesDir)).toBe(false);
    expect(decode(makeSchemas(StrictSchema).ProtectionResultSchema, res)).toEqual(res);
  });

  test("a declared negative test that never turns red is told apart from one that does", async () => {
    const r = repo(BASE, { ...CHANGE, "src/other.test.js": T("says hello to everybody", "assert.ok(true)") });
    const res = await look(r, { pruebaNegativa: { path: "src/other.test.js", nombre: "says hello to everybody" } });
    expect(res.negativa).toEqual({ vistaFallar: false, donde: null });
    expect(res.detectadas).toBe(2);
    // A title with a placeholder is looked for by what does not change.
    const each = await look(r, { pruebaNegativa: { path: "src/pay.test.js", nombre: "refuses a %s amount" } });
    expect(each.negativa.vistaFallar).toBe(true);
    expect((await look(r)).negativa).toBe(null);
  });

  test("it says why when it cannot look, and never throws", async () => {
    const r = repo(BASE, CHANGE);
    expect(await look(r, { changedPaths: ["src/pay.js"] })).toMatchObject({ estado: "no_comprobada", motivo: "el cambio no toca ningún archivo de test", partes: 0 });
    expect((await look(r, { protection: { runners: [{ match: ["other/**"], argv: ["node"] }] } })).motivo).toContain("no dice cómo pasar src/pay.test.js");
    expect((await look(r, { protection: { runners: [{ match: ["**/*.js"], argv: ["/no/such/program"] }] } })).motivo).toContain("no se pudo arrancar");
    expect(await look(r, { base: "0000000000000000000000000000000000000000" })).toMatchObject({ estado: "no_comprobada" });
    const red = repo(BASE, { ...CHANGE, "src/pay.test.js": T("is red", "assert.ok(false)") });
    expect(await look(red)).toMatchObject({ estado: "no_comprobada", partes: 4, motivo: "los tests del cambio no pasan en una copia del worktree, sin tocar nada" });
    const docs = repo(BASE, { "src/a.test.js": T("a", "assert.ok(1)"), "README.md": "x\n" });
    expect((await look(docs)).motivo).toContain("no tiene código que deshacer");
  });

  test("a command that is there for the clean run and then is not counts as nothing seen, not as a failing test", async () => {
    const r = repo(BASE, CHANGE);
    const once = path.join(tmp("t3f-bin-"), "once");
    for (const parallel of [1, 2]) {
      fs.writeFileSync(once, '#!/usr/bin/env node\nrequire("fs").unlinkSync(__filename);\n', { mode: 0o755 });
      expect(await look(r, { protection: { runners: [{ match: ["**/*.js"], argv: [once] }], parallel } })).toMatchObject({ estado: "no_comprobada", motivo: "no se pudo arrancar el comando de los tests", detectadas: 0 });
    }
  });

  test("a test nobody can run is said, though the rest ran", async () => {
    const r = repo(BASE, { ...CHANGE, "src/ui.test.tsx": "x" });
    const res = await look(r);
    expect(res.estado).toBe("comprobada");
    expect(res.motivo).toContain("src/ui.test.tsx");
  });

  test("the time runs out: what was not tried is counted", async () => {
    const r = repo(BASE, CHANGE);
    let calls = 0;
    // The clock jumps past the end after the clean run and the first part.
    const res = await look(r, { protection: { ...RUN, parallel: 1 }, now: () => (++calls > 4 ? 120000 : 0) });
    expect(res.estado).toBe("comprobada");
    expect(res.sinProbar).toBe(3);
    expect(res.detectadas + res.sinDetectarTotal).toBe(1);
  });

  test("a package of the repo is read from the copy, not from the worktree", async () => {
    const r = repo(
      { "packages/core/package.json": '{"name":"@o/core","main":"i.js"}', "packages/core/i.js": "exports.max = 1;\n", "app/package.json": '{"name":"app"}' },
      { "packages/core/i.js": "exports.max = 2;\n", "app/a.test.js": T("max is two", 'assert.equal(require("@o/core").max, require("ext").two)') },
    );
    // As bun and pnpm leave them: a workspace package is a link to its folder, the rest is files or links inside.
    fs.mkdirSync(path.join(r.dir, "app/node_modules/@o"), { recursive: true });
    fs.symlinkSync("../../../packages/core", path.join(r.dir, "app/node_modules/@o/core"));
    fs.mkdirSync(path.join(r.dir, "node_modules/.pnpm/ext"), { recursive: true });
    fs.writeFileSync(path.join(r.dir, "node_modules/.pnpm/ext/index.js"), "exports.two = 2;\n");
    fs.symlinkSync(".pnpm/ext", path.join(r.dir, "node_modules/ext"));
    const res = await look(r);
    expect(res).toMatchObject({ estado: "comprobada", partes: 1, detectadas: 1, sinDetectarTotal: 0 });
  });

  test("the copy has the small ignored files, no caches, and writes nothing back", () => {
    const r = repo(BASE, CHANGE);
    r.write({ "src/types.gen.js": "1", "src/huge.gen.js": "x".repeat(1024 * 1024 + 1), "big/x.js": "1" });
    fs.mkdirSync(path.join(r.dir, "node_modules/.vite"), { recursive: true });
    fs.mkdirSync(path.join(r.dir, "node_modules/dep"), { recursive: true });
    const copy = copyTree(r.dir, path.join(tmp("t3f-copies-"), "1"));
    expect(fs.existsSync(path.join(copy, "src/types.gen.js"))).toBe(true);
    expect(fs.existsSync(path.join(copy, "src/huge.gen.js"))).toBe(false);
    expect(fs.existsSync(path.join(copy, "big"))).toBe(false);
    expect(fs.readdirSync(path.join(copy, "node_modules"))).toEqual(["dep"]);
    fs.writeFileSync(path.join(copy, "src/pay.js"), "gone");
    expect(fs.readFileSync(path.join(r.dir, "src/pay.js"), "utf8")).toBe(CHANGE["src/pay.js"]);
  });

  test("in a new file only the guards are taken out", () => {
    const r = repo(BASE, { "src/new.ts": "export function f(x: number) {\n  if (x < 0) {\n    throw new Error(\"no\");\n  }\n  return x;\n}\n" });
    const { parts, nuevos } = changeParts(r.dir, r.sha, r.head, ["src/new.ts"]);
    expect(nuevos).toBe(1);
    expect(parts).toEqual([{ kind: "guarda", path: "src/new.ts", from: 1, to: 4, put: [] }]);
  });

  test("comments, imports and tests are not parts; one guard alone is one part", () => {
    const r = repo(
      { "src/a.ts": 'import { a } from "./x";\n// old\nexport const f = (n: number) => {\n  return n;\n};\n' },
      { "src/a.ts": 'import { b } from "./x";\n// new\nexport const f = (n: number) => {\n  // never below zero\n  if (n < 0) return 0;\n  return n;\n};\n', "src/a.test.ts": "x", "tests/helper.ts": "x", "src/a.d.ts": "x", "package.json": "{}" },
    );
    const { parts } = changeParts(r.dir, r.sha, r.head, r.changed);
    expect(parts).toEqual([{ kind: "guarda", path: "src/a.ts", from: 4, to: 5, put: [] }]);
    for (const p of ["src/a.test.ts", "tests/helper.ts", "src/a.d.ts", "package.json", "README.md"]) expect([p, isProductionCode(p)]).toEqual([p, false]);
  });

  test("what was removed goes back to its place", async () => {
    const r = repo({ "src/a.js": "const l = [];\nl.push(1);\nl.push(2);\nmodule.exports = l;\n" }, { "src/a.js": "const l = [];\nl.push(1);\nmodule.exports = l;\n", "src/a.test.js": T("one", 'assert.equal(require("./a.js").length, 1)') });
    expect(parseHunks(r.g("diff", "-U0", r.sha, r.head, "--", "src/a.js"))).toEqual([{ from: 2, count: 0, old: ["l.push(2);"], added: [] }]);
    expect(await look(r)).toMatchObject({ partes: 1, detectadas: 1 });
  });

  test("a guard is an `if` that leaves, whole and without `else`", () => {
    const at = (s: string) => guardEnd(s.split("\n"), 0);
    expect(at("if (a) return;\nb();")).toBe(1);
    expect(at("  if (a) throw new Error(`x`);")).toBe(1);
    expect(at("if (\n  a &&\n  b\n) {\n  return 1;\n}\nc();")).toBe(6);
    expect(at("if err != nil {\n\treturn err\n}\n")).toBe(3);
    expect(at("if not a:\n    raise X\nb()")).toBe(2);
    expect(at("if (a) {\n  b();\n}")).toBe(null);
    expect(at("if (a) {\n  return 1;\n} else {\n  c();\n}")).toBe(null);
    expect(at("if (a) {\n  return 1;\n}\nelse c();")).toBe(null);
    expect(at("if (a) return 1;\nelse c();")).toBe(null);
    expect(at("if a:\n    return 1\nelse:\n    c()")).toBe(null);
    expect(at("return a;")).toBe(null);
  });

  test("each test goes with its first runner, from its folder, and the negative one first", () => {
    const p = { runners: [{ match: ["a/w/**"], cwd: "a", argv: ["vitest", "run"] }, { match: ["a/**"], cwd: "a", argv: ["bun", "test"] }] };
    expect(testCommands(p, ["a/x.test.ts", "a/w/y.test.ts", "b/z.test.ts"], "a/w/y.test.ts")).toEqual({
      commands: [{ cwd: "a", argv: ["vitest", "run", "w/y.test.ts"] }, { cwd: "a", argv: ["bun", "test", "x.test.ts"] }],
      sinRunner: ["b/z.test.ts"],
    });
    expect(p.runners[0].argv).toEqual(["vitest", "run"]);
  });
});

describe("the policy", () => {
  const ok = { protection: { runners: [{ match: ["**/*.test.ts"], argv: ["bun", "test"] }] } };
  test("says how to run the tests, and nothing it should not", () => {
    expect(() => validatePolicy(ok)).not.toThrow();
    const bad = (p: any, why: RegExp) => expect(() => validatePolicy({ protection: p })).toThrow(why);
    const r = ok.protection.runners[0];
    bad([], /objeto/); bad({}, /runners/); bad({ runners: [] }, /runners/); bad({ ...ok.protection, x: 1 }, /"x"/);
    bad({ runners: [{ ...r, x: 1 }] }, /"x"/); bad({ runners: [{ ...r, match: ["../a"] }] }, /match/); bad({ runners: [{ ...r, cwd: "/tmp" }] }, /cwd/);
    bad({ runners: [{ ...r, argv: [] }] }, /argv/); bad({ runners: [{ ...r, argv: ["/bin/bash", "-c"] }] }, /shell/);
    bad({ ...ok.protection, minutes: 0 }, /minutes/); bad({ ...ok.protection, parallel: 9 }, /parallel/);
  });
  test("reaches the plan with its defaults, through what T3 keeps", () => {
    const dir = tmp("t3f-pol-");
    const plan = { allowedPaths: ["src/a.ts"], stayClearPaths: [], riskSuggested: 1 };
    const politica = applyPolicy(dir, plan, { task: "abc-1: x" }, { policy: { ...ok, allowNoChecks: true } });
    expect(politica.protection).toEqual({ minutes: 3, parallel: 2, runners: ok.protection.runners });
    expect(decode(makeSchemas(StrictSchema).PoliticaSchema, politica).protection).toEqual(politica.protection);
    expect(applyPolicy(dir, plan, { task: "abc-1: x" }, { policy: { allowNoChecks: true } }).protection).toBe(undefined);
  });
});

describe("in Pruebas", () => {
  function stage(politica: any = {}, over: any = {}) {
    process.env.T3_HOME = tmp("t3f-home-");
    const r = repo(BASE, {}, {});
    r.g("checkout", "-q", "-b", "feat/x");
    const origin = tmp("t3f-origin-");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    r.g("remote", "add", "origin", origin);
    r.write(CHANGE);
    const bin = tmp("t3f-bin-");
    fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const cp = require("child_process"); const a = process.argv.slice(2);
const head = () => cp.execFileSync("git", ["ls-remote", "origin", "refs/heads/feat/x"]).toString().split("\\t")[0];
const pr = { number: 5, url: "https://github.com/o/r/pull/5", state: "OPEN", isDraft: true, headRefName: "feat/x", baseRefName: "main", title: "Refuse it", body: "", isCrossRepository: false };
if (a[1] === "list") console.log(JSON.stringify(process.env.PR_OPEN ? [{ ...pr, headRefOid: head() }] : []));
else if (a[1] === "create") console.log("https://github.com/o/r/pull/5");
else if (a[1] === "view") console.log(JSON.stringify({ number: 5, url: "https://github.com/o/r/pull/5", state: "OPEN", isDraft: true, headRefOid: head(), headRefName: "feat/x", baseRefName: "main", body: "", statusCheckRollup: process.env.NO_CI ? [] : [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] }));
else if (a[0] === "api") console.log("[]");
else process.exit(1);
`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    const t = makeT3();
    t.T3.pullRequests = { wait: () => ({ *[Symbol.iterator]() { return { ok: true }; } }) };
    defineValidationWorkflow({ T3: t.T3, Effect, Option, Schema: StrictSchema, schemas: makeSchemas(StrictSchema), defaultModels: {} });
    const plan = { policySource: "x", kind: "new", branch: "feat/x", prNumber: null, baseBranch: "main", forge: "github", allowNoChecks: true, riskSuggested: 2, riskFloor: 2, riskLevel: 2, riskReasons: [], requiresNegativeTest: true, requiresFullCheck: false, requiredChecks: [], allowedPaths: Object.keys(CHANGE), stayClearPaths: [], worker: { instanceId: "i", model: "m" }, protection: RUN, ...politica };
    const worker = { estado: "implementado", resumen: "x", desvios: [], pruebasEjecutadas: [], bloqueos: [], pruebaNegativa: { path: "src/pay.test.js", nombre: "refuses a negative amount", comportamiento: "refuses it" } };
    const checkout = { path: r.dir, branch: "feat/x", baseBranch: "main", baseSha: r.sha, reused: false, depsInstalled: false };
    const payload = { project: r.dir, task: "abc-1: x", rootRunId: "root1", iteration: 1, politica: plan, implementation: { checkout, worker, workerThread: { threadId: "th" } }, pr: { titulo: "Refuse it", resumen: "Refuse negative amounts." }, ...over };
    return { ...t, r, payload, done: () => { process.env.PATH = PATH; }, art: (n: string) => path.join(process.env.T3_HOME!, "factory-runs/root1/artifacts", n) };
  }

  test("it looks once the PR is up, and what it saw leaves the stage and stays on disk", async () => {
    const s = stage();
    try {
      const out = await s.run("validation", s.payload);
      expect(out.status).toBe("ci_passed");
      expect(s.ran.indexOf("probar-trozos")).toBe(s.ran.indexOf("draft-pr") + 1);
      expect(out.proteccion).toMatchObject({ estado: "comprobada", partes: 4, sinDetectarTotal: 2 });
      const saved = JSON.parse(fs.readFileSync(s.art("proteccion.json"), "utf8"));
      expect(saved).toEqual(out.proteccion);
      expect(buildFinalReport({ rootRunId: "root1", estado: "ci_passed", proteccion: saved }).proteccion).toEqual(saved);
      expect(fs.existsSync(path.join(process.env.T3_HOME!, "worktrees/factory/.copias/root1-1"))).toBe(false);
    } finally { s.done(); }
  });

  test("a repo without CI gets it too", async () => {
    process.env.NO_CI = "1";
    const s = stage();
    try {
      const out = await s.run("validation", s.payload);
      expect([out.status, out.proteccion?.partes]).toEqual(["pr_ready", 4]);
    } finally { s.done(); delete process.env.NO_CI; }
  });

  test("on a fix round only the fix is undone", async () => {
    process.env.PR_OPEN = "1";
    const s = stage();
    try {
      // The first delivery had everything but the label.
      const last = CHANGE["src/pay.js"];
      s.r.write({ "src/pay.js": last.replace('"b"', '"a"') });
      s.r.g("add", "-A"); s.r.g("commit", "-qm", "first"); s.r.g("push", "-q", "origin", "feat/x");
      s.r.write({ "src/pay.js": last });
      const out = await s.run("validation", { ...s.payload, iteration: 2, diffBase: s.r.sha, expectedHead: s.r.g("rev-parse", "HEAD"), prPrevio: { number: 5, url: "https://github.com/o/r/pull/5" } });
      expect(out.status).toBe("ci_passed");
      expect(out.proteccion).toMatchObject({ partes: 1, sinDetectar: [{ linea: 8 }] });
      expect(fs.existsSync(path.join(process.env.T3_HOME!, "worktrees/factory/.copias/root1-2"))).toBe(false);
    } finally { s.done(); delete process.env.PR_OPEN; }
  });

  test("not without the policy, nor for a plan that asks for no negative test", async () => {
    for (const politica of [{ protection: undefined }, { requiresNegativeTest: false }]) {
      const s = stage(politica);
      try {
        const out = await s.run("validation", s.payload);
        expect(s.ran).not.toContain("probar-trozos");
        expect(out.proteccion).toBe(undefined);
      } finally { s.done(); }
    }
  });
});

describe("what the agents read", () => {
  const facts = (proteccion: any) => buildFacts({ task: "t", decisiones: [], checkout: { path: "/w", baseSha: "a", baseBranch: "main" }, publish: { commitSha: "b" }, politica: { riskLevel: 2, riskReasons: [] }, files: [], proteccion });
  const P = { estado: "comprobada", motivo: null, partes: 4, detectadas: 2, sinDetectar: [{ tipo: "guarda", archivo: "src/pay.js", linea: 3, codigo: "if (`x`) return;" }], sinDetectarTotal: 2, sinProbar: 0, archivosNuevos: 1, negativa: { vistaFallar: true, donde: "src/pay.js:2" } };
  test("the reviewers get the parts nobody misses, as facts and not as findings", () => {
    const t = facts(P);
    expect(t).toContain("de 4, 2 hicieron fallar algún test, 2 no.");
    expect(t).toContain("- `src/pay.js:3` (comprobación quitada) `if ('x') return;`");
    expect(t).toContain("(las primeras 1)");
    expect(t).toContain("no es un hallazgo por sí solo");
    expect(t).toContain("falló al deshacer `src/pay.js:2`");
    expect(facts({ ...P, negativa: { vistaFallar: false, donde: null } })).toContain("no falló, con su título, en ninguna");
    expect(facts({ ...P, sinProbar: 1 })).toContain("1 quedaron sin probar por tiempo");
    expect(facts({ ...P, estado: "no_comprobada", motivo: "porque sí" })).toContain("no pudo comprobarlo: porque sí. Míralo leyendo.");
    expect(facts(null)).not.toContain("Qué protegen");
  });

  const plan = { allowedPaths: ["a.ts", "a.test.ts"], stayClearPaths: [], requiresNegativeTest: true, requiredChecks: [], fullCheck: null };
  const prompt = (politica: any, rootRunId = "root1") => buildWorkerPrompt({ task: "t", rootRunId, politica: { ...plan, ...politica }, validacion: {} }, { path: "/w", branch: "b", baseBranch: "main", baseSha: "a".repeat(40) });
  test("the worker breaks nothing by hand when the factory will do it", () => {
    expect(prompt({ protection: RUN })).toContain("la factory deshará después cada parte");
    expect(prompt({})).not.toContain("la factory deshará después");
    expect(prompt({})).toContain("quita un momento la protección para comprobar que falla");
    for (const p of [{ protection: RUN }, {}]) expect(prompt(p)).toContain("`pruebaNegativa.path`");
    expect(buildExpandedBrief([], { ...plan, protection: RUN }, null, { exige: true })).toContain("la factory deshará después cada parte");
  });

  test("and has one order for the quick checks, that leaves the full one to the factory", () => {
    const t = prompt({ requiredChecks: ["pnpm run fast", "pnpm run check"], fullCheck: "pnpm run check" });
    expect(t).toMatch(/node --experimental-strip-types '\/.*\/scripts\/taller-check\.ts' root1/);
    expect(t).toContain("(`pnpm run fast`)");
    expect(t).toContain("`pnpm run check` lo pasa la factory en cuanto acabes");
    // The script it names is there.
    expect(fs.existsSync(t.match(/'(\/[^']*taller-check\.ts)'/)![1])).toBe(true);
    expect(checksRule({ requiredChecks: ["pnpm run check"], fullCheck: "pnpm run check" }, "root1")).toBe("");
    expect(checksRule({ requiredChecks: ["pnpm run fast"] }, "root1", "/no/such.ts")).toBe("");
    expect(checksRule({ requiredChecks: ["pnpm run fast"], fullCheck: "pnpm run check" }, "root1")).not.toContain("lo pasa la factory");
  });
});

describe("the quick checks of the plan, for the Taller", () => {
  const SCRIPT = path.resolve(import.meta.dir, "../scripts/taller-check.ts");
  function run(scripts: Record<string, string>, politica: any) {
    const home = tmp("t3f-home-");
    const r = repo({ "package.json": JSON.stringify({ scripts }) }, {}, {});
    const art = path.join(home, "factory-runs/root1/artifacts");
    fs.mkdirSync(path.join(art, "checks"), { recursive: true });
    fs.writeFileSync(path.join(art, "policy.json"), JSON.stringify(politica));
    fs.writeFileSync(path.join(art, "checkout.json"), JSON.stringify({ path: r.dir, baseSha: r.sha }));
    const go = (...a: string[]) => spawnSync("node", ["--experimental-strip-types", "--no-warnings", SCRIPT, ...a], { encoding: "utf8", env: { ...process.env, T3_HOME: home, T3CODE_HOME: "" } });
    return { r, art, go };
  }
  const mark = (n: string, code = 0) => `node -e "require('fs').appendFileSync('ran.txt','${n} ');console.log('out ${n}');process.exit(${code})"`;

  test("runs them all, tells every failure and not only the first, and leaves the full one out", () => {
    const { r, art, go } = run({ a: mark("a", 1), b: mark("b"), c: mark("c", 1), full: mark("full") }, { requiredChecks: ["npm run a", "npm run b", "npm run c", "npm run full"], fullCheck: "npm run full" });
    const res = go("root1");
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("✗ npm run a");
    expect(res.stdout).toContain("✓ npm run b");
    expect(res.stdout).toContain("--- npm run c: final de la salida ---");
    expect(res.stdout).toContain("out c");
    expect(res.stdout).not.toContain("out b");
    // Once each: no second try here.
    expect(fs.readFileSync(path.join(r.dir, "ran.txt"), "utf8").trim().split(" ").sort()).toEqual(["a", "b", "c"]);
    expect(fs.readdirSync(path.join(art, "checks")).filter((f) => f.startsWith("taller-")).length).toBe(3);
  });

  test("green is short; a widened plan counts; without a plan it says so", () => {
    const { art, go } = run({ a: mark("a"), b: mark("b") }, { requiredChecks: ["npm run a"], fullCheck: null });
    const ok = go("root1");
    expect([ok.status, ok.stdout.trim().split("\n").length]).toEqual([0, 1]);
    fs.writeFileSync(path.join(art, "policy-ampliada.json"), JSON.stringify({ requiredChecks: ["npm run a", "npm run b"], fullCheck: null }));
    expect(go("root1").stdout).toContain("✓ npm run b");
    expect(go("other").status).toBe(2);
    expect(go().status).toBe(2);
  });

  test("they run at once, and the structured ones after the rest", async () => {
    const wait = (n: string) => `node -e "const f=require('fs');f.appendFileSync('t.txt','+');setTimeout(()=>f.appendFileSync('t.txt','-'),700)"`;
    const { r } = run({ a: wait("a"), b: wait("b") }, {});
    const politica = { requiredChecks: ["npm run a", "npm run b"], structuredChecks: [{ label: "s", bin: "node", args: ["-e", "require('fs').appendFileSync('t.txt','s')"] }] };
    expect((await runTallerChecks(r.dir, politica, { baseSha: r.sha })).ok).toBe(true);
    expect(fs.readFileSync(path.join(r.dir, "t.txt"), "utf8")).toBe("++--s");
    expect(quickChecks({ requiredChecks: ["x", " x ", "f"], fullCheck: "f" })).toEqual(["x"]);
  });
});
