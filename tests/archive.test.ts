import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { archiveRun, freezeOnce, freezeRunData, outcomesCliPath } from "../workflows/factory/shared/archive.ts";
import { appendOutcome, forgeObservation, forgeRecordIfChanged, MAX_LOGGED_COMMITS } from "../workflows/factory/shared/outcomes.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { textFindings } from "../workflows/factory/shared/publish-guard.ts";
import { redactSecrets } from "../workflows/factory/shared/telemetry.ts";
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
  test("a cancelled run can kill the child: the signal reaches it", async () => {
    const script = path.join(tmp(), "archive.py");
    fs.writeFileSync(script, "");
    const ac = new AbortController();
    let seen: any = null;
    await freezeRunData("r", { script, signal: ac.signal, run: (_c: string, _a: string[], opts: any, cb: any) => ((seen = opts.signal), cb(null, '{"rootRunId":"r"}', "")) });
    expect(seen).toBe(ac.signal);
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
  test("at close, the freeze is python's and the index runs in another process", async () => {
    const cli = path.join(tmp(), "outcomes.ts");
    fs.writeFileSync(cli, "");
    const calls: any[] = [];
    const freeze = async () => ({ ok: true, summary: { rootRunId: "r", turns: 2 } });
    const run = (cmd: string, args: string[], _o: any, cb: any) => (calls.push([cmd, args]), cb(null, '{"path":"p","runs":4}\n', ""));
    expect(await archiveRun("r", { cli, run, freeze })).toEqual({ frozen: { ok: true, summary: { rootRunId: "r", turns: 2 } }, index: { ok: true, path: "p", runs: 4 } });
    expect(calls).toEqual([["node", ["--experimental-strip-types", cli, "index"]]]);
    // No node on T3's PATH: the run is still frozen, only the index waits for the next sync.
    const noNode = (_c: string, _a: string[], _o: any, cb: any) => cb(Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" }), "", "");
    const res = await archiveRun("r", { cli, run: noNode, freeze });
    expect(res.frozen.ok).toBe(true);
    expect(res.index.ok).toBe(false);
    expect((await archiveRun("r", { cli: path.join(tmp(), "none.ts"), freeze })).frozen.ok).toBe(true);
    // The index process failed after printing a stale line: not a rebuilt index.
    const failed = (_c: string, _a: string[], _o: any, cb: any) => cb(new Error("exit 1"), '{"path":"p","runs":4}\n', "ocupado");
    expect((await archiveRun("r", { cli, run: failed, freeze })).index).toEqual({ ok: false, error: "ocupado" });
    // A cancelled run does not start the index.
    const ac = new AbortController();
    ac.abort();
    calls.length = 0;
    expect((await archiveRun("r", { cli, run, freeze, signal: ac.signal })).index.ok).toBe(false);
    expect(calls).toEqual([]);
  });
  test("the CLI is found from this module, through the install symlink", () => {
    const link = path.join(tmp(), "factory");
    fs.symlinkSync(path.join(import.meta.dir, "..", "workflows", "factory"), link);
    const viaLink = outcomesCliPath(pathToFileURL(path.join(link, "shared", "archive.ts")).href);
    expect(viaLink).toBe(path.join(fs.realpathSync(path.join(import.meta.dir, "..")), "scripts", "outcomes.ts"));
    expect(fs.existsSync(viaLink!)).toBe(true);
  });
  test("outcomes sync freezes every run first (cancelled, crashed or held runs never froze themselves)", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, "factory-runs", "r1"), { recursive: true });
    const res = Bun.spawnSync(["node", "--experimental-strip-types", "scripts/outcomes.ts", "sync"], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, T3_HOME: home, T3CODE_HOME: "" },
    });
    expect(res.stderr.toString()).toContain("[freeze]"); // archive.py ran (and found no T3 database here)
    expect(res.stderr.toString()).toContain("[index]");
  });
  test("outcomes freeze rebuilds the index even when the freeze fails", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, "factory-runs", "r1"), { recursive: true });
    const res = Bun.spawnSync(["node", "--experimental-strip-types", "scripts/outcomes.ts", "freeze", "r1"], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, T3_HOME: home, T3CODE_HOME: "" },
    });
    expect(res.exitCode).toBe(1); // no T3 database here
    const last = res.stdout.toString().trim().split("\n").pop() || "{}";
    expect(JSON.parse(last).index).toMatchObject({ runs: 1 });
    expect(fs.existsSync(path.join(home, "factory-runs", "index.jsonl"))).toBe(true);
  });
});

