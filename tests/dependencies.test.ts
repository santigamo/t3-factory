import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decode, StrictSchema } from "./schema-double.ts";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { beyondDependencies, isDependencyFile } from "../workflows/factory/shared/dependencies.ts";
import { inferRepoPolicy } from "../workflows/factory/shared/infer-policy.ts";
import { expandPolitica } from "../workflows/factory/stages/implementation/scope-expansion.ts";
import { buildWorkerPrompt } from "../workflows/factory/stages/implementation/worker.ts";
import { applyPolicy, levelNeedsNegativeTest } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildTechLeadPrompt } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyDiff } from "../workflows/factory/stages/validation/verify-diff.ts";

const BASE = { name: "web", scripts: { test: "vitest", build: "vite build" }, dependencies: { lib: "1.0.0" }, pnpm: { onlyBuiltDependencies: [] } };
const UPGRADE = { ...BASE, dependencies: { lib: "2.0.0" } };
const RULE = { match: ["package.json", "apps/*/package.json", "pnpm-lock.yaml", "packages/db/**"], risk: 2, requiresFullCheck: true, reason: "Root" };
const MANIFEST = "apps/web/package.json";
const PLAN = [MANIFEST, "pnpm-lock.yaml"];
const LOW = { match: ["docs/**"], risk: 1 };

function repo(rules: any[] = [RULE], more: any = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-deps-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const write = (rel: string, v: any) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof v === "string" ? v : JSON.stringify(v, null, 2));
  };
  g("init", "-q", "-b", "feat/x");
  g("config", "user.email", "a@b.c");
  g("config", "user.name", "n");
  write(MANIFEST, BASE);
  write("pnpm-lock.yaml", "lib: 1.0.0\n");
  write("src/a.ts", "export const a = 1;\n");
  write(".t3/factory.policy.json", { fullCheck: "pnpm run check", riskRules: rules, ...more });
  g("add", "-A");
  g("commit", "-qm", "base");
  const plan = (allowedPaths: string[], over: any = {}) => applyPolicy(dir, { allowedPaths, stayClearPaths: [], riskSuggested: 1, ...over }, { task: "x" }) as any;
  const checkout = { path: dir, branch: "feat/x", baseBranch: "main", baseSha: g("rev-parse", "HEAD"), reused: false, depsInstalled: false };
  return { dir, write, plan, checkout };
}
const DONE = { estado: "implementado", bloqueos: [], pruebaNegativa: null };

describe("a change of dependencies alone", () => {
  test("goes on without a negative test, and keeps risk and full check", () => {
    const { plan } = repo();
    for (const over of [{}, { riskSuggested: 2 }]) {
      expect(plan(PLAN, over)).toMatchObject({ riskLevel: 2, requiresFullCheck: true, requiredChecks: ["pnpm run check"], requiresNegativeTest: false, soloDependencias: true, viabilidad: { ok: true } });
    }
    // Prose next to it does not change what it is, and the lockfile alone counts.
    expect(plan([...PLAN, "docs/upgrade.md"]).soloDependencias).toBe(true);
    expect(plan(["pnpm-lock.yaml"]).soloDependencias).toBe(true);
  });
  test("a risk 2 that only the Tech Lead gave is spared too", () => {
    expect(repo([LOW]).plan(PLAN, { riskSuggested: 2 })).toMatchObject({ requiresNegativeTest: false, soloDependencias: true });
  });
  test("with anything else in the plan it is asked for as before", () => {
    const { plan } = repo();
    expect(plan([...PLAN, "src/a.ts"])).toMatchObject({ requiresNegativeTest: true, viabilidad: { ok: false } });
    expect(plan([...PLAN, "src/a.ts"]).soloDependencias).toBeUndefined();
    // Other settings of the package manager are not dependencies.
    expect(plan([...PLAN, "pnpm-workspace.yaml"]).requiresNegativeTest).toBe(true);
    // Prose in a place the rule guards keeps its demand.
    expect(plan([...PLAN, "packages/db/README.md"]).requiresNegativeTest).toBe(true);
    expect(plan(["packages/db/README.md"]).requiresNegativeTest).toBe(true);
  });
  test("a rule that asks for it in so many words wins, also over the level", () => {
    const { plan } = repo([{ ...RULE, requiresNegativeTest: true }]);
    expect(plan(PLAN)).toMatchObject({ requiresNegativeTest: true, viabilidad: { ok: false } });
    expect(plan(PLAN).soloDependencias).toBeUndefined();
    const level = (rule: any) => levelNeedsNegativeTest({ review: { levels: { "1": { negativeTest: true } } }, riskRules: [rule] } as any, 1, PLAN, { soloDependencias: true });
    expect([level(RULE), level({ ...RULE, requiresNegativeTest: true })]).toEqual([false, true]);
  });
  test("nothing is marked where nobody asked for a test", () => {
    expect(repo([LOW]).plan(PLAN)).toMatchObject({ requiresNegativeTest: false });
    expect(repo([LOW]).plan(PLAN).soloDependencias).toBeUndefined();
    expect(repo([{ ...RULE, requiresNegativeTest: false }]).plan(PLAN).soloDependencias).toBeUndefined();
  });
  test("the policy made for a new repo lets it through", () => {
    const { dir, write } = repo();
    fs.rmSync(path.join(dir, ".t3"), { recursive: true });
    write("package.json", { ...BASE, scripts: { check: "x" } });
    const { policy } = inferRepoPolicy(dir, { forge: "none" }) as any;
    write(".t3/factory.policy.json", policy);
    const p = (allowedPaths: string[]) => applyPolicy(dir, { allowedPaths, stayClearPaths: [], riskSuggested: 1 }, { task: "x" }) as any;
    expect(p(["package.json", "pnpm-lock.yaml"])).toMatchObject({ riskLevel: 2, requiresNegativeTest: false, soloDependencias: true });
    expect(p(["package.json", "src/a.ts"]).requiresNegativeTest).toBe(true);
  });
});

