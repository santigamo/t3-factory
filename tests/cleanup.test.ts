// The cleanup before the checks: the real validation workflow on a real repo, with the agent played here.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { buildFinalReport, writeFinalReport } from "../workflows/factory/shared/final.ts";
import { writeArtifact } from "../workflows/factory/shared/telemetry.ts";
import { applyPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { cleanableFiles, photoOf, restorePhoto, treeOf } from "../workflows/factory/stages/validation/cleanup.ts";
import { defineValidationWorkflow } from "../workflows/factory/stages/validation/workflow.ts";
import { Effect, makeT3, Option, StrictSchema } from "./t3-double.ts";

const OLD_HOME = process.env.T3_HOME;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  if (OLD_HOME === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = OLD_HOME;
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const MODEL = { instanceId: "p", model: "broom" };
const BASE = "export const a = 1;\n";
// The change: two useful lines and a comment nobody needs. `b.ts` is new.
const DIRTY = "export const a = 1;\n// now we add b\nexport const b = 2;\nexport const c = 3;\n";
const CLEAN = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";

function repo(policy: any = {}) {
  process.env.T3_HOME = tmp("t3f-home-");
  const dir = tmp("t3f-clean-");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const read = (rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
  g("init", "-q", "-b", "feat/x");
  g("config", "user.email", "a@b.c");
  g("config", "user.name", "n");
  write("src/a.ts", BASE);
  write("src/other.ts", "export const o = 1;\n");
  write("src/a.test.ts", "test('a', () => {});\n");
  write(".gitignore", "ignored/\n.env\ncache/*\n!cache/keep.ts\n!cache/app/\n");
  write(".t3/factory.policy.json", JSON.stringify({ allowNoChecks: true, forge: "none", cleanup: { model: MODEL, minLines: 1 }, ...policy }));
  g("add", "-A");
  g("commit", "-qm", "base");
  const baseSha = g("rev-parse", "HEAD");
  const politica = applyPolicy(dir, { allowedPaths: ["src/a.ts", "src/b.ts", "src/a.test.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" });
  write("src/a.ts", DIRTY);
  write("src/b.ts", "// file b\nexport const z = 1;\n");
  write("src/a.test.ts", "test('a', () => { expect(1).toBe(1); });\n");
  // What `git merge` leaves when it stops: another commit waiting to be the second parent of the next one.
  const openMerge = () => fs.writeFileSync(path.join(dir, ".git/MERGE_HEAD"), `${g("commit-tree", `${baseSha}^{tree}`, "-p", baseSha, "-m", "theirs")}\n`);
  return { dir, g, write, read, baseSha, politica, openMerge };
}
// A check that fails while `src/a.ts` has no comment left: the cleanup "broke" something.
const NEEDS_COMMENT = { label: "needs", bin: "node", args: ["-e", "process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('// now') ? 0 : 1)"] };

function start(r: ReturnType<typeof repo>, clean: (r: any) => any, over: any = {}, journal = new Map<string, any>()) {
  const briefs: any[] = [];
  const t = makeT3({
    journal,
    agent: (name, spec) => {
      briefs.push({ name, spec });
      return clean(r) ?? { outcome: "done", value: { resumen: "quité un comentario", cambios: [{ path: "src/a.ts", que: "comentario" }] } };
    },
  });
  defineValidationWorkflow({ T3: t.T3, Effect, Option, Schema: StrictSchema, schemas: makeSchemas(StrictSchema), defaultModels: {} });
  const payload = {
    project: r.dir, task: "THE TASK", rootRunId: "root1", iteration: 1, politica: r.politica,
    implementation: {
      checkout: { path: r.dir, branch: "feat/x", baseBranch: "main", baseSha: r.baseSha, reused: false, depsInstalled: false },
      worker: { estado: "implementado", resumen: "ok", pruebasEjecutadas: [], pruebaNegativa: null, bloqueos: [] },
      workerThread: { threadId: "th" },
    },
    pr: { titulo: "feat: add b", resumen: "Adds b." },
    ...over,
  };
  const art = (rel: string) => fs.readFileSync(path.join(process.env.T3_HOME!, "factory-runs/root1/artifacts", rel), "utf8");
  return { ...t, briefs, art, go: () => t.run("validation", payload) };
}
const tidy = (r: any) => void r.write("src/a.ts", CLEAN);

describe("the cleanup before the checks", () => {
  test("what it trims is what gets checked, committed and reported", async () => {
    const r = repo();
    const t = start(r, tidy);
    const out = await t.go();
    expect(t.ran.slice(0, 5)).toEqual(["verify-diff", "preparar-limpieza", "cleanup", "aplicar-limpieza", "checks"]);
    expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "aplicada", archivos: ["src/a.ts"], motivo: null } });
    expect(r.g("show", "HEAD:src/a.ts")).toBe(CLEAN.trim());
    expect(t.art("changes.patch")).not.toContain("now we add b");
    expect(out.fingerprintAfter).toBe(out.diff.fingerprint);
    // Its own worktree, its model, and only the code of the change: not the tests.
    const { spec } = t.briefs[0];
    expect(spec).toMatchObject({ model: MODEL, timeout: "10 minutes", workspace: { type: "existing_worktree", worktreePath: r.dir, branch: "feat/x" } });
    for (const s of ["- src/a.ts", "- src/b.ts", "THE TASK", r.baseSha]) expect(spec.brief).toContain(s);
    expect(spec.brief).not.toContain("- src/a.test.ts");
    expect(buildFinalReport({ rootRunId: "r", estado: "committed_local", validation: out, limpieza: out.limpieza }).limpieza).toMatchObject({ estado: "aplicada", resumen: "quité un comentario" });
  });

  test.each([
    ["another file", (r: any) => r.write("src/other.ts", "export const o = 2;\n"), /no le tocaban: src\/other\.ts/],
    ["a test", (r: any) => r.write("src/a.test.ts", "test('a', () => {});\n"), /no le tocaban: src\/a\.test\.ts/],
    ["a new file", (r: any) => r.write("src/helper.ts", "export {};\n"), /no le tocaban: src\/helper\.ts/],
    ["more lines", (r: any) => r.write("src/a.ts", `${DIRTY}export const d = 4;\n`), /hizo crecer el cambio/],
    ["a commit", (r: any) => (tidy(r), r.g("add", "-A"), r.g("commit", "-qm", "mine")), /movió la rama/],
    ["another branch", (r: any) => (tidy(r), r.g("checkout", "-q", "-b", "mine")), /cambió de rama/],
    ["a commit on another branch", (r: any) => (r.g("checkout", "-q", "-b", "mine"), tidy(r), r.g("add", "-A"), r.g("commit", "-qm", "x")), /cambió de rama/],
    ["a detached HEAD", (r: any) => r.g("checkout", "-q", "--detach"), /cambió de rama/],
    ["a repo inside, empty", (r: any) => (r.write("nested/x.ts", "x\n"), r.g("init", "-q", "nested")), /repositorio dentro/],
    ["a repo inside, with commits", (r: any) => (r.write("nested/x.ts", "x\n"), r.g("init", "-q", "nested"), r.g("-C", "nested", "add", "-A"), r.g("-C", "nested", "-c", "user.name=n", "-c", "user.email=e", "commit", "-qm", "x")), /repositorio dentro/],
    ["a repo in a tracked folder", (r: any) => (tidy(r), r.g("init", "-q", "src")), /repositorio dentro/],
    ["a loose .git file", (r: any) => (tidy(r), r.write("fake/deep/.git", "gitdir: /nowhere\n")), /repositorio dentro/],
    ["ignored files forced into the index", (r: any) => (r.write("src/other.ts", "export const o = 2;\n"), r.g("add", "-f", ".env", "ignored", "newpkg/ignored")), /no le tocaban: src\/other\.ts$/],
    ["ignore rules taken away", (r: any) => r.write(".gitignore", ""), /no le tocaban: \.gitignore$/],
    ["a repo around ignored files", (r: any) => r.g("init", "-q", "newpkg"), /repositorio dentro/],
    ["a new file next to ignored ones", (r: any) => r.write("newpkg/new.ts", "x\n"), /no le tocaban: newpkg\/new\.ts$/],
    ["the file a folder's rule lets in", (r: any) => (tidy(r), r.write("cache/keep.ts", "x\n")), /no le tocaban: cache\/keep\.ts$/],
    ["a repo in the folder a rule lets in", (r: any) => (r.write("cache/app/x.ts", "x\n"), r.g("init", "-q", "cache/app")), /repositorio dentro/],
    ["an empty folder where a file was", (r: any) => (fs.rmSync(path.join(r.dir, "src/b.ts")), fs.mkdirSync(path.join(r.dir, "src/b.ts"))), /por una carpeta: src\/b\.ts/],
    ["the index thrown away", (r: any) => (r.write("src/other.ts", "export const o = 2;\n"), fs.rmSync(path.join(r.dir, ".git/index"))), /no le tocaban: src\/other\.ts$/],
    ["the branch deleted under it", (r: any) => r.g("update-ref", "-d", "refs/heads/feat/x"), /movió la rama/],
    ["a merge left half way", (r: any) => (tidy(r), r.write("src/other.ts", "export const o = 2;\n"), r.openMerge()), /no le tocaban/],
    ["a half-done job", (r: any) => (tidy(r), { outcome: "failed", reason: "timeout" }), /no terminó/],
  ])("%s undoes it whole", async (_n, act, why) => {
    const r = repo();
    // Ignored files that were already there: in no tree, so nothing could bring them back.
    const ignored = [".env", "ignored/deep/a.txt", "newpkg/ignored/dep.js", "cache/old.bin"];
    for (const p of ignored) r.write(p, "mine\n");
    const t = start(r, (x) => { const v = act(x); return v?.outcome ? v : undefined; });
    const out = await t.go();
    expect(out.limpieza).toMatchObject({ estado: "descartada", archivos: [] });
    expect(out.limpieza.motivo).toMatch(why as RegExp);
    expect(r.read("src/a.ts")).toBe(DIRTY);
    expect(r.g("rev-parse", "HEAD^")).toBe(r.baseSha);
    expect([r.g("branch", "--show-current"), r.g("status", "--porcelain")]).toEqual(["feat/x", ""]);
    expect(r.g("diff", "--name-only", r.baseSha, "HEAD").split("\n").sort()).toEqual(["src/a.test.ts", "src/a.ts", "src/b.ts"]);
    expect(t.art("changes.patch")).toContain("now we add b");
    for (const p of ignored) expect(r.read(p)).toBe("mine\n");
    for (const p of ["src/.git", "fake/deep/.git", "newpkg/.git", "newpkg/new.ts", "cache/keep.ts", "cache/app/.git", "nested/.git", ".git/MERGE_HEAD"]) expect(fs.existsSync(path.join(r.dir, p))).toBe(false);
    expect(r.g("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length).toBe(2);
  });

  test.each([
    ["removes a file the Taller had staged", (r: any) => fs.rmSync(path.join(r.dir, "src/b.ts")), ["src/a.test.ts", "src/a.ts"]],
    ["takes one back to its base", (r: any) => r.write("src/a.ts", BASE), ["src/a.test.ts", "src/b.ts"]],
    ["edits an old one and a new one", (r: any) => (tidy(r), r.write("src/b.ts", "export const z = 1;\n")), ["src/a.test.ts", "src/a.ts", "src/b.ts"]],
    // Its lines would count as growth, and the file would go out in the PR.
    ["forces an ignored file into the index", (r: any) => (tidy(r), r.write(".env", "S=1\n".repeat(50)), r.g("add", "-f", ".env")), ["src/a.test.ts", "src/a.ts", "src/b.ts"]],
  ])("a cleanup that %s is published as it is", async (_n, act, files) => {
    for (const staged of [true, false]) {
      const r = repo();
      r.write(".env", "S=1\n".repeat(50));
      if (staged) r.g("add", "-A");
      const out = await start(r, (x) => void act(x)).go();
      expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "aplicada" } });
      expect(r.g("diff", "--name-only", r.baseSha, "HEAD").split("\n").sort()).toEqual(files);
      expect(r.g("status", "--porcelain")).toBe("");
    }
  });

  test("a merge left open by a cleanup that stays does not reach the PR", async () => {
    const r = repo();
    const out = await start(r, (x) => void (tidy(x), x.openMerge())).go();
    expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "aplicada" } });
    expect(r.g("rev-parse", "HEAD^@")).toBe(r.baseSha);
  });

  test("a check that fails with it in undoes it, and the change gets its own checks", async () => {
    const r = repo({ riskRules: [{ match: ["src/**"], structuredChecks: [NEEDS_COMMENT] }] });
    const t = start(r, tidy);
    const out = await t.go();
    expect(out).toMatchObject({ status: "committed_local", checks: { ok: true }, limpieza: { estado: "deshecha", archivos: [] } });
    expect(out.limpieza.motivo).toContain("needs");
    // Said in the event too: T3 cuts long results and the page rebuilds them from here.
    const ev = fs.readFileSync(path.join(process.env.T3_HOME!, "factory-runs/root1/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.event === "validation.checks");
    expect(ev.sinLimpieza).toContain("needs");
    // The diff was taken several times, all of them of one pass.
    expect(() => t.art("a1-diff.json")).toThrow();
    expect(r.g("show", "HEAD:src/a.ts")).toBe(DIRTY.trim());
    // What the publisher and the report see is the diff without it.
    expect(t.art("changes.patch")).toContain("now we add b");
    expect(JSON.parse(t.art("diff.json")).fingerprint).toBe(out.diff.fingerprint);
  });

  test("a merge it left open does not go back to the Taller either", async () => {
    const r = repo({ riskRules: [{ match: ["src/**"], structuredChecks: [{ label: "red", bin: "node", args: ["-e", "process.exit(1)"] }] }] });
    const out = await start(r, (x) => void x.openMerge()).go();
    expect(out).toMatchObject({ status: "checks_failed", limpieza: { estado: "sin_cambios" } });
    expect(fs.existsSync(path.join(r.dir, ".git/MERGE_HEAD"))).toBe(false);
  });

  test("a check that fails either way goes back to the Taller on the Taller's own files", async () => {
    const r = repo({ riskRules: [{ match: ["src/**"], structuredChecks: [{ label: "red", bin: "node", args: ["-e", "process.exit(1)"] }] }] });
    const before = treeOf(r.dir);
    const out = await start(r, tidy).go();
    expect(out).toMatchObject({ status: "checks_failed", arreglar: { command: "red" }, limpieza: { estado: "deshecha" } });
    expect(treeOf(r.dir)).toBe(before);
    expect(out.fingerprintAfter).toBe(out.diff.fingerprint);
    // The next pass does not clean: the report still tells what happened, from the file.
    const f = writeFinalReport({ rootRunId: "root1", estado: "ci_passed", validation: { ...out, limpieza: undefined } });
    expect(f.limpieza).toEqual({ estado: "deshecha", motivo: "con ella fallaba `red`", archivos: [], resumen: "quité un comentario" });
    // A round back does not clean either; an iteration with its own file tells its own.
    const second = () => writeFinalReport({ rootRunId: "root1", iteration: 2, estado: "ci_passed" }).limpieza.estado;
    expect(second()).toBe("deshecha");
    writeArtifact("root1", "iter-2/limpieza.json", { estado: "sin_cambios", motivo: null, archivos: [], resumen: null });
    expect(second()).toBe("sin_cambios");
  });

  test("dying half way through undoing it ends the same", async () => {
    const r = repo({ riskRules: [{ match: ["src/**"], structuredChecks: [NEEDS_COMMENT] }] });
    const journal = new Map<string, any>();
    const first = start(r, tidy, {}, journal);
    await first.go();
    // Back to the moment before the checks step was written down, with the cleanup half undone.
    r.g("reset", "-q", "--soft", r.baseSha);
    r.g("reset", "-q");
    for (const k of ["checks", "fingerprint-after", "draft-pr"]) journal.delete(k);
    r.write("src/a.ts", CLEAN);
    const again = start(r, () => { throw new Error("the agent must not run again"); }, {}, journal);
    const out = await again.go();
    expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "deshecha" } });
    expect(r.g("show", "HEAD:src/a.ts")).toBe(DIRTY.trim());
  });

  test("nothing to trim, or only staged, leaves everything as it was", async () => {
    const r = repo();
    const t = start(r, (x) => void x.g("add", "src/a.test.ts"));
    const index = r.g("write-tree");
    const out = await t.go();
    // The fingerprint counts the index too: the Taller's, not the one it left.
    expect(t.journal.get("preparar-limpieza").foto.indice).toBe(index);
    expect(t.journal.get("aplicar-limpieza").diff.fingerprint).toBe(t.journal.get("verify-diff").fingerprint);
    expect(out.limpieza).toMatchObject({ estado: "sin_cambios", archivos: [] });
  });

  test("dying while it is being thrown away does not forget why", async () => {
    const r = repo();
    const journal = new Map<string, any>();
    await start(r, (x) => x.write("src/other.ts", "export const o = 2;\n"), {}, journal).go();
    // The worktree is already back; only the step was not written down.
    r.g("reset", "-q", "--soft", r.baseSha);
    r.g("reset", "-q");
    for (const k of ["aplicar-limpieza", "checks", "fingerprint-after", "draft-pr"]) journal.delete(k);
    const out = await start(r, () => { throw new Error("no"); }, {}, journal).go();
    expect(out.limpieza).toMatchObject({ estado: "descartada", motivo: expect.stringContaining("src/other.ts") });
  });

  test("a check that hangs pauses the run without it, and resuming goes on from the Taller's files", async () => {
    const hang = { label: "hang", bin: "node", args: ["-e", "if (!require('fs').readFileSync('src/a.ts','utf8').includes('// now')) setInterval(() => {}, 1000)"], timeoutMs: 700 };
    const r = repo({ riskRules: [{ match: ["src/**"], structuredChecks: [hang] }] });
    const journal = new Map<string, any>();
    const before = treeOf(r.dir);
    // The check hangs for 0.7 s and the clock says over half an hour: that is what tells "hung" from "red".
    const real = Date.now;
    const t0 = real();
    Date.now = () => t0 + (real() - t0) * 10000;
    try {
      await expect(start(r, tidy, {}, journal).go()).rejects.toThrow(/agotó su tiempo/);
    } finally {
      Date.now = real;
    }
    expect(treeOf(r.dir)).toBe(before);
    const out = await start(r, () => { throw new Error("no"); }, {}, journal).go();
    expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "deshecha", motivo: "con ella fallaba `hang`" } });
  });

  test("in a linked worktree, as the Taller's always is", async () => {
    const r = repo();
    r.g("stash", "-q", "-u");
    r.g("checkout", "-q", "-b", "main");
    r.g("branch", "-q", "-D", "feat/x");
    const wt = path.join(tmp("t3f-wt-"), "w");
    r.g("worktree", "add", "-q", "-b", "feat/x", wt);
    execFileSync("git", ["stash", "pop", "-q"], { cwd: wt });
    const g = (...a: string[]) => execFileSync("git", a, { cwd: wt, stdio: "pipe" }).toString().trim();
    const linked = { ...r, dir: wt, g, write: (rel: string, text: string) => fs.writeFileSync(path.join(wt, rel), text) };
    const out = await start(linked, (x) => void (tidy(x), x.g("checkout", "-q", "-b", "mine"))).go();
    expect(out).toMatchObject({ status: "committed_local", limpieza: { estado: "descartada", motivo: "cambió de rama" } });
    expect([g("branch", "--show-current"), g("show", "HEAD:src/a.ts")]).toEqual(["feat/x", DIRTY.trim()]);
  });

  test("not on a small change, on a fix, or without the policy", async () => {
    const small = start(repo({ cleanup: { model: MODEL, minLines: 50 } }), tidy);
    expect((await small.go()).limpieza).toMatchObject({ estado: "omitida" });
    expect(small.briefs).toEqual([]);
    const fix = start(repo(), tidy, { attempt: 2 });
    expect("limpieza" in (await fix.go())).toBe(false);
    expect(fix.ran).not.toContain("preparar-limpieza");
    // Nothing before it: no copy of a first pass. After one, its diff is kept, and a replay does not replace it.
    expect(() => fix.art("a1-changes.patch")).toThrow();
    const two = repo({ cleanup: undefined, riskRules: [{ match: ["src/**"], structuredChecks: [{ label: "b", bin: "node", args: ["-e", "process.exit(require('fs').readFileSync('src/b.ts','utf8').includes('SECOND') ? 0 : 1)"] }] }] });
    const pass1 = start(two, tidy);
    expect((await pass1.go()).status).toBe("checks_failed");
    const seen = pass1.art("changes.patch");
    expect(() => pass1.art("a1-changes.patch")).toThrow();
    two.write("src/b.ts", "// SECOND\nexport const z = 1;\n");
    for (let i = 0; i < 2; i++) await start(two, tidy, { attempt: 2, pr: undefined }).go();
    expect(pass1.art("a1-changes.patch")).toBe(seen);
    expect(JSON.parse(pass1.art("a1-diff.json")).ok).toBe(true);
    expect(pass1.art("changes.patch")).toContain("SECOND");
    const off = start(repo({ cleanup: undefined }), tidy);
    expect("limpieza" in (await off.go())).toBe(false);
    expect(off.ran.filter((n) => /limpieza|cleanup/.test(n))).toEqual([]);
    // The round after the review: a commit on top of the published one.
    const r = repo();
    r.g("add", "-A");
    r.g("commit", "-qm", "published");
    r.write("src/a.ts", `${DIRTY}export const d = 4;\n`);
    const round = start(r, tidy, { diffBase: r.baseSha, expectedHead: r.g("rev-parse", "HEAD") });
    await round.go();
    expect(round.briefs).toEqual([]);
  });

  test("files a judge approved for an exact edit, prose and deleted files are not its business", () => {
    const r = repo();
    fs.rmSync(path.join(r.dir, "src/other.ts"));
    const pol = { scopeExpansions: [{ path: "src/b.ts" }] };
    expect(cleanableFiles(r.dir, ["src/a.ts", "src/b.ts", "src/other.ts", "README.md", "src/__tests__/x.ts", "data.json"], pol)).toEqual(["src/a.ts"]);
    // Tests in any language, and what they lean on.
    const tests = ["pkg/a_test.go", "spec/a_spec.rb", "app/AuthTest.kt", "tests/double.ts", "src/testing/fake.ts", "lib/test_a.rb", "x/__mocks__/y.ts", "Sources/Fixtures/a.swift", "src/conftest.py"];
    const code = ["src/latest.ts", "src/contest/a.ts", "src/attest.go", "src/Latest.kt"];
    for (const p of [...tests, ...code]) r.write(p, "x\n");
    expect(cleanableFiles(r.dir, [...tests, ...code], {})).toEqual(code);
  });
});

