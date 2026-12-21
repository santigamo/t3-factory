import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveRun, freezeRunData } from "../workflows/factory/shared/archive.ts";
import { appendOutcome, forgeObservation, MAX_LOGGED_COMMITS } from "../workflows/factory/shared/outcomes.ts";
import { buildRunsIndex, writeRunsIndex } from "../workflows/factory/shared/runs-index.ts";

const dirs: string[] = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "factory-archive-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// The freezing itself is Python (it reuses the UI's metrics code): run its tests here too.
test("archive.py (python unittest)", () => {
  const res = Bun.spawnSync(["python3", "-I", "tests/archive_test.py"], { cwd: `${import.meta.dir}/..` });
  const out = res.stderr.toString() + res.stdout.toString();
  if (res.exitCode !== 0) console.error(out);
  expect(res.exitCode).toBe(0);
});

describe("freezing never fails the run", () => {
  const fakeRun = (err: any, stdout: string, stderr = "") => (_cmd: string, _args: string[], _opts: any, cb: any) => cb(err, stdout, stderr);
  test("reads the summary from the last line", async () => {
    const script = path.join(tmp(), "archive.py");
    fs.writeFileSync(script, "");
    const calls: any[] = [];
    const run = (cmd: string, args: string[], opts: any, cb: any) => {
      calls.push([cmd, args]);
      cb(null, 'noise\n{"rootRunId":"r","turns":3}\n', "");
    };
    expect(await freezeRunData("r", { script, run })).toEqual({ ok: true, summary: { rootRunId: "r", turns: 3 } });
    expect(calls[0]).toEqual(["python3", [script, "freeze", "r"]]);
  });
  test("a missing script, a crash, an error line or a throw are reported, not raised", async () => {
    expect((await freezeRunData("r", { script: path.join(tmp(), "nope.py") })).ok).toBe(false);
    const script = path.join(tmp(), "archive.py");
    fs.writeFileSync(script, "");
    expect(await freezeRunData("r", { script, run: fakeRun(new Error("timeout"), "", "boom") })).toEqual({ ok: false, error: "boom" });
    expect(await freezeRunData("r", { script, run: fakeRun(null, '{"rootRunId":"r","error":"rootRunId inválido"}\n') })).toEqual({ ok: false, error: "rootRunId inválido" });
    expect((await freezeRunData("r", { script, run: fakeRun(null, "not json") })).ok).toBe(false);
    const throwing = () => {
      throw new Error("spawn failed");
    };
    expect(await freezeRunData("r", { script, run: throwing as any })).toEqual({ ok: false, error: "spawn failed" });
  });
  test("the index is rebuilt even when the freeze failed", async () => {
    const runsRoot = tmp();
    fs.mkdirSync(path.join(runsRoot, "r1"));
    const res = await archiveRun("r1", { script: path.join(runsRoot, "missing.py"), runsRoot });
    expect(res.frozen.ok).toBe(false);
    expect(res.index).toMatchObject({ ok: true, runs: 1 });
    expect(fs.existsSync(path.join(runsRoot, "index.jsonl"))).toBe(true);
  });
});