describe("the diff has the last word", () => {
  const verify = (manifest: any, rules?: any[]) => {
    const r = repo(rules);
    const politica = r.plan(PLAN);
    if (manifest === null) fs.rmSync(path.join(r.dir, MANIFEST));
    else r.write(MANIFEST, manifest);
    r.write("pnpm-lock.yaml", "lib: 2.0.0\n");
    return verifyDiff(r.checkout, politica, DONE);
  };
  test("versions alone pass", () => {
    expect(verify(UPGRADE)).toMatchObject({ ok: true, negativeTestStatus: "not-required" });
    const all = { devDependencies: { a: "1" }, peerDependencies: { b: "1" }, optionalDependencies: { c: "1" }, overrides: { d: "1" }, resolutions: { e: "1" } };
    expect(verify({ ...UPGRADE, ...all }).ok).toBe(true);
    // The same fields in another order change nothing.
    expect(verify({ dependencies: { lib: "2.0.0" }, pnpm: BASE.pnpm, scripts: { build: "vite build", test: "vitest" }, name: "web" }).ok).toBe(true);
  });
  test.each([
    ["scripts", { ...UPGRADE, scripts: { ...BASE.scripts, postinstall: "node x.js" } }, "cambia `scripts`"],
    ["a script gone", { ...UPGRADE, scripts: undefined }, "cambia `scripts`"],
    ["who may run scripts", { ...UPGRADE, pnpm: { onlyBuiltDependencies: ["lib"] } }, "cambia `pnpm`"],
    ["a new field", { ...UPGRADE, type: "module" }, "cambia `type`"],
    ["broken JSON", "{ nope", "no se puede leer"],
    ["no manifest", null, "se borra"],
  ])("%s asks for the test again and says why", (_n, manifest, why) => {
    const out = verify(manifest);
    expect(out).toMatchObject({ ok: false, negativeTestStatus: "missing" });
    expect(out.violations.join()).toContain(why);
    expect(out.violations.join()).toContain(MANIFEST);
  });
  test("where nobody asked for a test, scripts do not ask for one either", () => {
    expect(verify({ ...UPGRADE, scripts: {} }, [LOW]).ok).toBe(true);
  });
  test("a link in place of the manifest is not read through", () => {
    const r = repo();
    r.write("elsewhere.json", UPGRADE);
    fs.rmSync(path.join(r.dir, MANIFEST));
    fs.symlinkSync("../../elsewhere.json", path.join(r.dir, MANIFEST));
    expect(beyondDependencies(r.dir, r.checkout.baseSha, PLAN)).toHaveLength(1);
  });
  test("which files are of dependencies", () => {
    for (const p of ["package.json", "a/b/package.json", "pnpm-lock.yaml", "bun.lock", "a/uv.lock"]) expect(isDependencyFile(p)).toBe(true);
    for (const p of ["pnpm-workspace.yaml", ".npmrc", "tsconfig.json", "src/package.json.ts", "my-package.json", "pyproject.toml"]) expect(isDependencyFile(p)).toBe(false);
  });
});

