import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validateCheckWrapper } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { checksFixFinding, classifyFailure, failureOf, failureText, keepNegativeTest, mentionsChange, runChecks, wrapperFor } from "../workflows/factory/stages/validation/checks.ts";
import { pauseReason, writeChecksSummary } from "../workflows/factory/stages/validation/workflow.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { artifactLabel, checkLogPath, latestChildByStage } from "../apps/factory-ui/src/lib/runDetail.js";
import { effectiveStatus } from "../apps/factory-ui/src/lib/format.js";
import { buildListModel, statusLine } from "../apps/factory-ui/src/lib/runList.js";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const BIN = process.execPath;

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-rec-"));
  // A check that fails the first time it runs and passes after (a flaky test).
  fs.writeFileSync(path.join(dir, "flaky.js"), "const fs=require('fs');if(!fs.existsSync('.ran')){fs.writeFileSync('.ran','1');console.log('timeout in services/reader/x.test.ts');process.exit(1)}");
  fs.writeFileSync(path.join(dir, "always.js"), "console.error('FAIL services/reader/slow.test.ts > took too long');process.exit(1)");
  fs.writeFileSync(path.join(dir, "mine.js"), "console.error('apps/web/src/forecast/engine/curve.ts:12 error TS2322');process.exit(2)");
  fs.writeFileSync(path.join(dir, "ok.js"), "process.exit(0)");
  // Wrapper: exits 75 (lock not released) when asked, otherwise runs the check it wraps.
  fs.writeFileSync(
    path.join(dir, "wrap.js"),
    "const {spawnSync}=require('child_process');if(process.env.WRAP_INFRA){process.exit(75)}console.log('via-wrapper '+process.argv.slice(2).join(' '));const r=spawnSync(process.argv[2],process.argv.slice(3),{stdio:'inherit'});process.exit(r.status??1)",
  );
  return dir;
}
const sc = (label: string, script: string, extra = {}) => ({ label, bin: BIN, args: [script], ...extra });

describe("checkWrapper policy", () => {
  test("argv must be an absolute non-shell program; codes and timeout bounded", () => {
    expect(() => validateCheckWrapper({ argv: ["/opt/locks/remote-check.sh"], infraExitCodes: [75, 124] }, "p")).not.toThrow();
    expect(() => validateCheckWrapper({ argv: ["remote-check.sh"] }, "p")).toThrow("ruta absoluta");
    expect(() => validateCheckWrapper({ argv: ["/bin/bash", "-c"] }, "p")).toThrow("shell");
    expect(() => validateCheckWrapper({ argv: [] }, "p")).toThrow("argv");
    expect(() => validateCheckWrapper({ argv: ["/x"], infraExitCodes: [0] }, "p")).toThrow("infraExitCodes");
    expect(() => validateCheckWrapper({ argv: ["/x"], timeoutMs: 10 }, "p")).toThrow("timeoutMs");
    expect(() => validateCheckWrapper({ argv: ["/x"], extra: 1 }, "p")).toThrow('"extra"');
  });

  test("carried from the repo policy to the applied one, which the checks receive", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-wrap-"));
    fs.mkdirSync(path.join(dir, ".t3"));
    const checkWrapper = { argv: ["/opt/remote-check.sh"], commands: ["pnpm run check"], infraExitCodes: [75, 124] };
    fs.writeFileSync(path.join(dir, ".t3", "factory.policy.json"), JSON.stringify({ defaultChecks: ["bun test"], checkWrapper }));
    expect(applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" }).checkWrapper).toEqual(checkWrapper);
    expect(read("workflows/factory/shared/schemas.ts")).toContain("checkWrapper: Schema.optional(");
  });

  test("wraps the listed checks, or by default the full check only", () => {
    const w = { argv: ["/w"] };
    expect(wrapperFor({ checkWrapper: w, fullCheck: "pnpm run check" }, "pnpm run check")).toBe(w);
    expect(wrapperFor({ checkWrapper: w, fullCheck: "pnpm run check" }, "pnpm run check:fast")).toBeNull();
    expect(wrapperFor({ checkWrapper: { ...w, commands: ["pnpm run check:fast"] }, fullCheck: "pnpm run check" }, "pnpm run check:fast")).not.toBeNull();
    expect(wrapperFor({ fullCheck: "pnpm run check" }, "pnpm run check")).toBeNull();
  });
});