describe("global run index", () => {
  function run(runsRoot: string, id: string, files: Record<string, any>) {
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(runsRoot, id, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
    }
  }
  test("one row per run, from its own files, oldest first (not by folder name)", () => {
    const runsRoot = tmp();
    // Created m, b, z; started z, m, b: neither name nor creation order (either way) is the date order.
    run(runsRoot, "m", { "manifest.json": { startedAt: "2026-12-19T12:00:00Z" } });
    run(runsRoot, "b", {
      "manifest.json": { startedAt: "2026-12-20T10:00:00Z", project: "/p", taskId: "t-2" },
      "artifacts/final.json": { iteration: 1, estado: "stopped", stopStage: "preflight", listoParaMerge: false, bloqueosMerge: ["x"], startedAt: "2026-12-20T10:00:00Z" },
      "artifacts/iter-2/final.json": {
        iteration: 2, estado: "ci_passed", listoParaMerge: true, bloqueosMerge: [], startedAt: "2026-12-20T10:00:00Z",
        ticketId: "t-2", pr: { number: 7, url: "https://github.com/o/r/pull/7" }, ci: { verdict: "passing", rounds: 2 }, changedPaths: ["a", "b"],
      },
      "artifacts/metrics.json": { frozenAt: "f", totals: { usageStatus: "complete", turns: 4, inputTokens: 1000, outputTokens: 50, byModel: { m: { turns: 4 } } } },
    });
    run(runsRoot, "z", { "manifest.json": { startedAt: "2026-12-19T10:00:00Z", taskId: "t-1" } });
    fs.writeFileSync(path.join(runsRoot, "index.jsonl"), "old\n");
    appendOutcome("b", { kind: "forge", actor: "forge", prNumber: 7, disposition: "open" }, runsRoot);
    appendOutcome("b", { kind: "forge", actor: "forge", prNumber: 7, disposition: "merged_as_is", extraCommitsAfterFactory: 0 }, runsRoot);
    appendOutcome("b", { kind: "decision", actor: "supervisor", decision: "approve" }, runsRoot);
    const rows = buildRunsIndex(runsRoot);
    expect(rows.map((r) => r.rootRunId)).toEqual(["z", "m", "b"]);
    expect(rows[0]).toMatchObject({ ticketId: "t-1", iterations: 0, estado: null, listoParaMerge: null, turns: null });
    expect(rows[2]).toMatchObject({
      ticketId: "t-2", iterations: 2, estado: "ci_passed", listoParaMerge: true, bloqueosMerge: 0, changedFiles: 2,
      prNumber: 7, ciVerdict: "passing", ciRounds: 2, turns: 4, inputTokens: 1000, usageStatus: "complete",
      forgeDisposition: "merged_as_is", decisions: 1, lastDecision: { actor: "supervisor", decision: "approve" },
    });
    const written = writeRunsIndex(runsRoot);
    expect(written.runs).toBe(3);
    const lines = fs.readFileSync(path.join(runsRoot, "index.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((r) => r.rootRunId)).toEqual(["z", "m", "b"]);
    expect(fs.readdirSync(runsRoot).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
  test("sorted by start date whatever order the filesystem lists the folders in", () => {
    const runsRoot = tmp();
    for (const id of ["r1", "r2", "r3", "r4"]) fs.mkdirSync(path.join(runsRoot, id));
    // The filesystem's own order (hash order on APFS), dated backwards: sorting must reverse it.
    const listed = fs.readdirSync(runsRoot);
    listed.forEach((id, i) => run(runsRoot, id, { "manifest.json": { startedAt: `2026-12-2${9 - i}T00:00:00Z` } }));
    expect(buildRunsIndex(runsRoot).map((r) => r.rootRunId)).toEqual([...listed].reverse());
  });
  test("no runs folder, no index", () => {
    expect(writeRunsIndex(path.join(tmp(), "missing"))).toEqual({ path: null, runs: 0 });
  });
});

describe("commits added to the PR after the factory", () => {
  const F = "f".repeat(40);
  const pr = { state: "MERGED", headRefOid: "c2", url: "u" };
  test("are logged with who, when and what", () => {
    const commits = [
      { sha: F, parents: ["p"] },
      { sha: "c1", parents: [F], author: "ana", committedAt: "2026-12-21T10:00:00Z", subject: "fix: typo" },
      { sha: "c2", parents: ["c1", "base"], author: "bob", committedAt: "2026-12-21T11:00:00Z", subject: "x".repeat(300) },
    ];
    const obs = forgeObservation(pr, F, commits);
    expect(obs.commitsAfterFactory.map((c: any) => [c.sha, c.author, c.parents.length])).toEqual([["c1", "ana", 1], ["c2", "bob", 2]]);
    expect(obs.commitsAfterFactory[0]).toMatchObject({ committedAt: "2026-12-21T10:00:00Z", subject: "fix: typo" });
    expect(obs.commitsAfterFactory[1].subject).toHaveLength(200);
    expect(forgeObservation({ ...pr, headRefOid: F }, F, [commits[0]]).commitsAfterFactory).toEqual([]);
  });
  test("a force-push logs the whole PR, capped", () => {
    const many = Array.from({ length: MAX_LOGGED_COMMITS + 20 }, (_, i) => ({ sha: `s${i}`, parents: ["p"] }));
    const obs = forgeObservation(pr, F, many);
    expect(obs.factoryCommitInPr).toBe(false);
    expect(obs.commitsAfterFactory).toHaveLength(MAX_LOGGED_COMMITS);
    expect(obs.extraCommitsAfterFactory).toBe(MAX_LOGGED_COMMITS + 20);
  });
});

describe("the factory freezes at every exit and before a person's wait", () => {
  const read = (rel: string) => fs.readFileSync(path.join(import.meta.dir, "..", rel), "utf8");
  test("stopped and completed runs are archived after their final report", () => {
    const src = read("workflows/factory.ts");
    const stop = src.slice(src.indexOf("const stopWith"), src.indexOf("return yield* T3.stop(reason)"));
    expect(stop.indexOf("writeFinalReport(")).toBeGreaterThan(-1);
    expect(stop.indexOf("archiveAtClose(")).toBeGreaterThan(stop.indexOf("writeFinalReport("));
    const done = src.slice(src.indexOf("const final = yield*"), src.lastIndexOf("return {"));
    expect(done.indexOf("archiveAtClose(")).toBeGreaterThan(done.indexOf("writeFinalReport("));
  });
  test("the Tech Lead's turns are frozen before waiting for the human review", () => {
    const src = read("workflows/factory/stages/preflight/workflow.ts");
    const freeze = src.indexOf("freezeRunData(rootRunId)");
    expect(freeze).toBeGreaterThan(src.indexOf("adviseBlockers(payload"));
    expect(freeze).toBeLessThan(src.indexOf("humanReview(bloqueantes)"));
  });
});