describe("on the way", () => {
  const item = (p: string) => ({ path: p, motivo: "m", via: "humano", razon: "z" });
  test("widening the plan to code asks for the test; to more dependencies, the diff still has to prove it", () => {
    const r = repo();
    expect(expandPolitica(r.dir, r.plan(PLAN), [item("src/a.ts")]).requiresNegativeTest).toBe(true);
    const prose = r.plan(["docs/a.md"]);
    expect(prose.soloDependencias).toBeUndefined();
    const wide = expandPolitica(r.dir, prose, [item(MANIFEST)]) as any;
    expect(wide).toMatchObject({ requiresNegativeTest: false, soloDependencias: true });
    r.write(MANIFEST, { ...UPGRADE, scripts: {} });
    expect(verifyDiff(r.checkout, wide, DONE).ok).toBe(false);
  });
  test("a level that asks for the test still does after widening", () => {
    const seats = [{ id: "uno", model: { instanceId: "p", model: "m" }, lenses: ["datos"] }];
    const review = { levels: { "1": { seats }, "2": { seats, negativeTest: true } }, verifier: { instanceId: "p", model: "j" } };
    const r = repo([LOW], { review });
    const start = r.plan(PLAN, { nivelRevision: 2 });
    expect(start).toMatchObject({ riskLevel: 1, requiresNegativeTest: false, soloDependencias: true });
    const code = expandPolitica(r.dir, start, [item("src/a.ts")]) as any;
    // Asked for now: it is no longer a change of dependencies alone.
    expect([code.requiresNegativeTest, "soloDependencias" in code]).toEqual([true, false]);
    r.write("src/a.ts", "export const a = 2;\n");
    expect(verifyDiff(r.checkout, code, DONE)).toMatchObject({ ok: false, negativeTestStatus: "missing" });
    const manifest = expandPolitica(r.dir, r.plan(["docs/a.md"], { nivelRevision: 2 }), [item(MANIFEST)]) as any;
    expect(manifest).toMatchObject({ requiresNegativeTest: false, soloDependencias: true });
    // A level that does not ask is not made to.
    for (const nivelRevision of [1, undefined]) expect(expandPolitica(r.dir, r.plan(PLAN, { nivelRevision }), [item("src/a.ts")]).requiresNegativeTest).toBe(false);
  });
  test("widening counts as level 1 at least, and the mark is not carried over to code", () => {
    const seats = [{ id: "uno", model: { instanceId: "p", model: "m" }, lenses: ["datos"] }];
    const review = { levels: { "0": { maxLines: 50, seats }, "1": { seats, negativeTest: true }, "2": { seats, match: ["infra/**"] } }, verifier: { instanceId: "p", model: "j" } };
    const r = repo([LOW], { review });
    const low = r.plan(["docs/a.md"], { nivelRevision: 0 });
    expect(low.requiresNegativeTest).toBe(false);
    expect(expandPolitica(r.dir, low, [item("src/a.ts")]).requiresNegativeTest).toBe(true);
    // Up to a level that does not ask: no demand, and no longer dependencies alone.
    const start = r.plan(PLAN, { nivelRevision: 1 });
    expect(start.soloDependencias).toBe(true);
    const wide = expandPolitica(r.dir, start, [item("infra/a.tf")]) as any;
    expect([wide.requiresNegativeTest, "soloDependencias" in wide]).toEqual([false, false]);
  });
  test("the round back looks at its own commit", () => {
    const r = repo();
    const politica = r.plan(PLAN);
    r.write(MANIFEST, UPGRADE);
    execFileSync("git", ["commit", "-qam", "upgrade"], { cwd: r.dir });
    const diffBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: r.dir }).toString().trim();
    const again = (manifest: any) => (r.write(MANIFEST, manifest), verifyDiff(r.checkout, politica, DONE, { diffBase, expectedHead: diffBase }));
    expect(again({ ...UPGRADE, dependencies: { lib: "2.0.1" } }).ok).toBe(true);
    expect(again({ ...UPGRADE, scripts: {} }).violations.join()).toContain("cambia `scripts`");
  });
  test("the mark survives the trip between stages", () => {
    const schemas = makeSchemas(StrictSchema) as any;
    const politica = repo().plan(PLAN);
    expect(decode(schemas.PoliticaSchema, politica, "politica").soloDependencias).toBe(true);
  });
  test("the worker and the Tech Lead are told", () => {
    const r = repo();
    const brief = (politica: any) => buildWorkerPrompt({ task: "x", politica, validacion: {}, revision: null }, r.checkout);
    expect(brief(r.plan(PLAN))).toContain("no añadas un test artificial. En `package.json` cambia solo `dependencies`");
    expect(brief(r.plan(["docs/a.md"]))).not.toContain("solo de dependencias");
    expect(brief(r.plan([...PLAN, "src/a.test.ts"]))).toContain("`requiresNegativeTest = true`");
    expect(buildTechLeadPrompt("t")).toContain("solo cambia versiones en `package.json` y su lockfile no la necesita");
    // Where a rule always asks, nobody is told otherwise.
    expect(buildTechLeadPrompt("t", [], { riskRules: [{ ...RULE, requiresNegativeTest: true }] } as any)).toContain("donde el repo la pide siempre: package.json, apps/*/package.json");
    expect(buildTechLeadPrompt("t", [], { riskRules: [RULE] } as any)).not.toContain("la pide siempre");
  });
});