describe("classifying a failed check", () => {
  test("output naming a changed file is the change's; a bare common name is not enough", () => {
    expect(mentionsChange("error in apps/web/src/a/curve.ts:3", ["apps/web/src/a/curve.ts"])).toBe(true);
    expect(mentionsChange("FAIL curve.test.ts", ["apps/web/src/a/curve.test.ts"])).toBe(true);
    expect(mentionsChange("index.ts broke", ["src/index.ts"])).toBe(false);
  });

  test("infra codes and spawn errors are infrastructure; timeouts are never pinned on the change", () => {
    const base = { stdoutFull: "", stderrFull: "", timedOut: false };
    expect(classifyFailure({ ...base, exitCode: 75 }, { infraExitCodes: [75, 124] })).toBe("infra");
    expect(classifyFailure({ ...base, exitCode: null, spawnError: true })).toBe("infra");
    expect(classifyFailure({ ...base, exitCode: 1, stderrFull: "x/curve.ts fail" }, { changedPaths: ["x/curve.ts"] })).toBe("change");
    expect(classifyFailure({ ...base, exitCode: null, timedOut: true, stderrFull: "x/curve.ts" }, { changedPaths: ["x/curve.ts"] })).toBe("outside");
    expect(classifyFailure({ ...base, exitCode: 75 }, { infraExitCodes: [] })).toBe("outside");
  });
});

describe("runChecks recovers what is not the change's fault", () => {
  test("a check that fails outside the change is retried once and passes as flaky, with both logs", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("flaky", "flaky.js")] }, { changedPaths: ["apps/web/a.ts"] });
    expect(res.ok).toBe(true);
    expect(res.results[0]).toMatchObject({ ok: true, retried: true, flaky: true });
  });

  test("failing twice outside the change is `outside` and pauses", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("slow", "always.js"), sc("never", "ok.js")] }, { changedPaths: ["apps/web/a.ts"] });
    expect(res.ok).toBe(false);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ kind: "outside", retried: true });
    expect(pauseReason(res)).toContain("fuera de los archivos de este cambio");
  });

  test("failing on the change is not retried and goes back to the Taller", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("tsc", "mine.js")] }, { changedPaths: ["apps/web/src/forecast/engine/curve.ts"] });
    expect(res.results[0]).toMatchObject({ kind: "change" });
    expect(res.results[0].retried).toBeUndefined();
    expect(res.failure.kind).toBe("change");
    expect(res.failure.log).toContain("curve.ts:12");
    expect(pauseReason(res)).toBeNull();
  });

  test("the wrapper runs the check and its infra code pauses without a retry", async () => {
    const dir = sandbox();
    // A program of its own (not the check's binary), so the check run bare cannot pass for it.
    const prog = path.join(dir, "remote-wrapper");
    fs.writeFileSync(prog, '#!/bin/sh\n[ -n "$WRAP_INFRA" ] && exit 75\necho "via-wrapper $*"\nexec "$@"\n');
    fs.chmodSync(prog, 0o755);
    const wrapper = { argv: [prog], commands: ["ok"], infraExitCodes: [75] };
    const passed = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("ok", "ok.js")], checkWrapper: wrapper });
    expect(passed.results[0]).toMatchObject({ ok: true, wrapped: true });
    // The wrapper ran, with the check's own program and args after its argv.
    expect(passed.results[0].stdoutTail).toContain(`via-wrapper ${BIN} ok.js`);
    const infra = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("ok", "ok.js", { env: { WRAP_INFRA: "1" } })], checkWrapper: wrapper });
    expect(infra.results[0]).toMatchObject({ ok: false, exitCode: 75, kind: "infra" });
    expect(infra.results[0].retried).toBeUndefined();
    expect(pauseReason(infra)).toContain("infraestructura");
  });

  test("a check the wrapper does not list runs as before", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("ok", "ok.js", { env: { WRAP_INFRA: "1" } })], checkWrapper: { argv: ["/nonexistent/wrapper"], commands: ["other"] } });
    expect(res.results[0]).toMatchObject({ ok: true });
    expect(res.results[0].wrapped).toBeUndefined();
  });
});