describe("the photo", () => {
  test("lists each ignored file or folder once, and not the folders that only hold them", () => {
    const r = repo();
    for (const p of [".env", "ignored/deep/a.txt", "a/b/c/.env", "a/b/ignored/x", "cache/old.bin"]) r.write(p, "x\n");
    expect(photoOf(r.dir).ignorados.toSorted()).toEqual([".env", "a/b/c/.env", "a/b/ignored/", "cache/old.bin", "ignored/"]);
  });
  test("what is inside a submodule is the submodule's", () => {
    const r = repo();
    r.write("lib/.git", "gitdir: /x\n");
    r.write("lib/deep/.git", "gitdir: /x\n");
    expect(photoOf(r.dir).repos).toEqual(["lib/.git"]);
  });
  test("an edit with the size and the date the index knows is still seen", () => {
    const r = repo();
    r.g("config", "core.trustctime", "false");
    const file = path.join(r.dir, "src/other.ts");
    const when = Math.floor(Date.now() / 1000) - 100;
    fs.utimesSync(file, when, when);
    r.g("add", "src/other.ts");
    r.write("src/other.ts", "export const o = 8;\n");
    fs.utimesSync(file, when, when);
    fs.utimesSync(path.join(r.dir, ".git/index"), when, when);
    for (const from of [undefined, r.g("rev-parse", "HEAD^{tree}")]) expect(r.g("cat-file", "blob", `${treeOf(r.dir, from)}:src/other.ts`)).toBe("export const o = 8;");
  });
  test("a submodule that was there is not the cleanup's, and stays", () => {
    const r = repo();
    const sub = tmp("t3f-sub-");
    const s = (...a: string[]) => execFileSync("git", ["-c", "user.name=n", "-c", "user.email=e", ...a], { cwd: sub, stdio: "pipe" });
    s("init", "-q");
    s("commit", "-q", "--allow-empty", "-m", "x");
    r.g("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/lib");
    const photo = photoOf(r.dir);
    expect(photo.repos).toEqual(["vendor/lib/.git"]);
    tidy(r);
    restorePhoto(r.dir, photo);
    expect(fs.existsSync(path.join(r.dir, "vendor/lib/.git"))).toBe(true);
    expect(r.read("src/a.ts")).toBe(DIRTY);
  });
  test("brings back edits, deletions, new files and the index, and leaves ignored files alone", () => {
    const r = repo();
    r.g("add", "src/b.ts");
    const status = r.g("status", "--porcelain");
    const photo = photoOf(r.dir);
    fs.rmSync(path.join(r.dir, "src/a.ts"));
    r.write("src/b.ts", "x\n");
    r.write("new/deep.ts", "x\n");
    r.write("ignored/keep", "x\n");
    r.g("add", "-A");
    r.openMerge();
    restorePhoto(r.dir, photo);
    expect(fs.existsSync(path.join(r.dir, ".git/MERGE_HEAD"))).toBe(false);
    expect(r.read("src/a.ts")).toBe(DIRTY);
    expect(r.g("status", "--porcelain")).toBe(status);
    expect(fs.existsSync(path.join(r.dir, "new/deep.ts"))).toBe(false);
    expect(fs.existsSync(path.join(r.dir, "ignored/keep"))).toBe(true);
    expect(fs.readdirSync(path.join(r.dir, ".git")).filter((f) => f.startsWith("factory-photo"))).toEqual([]);
  });
  test("an edit of the same size, in the same second as the index, is seen a second later", async () => {
    const r = repo();
    const nextSecond = () => new Promise((done) => setTimeout(done, 1010 - (Date.now() % 1000)));
    await nextSecond();
    r.write("src/other.ts", "export const o = 7;\n");
    r.g("add", "src/other.ts");
    r.write("src/other.ts", "export const o = 8;\n");
    await nextSecond();
    for (const from of [undefined, r.g("write-tree")]) expect(r.g("cat-file", "blob", `${treeOf(r.dir, from)}:src/other.ts`)).toBe("export const o = 8;");
  });
  test("the executable bit and links survive", () => {
    const r = repo();
    fs.chmodSync(path.join(r.dir, "src/b.ts"), 0o755);
    fs.symlinkSync("a.ts", path.join(r.dir, "src/link.ts"));
    const photo = photoOf(r.dir);
    fs.chmodSync(path.join(r.dir, "src/b.ts"), 0o644);
    fs.rmSync(path.join(r.dir, "src/link.ts"));
    restorePhoto(r.dir, photo);
    expect(fs.statSync(path.join(r.dir, "src/b.ts")).mode & 0o111).not.toBe(0);
    expect(fs.readlinkSync(path.join(r.dir, "src/link.ts"))).toBe("a.ts");
  });
});

test("the cleanup policy is validated whole and gets its defaults", () => {
  validatePolicy({ cleanup: { model: MODEL } });
  for (const c of [{}, [], { model: {} }, { model: MODEL, minLines: 0 }, { model: MODEL, timeout: "soon" }, { model: MODEL, x: 1 }]) expect(() => validatePolicy({ cleanup: c as any })).toThrow(/cleanup/);
  expect(repo({ cleanup: { model: MODEL } }).politica.cleanup).toEqual({ model: MODEL, minLines: 30, timeout: "10 minutes" });
});