// The smallest Effect the workflow helpers need: effects are iterable and run in order.
const mk = (run: () => Promise<any>) => {
  const e: any = { run, *[Symbol.iterator]() { return yield e; } };
  return e;
};
const E = {
  gen: (f: any) => mk(async () => {
    const it = f();
    let r = it.next();
    while (!r.done) r = it.next(await r.value.run());
    return r.value;
  }),
  sync: (f: any) => mk(async () => f()),
  promise: (f: any) => mk(() => f(new AbortController().signal)),
};

describe("a freeze inside a workflow runs once", () => {
  test("a success is not repeated on replay; a failure is retried", async () => {
    const runsRoot = tmp();
    const prev = process.env.T3_HOME;
    process.env.T3_HOME = runsRoot.replace(/\/factory-runs$/, "");
    process.env.T3CODE_HOME = "";
    try {
      fs.mkdirSync(path.join(runsRoot, "factory-runs", "r"), { recursive: true });
      let calls = 0;
      let result: any = { ok: false, error: "busy" };
      const archive = async (signal: AbortSignal) => {
        calls++;
        expect(signal).toBeInstanceOf(AbortSignal);
        return result;
      };
      const step = () => freezeOnce(E, { rootRunId: "r", key: "run1:archived", event: "x.archived", archive }).run();
      await step();
      result = { ok: true, summary: { turns: 1 } };
      await step();
      await step();
      expect(calls).toBe(2);
      const events = fs.readFileSync(path.join(runsRoot, "factory-runs", "r", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(events.map((e) => e.event)).toEqual(["x.archived.failed", "x.archived"]);
      expect(events[1]).toMatchObject({ eventKey: "run1:archived", frozen: { turns: 1 } });
    } finally {
      if (prev === undefined) delete process.env.T3_HOME;
      else process.env.T3_HOME = prev;
    }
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
        ...buildFinalReport({
          rootRunId: "b",
          iteration: 2,
          estado: "ci_passed",
          preflight: { politica: { approvalRules: [], taskId: "t-2" } },
          validation: { diff: { ok: true, changedPaths: ["a", "b"] }, ci: { verdict: "passing", rounds: 2, commitSha: "c" }, publish: { prNumber: 7, prUrl: "https://github.com/o/r/pull/7", commitSha: "c" } },
        }),
        startedAt: "2026-12-20T10:00:00Z",
      },
      "artifacts/metrics.json": { frozenAt: "f", totals: { usageStatus: "complete", turns: 4, inputTokens: 1000, outputTokens: 50, byModel: { m: { turns: 4 } } } },
    });
    run(runsRoot, "z", { "manifest.json": { startedAt: "2026-12-19T10:00:00Z", taskId: "t-1" } });
    fs.writeFileSync(path.join(runsRoot, "index.jsonl"), "old\n");
    appendOutcome("b", { kind: "forge", actor: "forge", prNumber: 7, disposition: "open" }, runsRoot);
    appendOutcome("b", { kind: "forge", actor: "forge", prNumber: 7, disposition: "merged_as_is", extraCommitsAfterFactory: 0 }, runsRoot);
    appendOutcome("b", { kind: "decision", actor: "supervisor", decision: "approve" }, runsRoot);
    // An earlier iteration's PR changes later: the row's forge fields stay about the row's PR.
    appendOutcome("b", { kind: "forge", actor: "forge", prNumber: 5, disposition: "closed_unmerged" }, runsRoot);
    fs.writeFileSync(path.join(runsRoot, "b", "artifacts", "final.json"), JSON.stringify({ iteration: 1, estado: "stopped", pr: { number: 5 } }));
    const rows = buildRunsIndex(runsRoot);
    expect(rows.map((r) => r.rootRunId)).toEqual(["z", "m", "b"]);
    expect(rows[0]).toMatchObject({ ticketId: "t-1", iterations: 0, estado: null, listoParaMerge: null, turns: null });
    expect(rows[2]).toMatchObject({
      ticketId: "t-2", iterations: 2, estado: "ci_passed", listoParaMerge: true, bloqueosMerge: 0, changedFiles: 2,
      prNumber: 7, ciVerdict: "passing", ciRounds: 2, turns: 4, inputTokens: 1000, usageStatus: "complete",
      forgeDisposition: "merged_as_is", decisions: 1, lastDecision: { actor: "supervisor", decision: "approve" },
    });
    expect(rows[2].prs).toEqual([{ number: 5, disposition: "closed_unmerged", revertedBy: null, linked: false }, { number: 7, disposition: "merged_as_is", revertedBy: null, linked: false }]);
    // A row whose last iteration opened no PR has no forge fields.
    expect(rows[1]).toMatchObject({ prNumber: null, forgeDisposition: null, prs: [] });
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
  test("two rebuilds of the index take turns", () => {
    const runsRoot = tmp();
    fs.mkdirSync(path.join(runsRoot, "r1"));
    fs.writeFileSync(path.join(runsRoot, "index.lock"), JSON.stringify({ pid: process.pid, token: "other" }));
    expect(() => writeRunsIndex(runsRoot, { attempts: 2 })).toThrow(/ocupado/);
    fs.rmSync(path.join(runsRoot, "index.lock"));
    expect(writeRunsIndex(runsRoot).runs).toBe(1);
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
  test("a record from before commits were logged gets them once", () => {
    const meta = { iteration: 1, prNumber: 12, factoryCommitSha: F };
    const commits = [{ sha: F, parents: ["p"] }, { sha: "c1", parents: [F], author: "ana" }];
    const obs = forgeObservation({ state: "MERGED", headRefOid: "c1", url: "u" }, F, commits);
    const old = { kind: "forge", ...meta, ...obs, revertedBy: null, commitsAfterFactory: undefined };
    const rec = forgeRecordIfChanged([old], obs, meta);
    expect(rec?.commitsAfterFactory).toHaveLength(1);
    expect(forgeRecordIfChanged([old, rec], obs, meta)).toBeNull();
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
  test("the worker's turns are frozen right after the workshop, before checks and CI", () => {
    const src = read("workflows/factory.ts");
    const freeze = src.indexOf("archived:implementation");
    expect(freeze).toBeGreaterThan(src.indexOf('stopWith("implementation"'));
    expect(freeze).toBeLessThan(src.indexOf('runStage("validation"'));
    // The fix round's worker is frozen too, before its own checks.
    const fixFreeze = src.indexOf('key: `${run.id}:archived:implementation-fix`');
    expect(fixFreeze).toBeGreaterThan(src.indexOf('"implementation-fix"'));
    expect(fixFreeze).toBeLessThan(src.indexOf('runStage("validation-fix"'));
  });
  test("the Tech Lead's turns are frozen before waiting for the human review", () => {
    const src = read("workflows/factory/stages/preflight/workflow.ts");
    const freeze = src.indexOf("preflight.archived");
    expect(freeze).toBeGreaterThan(src.indexOf("adviseBlockers(payload"));
    expect(freeze).toBeLessThan(src.indexOf("humanReview(bloqueantes)"));
  });
});

describe("secret patterns stay linear on long outputs", () => {
  test("the URL-with-password pattern does not rescan every letter", () => {
    for (const text of ["a".repeat(300000), `${"word".repeat(40)} `.repeat(2000)]) {
      const t0 = Date.now();
      redactSecrets(text);
      textFindings(text);
      expect(Date.now() - t0).toBeLessThan(500);
    }
    expect(redactSecrets("see xhttps://me:pw@host")).toBe("see xhttps://me:[REDACTED]@host");
    expect(textFindings("see xhttps://me:secret@host").length).toBeGreaterThan(0);
  });
});