describe("the Taller fixes a failed check once", () => {
  test("the finding carries the command, the rules and the end of the log", () => {
    const f = checksFixFinding({ command: "pnpm run check", log: `${"x".repeat(5000)}END` });
    expect(f).toContain("`pnpm run check`");
    expect(f).toContain("sin tocar el check");
    expect(f.endsWith("END")).toBe(true);
    expect(f.length).toBeLessThan(3400);
  });

  test("validation returns checks_failed only on the first attempt; the factory loops once and freezes", () => {
    const val = read("workflows/factory/stages/validation/workflow.ts");
    expect(val).toContain('if (failed?.kind === "change" && attempt === 1) {');
    expect(val).toContain("if (pause) throw new Error(pause);");
    const fac = read("workflows/factory.ts");
    expect(fac).toContain('if (val.value.status === "checks_failed") {');
    expect(fac.match(/runStage\(\s*"implementation-fix"/g)).toHaveLength(1);
    expect(fac).toContain("resumeWorktree: true, attempt: 2, findings: [checksFixFinding(val.value.arreglar)]");
    expect(fac).toContain('runStage("validation-fix", validation, valPayload(impl.value, 2)');
  });
});

describe("recovery details", () => {
  test("a realistic runner log: a changed test passing does not pin another test's failure on the change", () => {
    const log = [
      " ✓ apps/web/src/forecast/engine/curve.test.ts (12 tests) 40ms",
      " ❯ services/reader/src/preload.test.ts (3 tests | 1 failed) 5012ms",
      "   × preload > warms the snapshot 5003ms",
      "     → Test timed out in 5000ms.",
      " Test Files  1 failed | 41 passed (42)",
    ].join("\n");
    const changed = ["apps/web/src/forecast/engine/curve.ts", "apps/web/src/forecast/engine/curve.test.ts"];
    expect(classifyFailure({ exitCode: 1, timedOut: false, stdoutFull: log, stderrFull: "" }, { changedPaths: changed })).toBe("outside");
    const mine = `${log}\n FAIL apps/web/src/forecast/engine/curve.test.ts > rejects short curves\n AssertionError: expected 3 to be 4`;
    expect(classifyFailure({ exitCode: 1, timedOut: false, stdoutFull: mine, stderrFull: "" }, { changedPaths: changed })).toBe("change");
    expect(failureText(" ✓ a.test.ts\n x\n error TS2322 in b.ts\n   at b.ts:3")).toBe(" error TS2322 in b.ts\n   at b.ts:3");
  });

  test("generic names never pin a failure on the change", () => {
    expect(mentionsChange("Error reading package.json", ["apps/web/package.json"])).toBe(false);
    expect(mentionsChange("Error in tsconfig.json", ["tsconfig.json"])).toBe(true);
  });

  test("retry and second-pass logs are kept apart, and the Taller's log keeps both streams", async () => {
    const dir = sandbox();
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-runs-"));
    const pol = { requiredChecks: [], structuredChecks: [sc("slow", "always.js")] };
    await runChecks(dir, pol, { rootRunId: "r1", runsRoot: runs, changedPaths: ["x/y.ts"], logPrefix: "a2-" });
    expect(fs.readdirSync(path.join(runs, "r1", "artifacts", "checks")).sort()).toEqual(["a2-1-slow-retry.log", "a2-1-slow.log"]);
    const f = failureOf({ command: "c", stdoutTail: "OUT", stderrTail: "E".repeat(5000) });
    expect(f.log.startsWith("OUT\n--- stderr ---\n")).toBe(true);
  });

  test("a spawn error through runChecks is infrastructure", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [{ label: "gone", bin: "/nonexistent/prog", args: [] }] });
    expect(res.results[0]).toMatchObject({ ok: false, kind: "infra" });
  });

  test("a package.json check is validated, then wrapped; a structured check with its own cwd is not", async () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { check: "exit 0" } }));
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "ok.js"), "process.exit(0)");
    const prog = path.join(dir, "remote-wrapper");
    fs.writeFileSync(prog, '#!/bin/sh\necho "via-wrapper $*"\nexec "$@"\n');
    fs.chmodSync(prog, 0o755);
    const res = await runChecks(dir, { requiredChecks: ["bun run check"], fullCheck: "bun run check", checkWrapper: { argv: [prog] } });
    expect(res.results[0]).toMatchObject({ ok: true, wrapped: true });
    expect(res.results[0].stdoutTail).toContain("via-wrapper bun run check");
    const cwdCheck = await runChecks(dir, { requiredChecks: [], structuredChecks: [{ label: "sub", bin: BIN, args: ["ok.js"], cwd: "sub" }], checkWrapper: { argv: [prog], commands: ["sub"] } });
    expect(cwdCheck.results[0].ok).toBe(true);
    expect(cwdCheck.results[0].wrapped).toBeUndefined();
  });

  test("a long timeout is not retried", async () => {
    const dir = sandbox();
    fs.writeFileSync(path.join(dir, "hang.js"), "setTimeout(()=>{}, 60000)");
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("hang", "hang.js")] }, { timeoutMs: 300, noRetryAfterMs: 100 });
    expect(res.results[0]).toMatchObject({ ok: false, timedOut: true, kind: "outside" });
    expect(res.results[0].retried).toBeUndefined();
  });

  test("the fix keeps the first pass's negative test when it does not declare one", () => {
    const neg = { path: "a.test.ts", nombre: "rejects", comportamiento: "x" };
    const first = { worker: { pruebaNegativa: neg } };
    expect(keepNegativeTest({ worker: { pruebaNegativa: null } }, first).worker.pruebaNegativa).toBe(neg);
    const own = { path: "b.test.ts", nombre: "b", comportamiento: "y" };
    expect(keepNegativeTest({ worker: { pruebaNegativa: own } }, first).worker.pruebaNegativa).toBe(own);
    expect(read("workflows/factory.ts")).toContain("impl = { ...impl, value: keepNegativeTest(impl.value, first) };");
  });

  test("final.json tells the fix and the flaky checks; checks.json keeps how each failed", () => {
    const r = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight: { politica: {} }, arregloChecks: { command: "pnpm run check" }, validation: { checks: { ok: true, results: [{ command: "pnpm run check:fast", ok: true, flaky: true }] } } });
    expect(r.arregloChecks).toEqual({ command: "pnpm run check" });
    expect(r.senales.arregloChecks).toBe(true);
    expect(r.senales.checksInestables).toEqual(["pnpm run check:fast"]);
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-sum-"));
    const prev = process.env.T3CODE_HOME;
    process.env.T3CODE_HOME = runs;
    try {
      writeChecksSummary("rsum", 1, { ok: false, results: [{ command: "c", ok: false, exitCode: 1, timedOut: false, durationMs: 5, kind: "outside", retried: true, wrapped: true }] });
      const saved = JSON.parse(fs.readFileSync(path.join(runs, "factory-runs", "rsum", "artifacts", "checks.json"), "utf8"));
      expect(saved.results[0]).toEqual({ command: "c", ok: false, exitCode: 1, timedOut: false, durationMs: 5, kind: "outside", retried: true, wrapped: true });
    } finally {
      if (prev === undefined) delete process.env.T3CODE_HOME;
      else process.env.T3CODE_HOME = prev;
    }
  });
});

describe("the UI with two passes and a paused check", () => {
  const child = (workflow: string, runId: string, startedAt: string, status = "completed", parentWait = workflow) => ({ workflow, runId, startedAt, status, parentWait });

  test("the latest pass of each stage counts; a validation older than the fix is superseded", () => {
    const during = latestChildByStage({ children: [child("pre-check", "p", "1"), child("implementation", "i1", "2026-12-21T10:00:00Z"), child("validation", "v1", "2026-12-21T10:10:00Z"), child("implementation", "i2", "2026-12-21T10:20:00Z", "running", "implementation-fix")] });
    expect(during.implementation.runId).toBe("i2");
    expect(during.validation).toBeUndefined();
    expect(during.__scoped).toEqual({ implementation: "i2", validation: null });
    const after = latestChildByStage({ children: [child("implementation", "i1", "2026-12-21T10:00:00Z"), child("validation", "v1", "2026-12-21T10:10:00Z"), child("implementation", "i2", "2026-12-21T10:20:00Z"), child("validation", "v2", "2026-12-21T10:30:00Z")] });
    expect(after.validation.runId).toBe("v2");
    expect(after.__pass).toEqual({ implementation: 2, validation: 2 });
    expect(latestChildByStage({ children: [child("implementation", "i1", "1"), child("validation", "v1", "2")] }).__scoped).toEqual({});
  });

  test("the log of a check is the pass's, the retry's when it was retried", () => {
    const arts = ["checks/1-check.log", "checks/1-check-retry.log", "checks/a2-1-check.log"].map((p) => ({ path: p }));
    expect(checkLogPath(0, arts, 1, true)).toBe("checks/1-check-retry.log");
    expect(checkLogPath(0, arts, 1, false)).toBe("checks/1-check.log");
    expect(checkLogPath(0, arts, 2, false)).toBe("checks/a2-1-check.log");
    expect(artifactLabel("checks/a2-1-check-retry.log")).toBe("Log de check (reintento) · tras el arreglo");
  });

  test("a run waiting on a paused child is paused, alive, and says why", () => {
    expect(effectiveStatus({ status: "waiting", children: [{ status: "paused" }] })).toBe("paused");
    expect(effectiveStatus({ status: "stopped", children: [{ status: "paused" }] })).toBe("stopped");
    const model = buildListModel([{ runId: "a", status: "paused", reason: "infraestructura", startedAt: "2026-12-21T10:00:00Z" }], { tab: "active" });
    expect(model.groups.map((g) => g.head.runId)).toEqual(["a"]);
    expect(statusLine({ status: "paused", reason: "infraestructura: lock" })).toContain("se puede reanudar");
  });
});
