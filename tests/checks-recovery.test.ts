import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validateCheckWrapper } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { checksFixFinding, classifyFailure, failureOf, keepNegativeTest, runChecks, wrapperFor } from "../workflows/factory/stages/validation/checks.ts";
import { pauseReason, writeChecksSummary } from "../workflows/factory/stages/validation/workflow.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { artifactLabel, buildRunTrace, checkLogPath, latestChildByStage, leftBehind, artifactsForStep, artifactsOfRound, reworkOf, reworkReason } from "../apps/factory-ui/src/lib/runDetail.js";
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
  fs.writeFileSync(path.join(dir, "ok.js"), "process.exit(0)");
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
    // An explicit empty list wraps nothing, not the default.
    expect(wrapperFor({ checkWrapper: { ...w, commands: [] }, fullCheck: "pnpm run check" }, "pnpm run check")).toBeNull();
  });
});

describe("classifying a failed check (no log reading)", () => {
  test("infra codes and spawn errors are infrastructure, a long timeout is slowness, the rest just failed", () => {
    const base = { stdoutFull: "", stderrFull: "", timedOut: false, durationMs: 1000 };
    expect(classifyFailure({ ...base, exitCode: 75 }, { infraExitCodes: [75, 124] })).toBe("infra");
    expect(classifyFailure({ ...base, exitCode: null, spawnError: true })).toBe("infra");
    expect(classifyFailure({ ...base, exitCode: null, timedOut: true, durationMs: 40 * 60 * 1000 })).toBe("outside");
    expect(classifyFailure({ ...base, exitCode: null, timedOut: true, durationMs: 5000 })).toBe("failed");
    expect(classifyFailure({ ...base, exitCode: 75 }, { infraExitCodes: [] })).toBe("failed");
    expect(classifyFailure({ ...base, exitCode: 1, stderrFull: "x/curve.ts error" })).toBe("failed");
  });
});

describe("runChecks retries before anyone looks", () => {
  test("a check that fails is retried once and passes as flaky", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("flaky", "flaky.js")] });
    expect(res.ok).toBe(true);
    expect(res.results[0]).toMatchObject({ ok: true, retried: true, flaky: true });
  });

  test("failing twice is `failed`: it goes to the Taller, it does not pause by itself", async () => {
    const dir = sandbox();
    const res = await runChecks(dir, { requiredChecks: [], structuredChecks: [sc("slow", "always.js"), sc("never", "ok.js")] });
    expect(res.ok).toBe(false);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ kind: "failed", retried: true });
    expect(pauseReason(res)).toBeNull();
    // Unless the Taller already judged it not its change's doing: then it pauses.
    expect(pauseReason(res, { ajeno: { command: res.results[0].command, fingerprint: "fp" } })).toContain("no lo causa este cambio");
    // The judgment was about another check: this one failing is the change's, the run stops.
    expect(pauseReason(res, { ajeno: { command: "otro check", fingerprint: "fp" } })).toBeNull();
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
    expect(f).toContain("checkAjeno: true");
    // Foreign means "implementado" with no blockers; a broken file outside the scope is "bloqueado", not foreign.
    expect(f).toContain('`estado: "implementado"`, `bloqueos: []`, `checkAjeno: true`');
    expect(f).toContain('no es ajeno: devuelve `estado: "bloqueado"`');
    expect(f.endsWith("END")).toBe(true);
    expect(f.length).toBeLessThan(4000);
    // Both streams of a noisy failure reach the Taller whole.
    const noisy = failureOf({ command: "c", stdoutTail: `STDOUT-START${"o".repeat(3000)}`, stderrTail: "e".repeat(5000) });
    expect(checksFixFinding(noisy).endsWith(noisy.log)).toBe(true);
    expect(noisy.log).toContain("o".repeat(1000));
  });

  // The way back itself runs in workflow-wiring.test.ts.
  test("validation returns checks_failed only on the first attempt", () => {
    const val = read("workflows/factory/stages/validation/workflow.ts");
    expect(val).toContain('if (failed?.kind === "failed" && attempt === 1) {');
    expect(val).toContain("pauseReason(res, { ajeno })");
    // "Not my doing" only counts on the worktree the Taller left untouched.
    expect(val).toContain("const ajeno = payload.ajeno && payload.ajeno.fingerprint === diff.fingerprint ? payload.ajeno : null;");
    expect(val).toContain("if (pause) throw new Error(pause);");
    // On the fix pass, "foreign" wins over "blocked": the run pauses for a human instead of stopping.
    const imp = read("workflows/factory/stages/implementation/workflow.ts");
    expect(imp).toContain('const ajenoBloqueado = (payload.attempt ?? 1) > 1 && res.value.checkAjeno === true && res.value.estado === "bloqueado";');
    expect(imp).toContain('if (res.value.estado === "bloqueado" && !ajenoBloqueado) {');
  });
});

describe("recovery details", () => {
  test("retry and second-pass logs are kept apart, and the Taller's log keeps both streams", async () => {
    const dir = sandbox();
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-runs-"));
    const pol = { requiredChecks: [], structuredChecks: [sc("slow", "always.js")] };
    const res = await runChecks(dir, pol, { rootRunId: "r1", runsRoot: runs, logPrefix: "a2-" });
    // Both tries count in the duration.
    expect(res.results[0].durationMs).toBeGreaterThan(0);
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
    expect(pauseReason(res)).toContain("agotó su tiempo");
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
    expect(r.arregloChecks).toEqual({ command: "pnpm run check", ajeno: false });
    expect(buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: { politica: {} }, arregloChecks: { command: "c", ajeno: true } }).arregloChecks.ajeno).toBe(true);
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight: { politica: {} }, arregloChecks: { command: "c", ajeno: false, tocoWorktree: true } }).arregloChecks).toEqual({ command: "c", ajeno: false, tocoWorktree: true });
    expect(r.senales.arregloChecks).toBe(true);
    expect(r.senales.checksInestables).toEqual(["pnpm run check:fast"]);
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-sum-"));
    const prev = process.env.T3CODE_HOME;
    process.env.T3CODE_HOME = runs;
    try {
      writeChecksSummary("rsum", 1, { ok: false, results: [{ command: "c", ok: false, exitCode: 1, timedOut: false, durationMs: 5, kind: "failed", retried: true, wrapped: true }] });
      const saved = JSON.parse(fs.readFileSync(path.join(runs, "factory-runs", "rsum", "artifacts", "checks.json"), "utf8"));
      expect(saved.results[0]).toEqual({ command: "c", ok: false, exitCode: 1, timedOut: false, durationMs: 5, kind: "failed", retried: true, wrapped: true });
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
    const after = latestChildByStage({ children: [child("implementation", "i1", "2026-12-21T10:00:00Z"), child("validation", "v1", "2026-12-21T10:10:00Z"), child("implementation", "i2", "2026-12-21T10:20:00Z", "completed", "implementation-fix"), child("validation", "v2", "2026-12-21T10:30:00Z", "completed", "validation-fix")] });
    expect(after.validation.runId).toBe("v2");
    expect(after.__pass).toEqual({ implementation: 2, validation: 2 });
    expect(latestChildByStage({ children: [child("implementation", "i1", "1"), child("validation", "v1", "2")] }).__scoped).toEqual({});
  });

  test("a round back after the review: the first one's validation and review are superseded; its checks are a first pass", () => {
    const first = [child("implementation", "i1", "2026-12-21T10:00:00Z"), child("validation", "v1", "2026-12-21T10:10:00Z"), child("review", "r1", "2026-12-21T10:20:00Z")];
    const i2 = child("implementation", "i2", "2026-12-21T10:30:00Z", "completed", "implementation-r2");
    const going = latestChildByStage({ status: "waiting", children: [...first, i2] });
    expect([going.implementation.runId, going.validation, going.review]).toEqual(["i2", undefined, undefined]);
    expect(going.__scoped).toEqual({ implementation: "i2", validation: null, review: null });
    expect(going.__pass).toEqual({ implementation: 1, validation: 1, review: 1 });
    const rest = [child("validation", "v2", "2026-12-21T10:40:00Z", "completed", "validation-r2"), child("review", "r2", "2026-12-21T10:50:00Z", "completed", "review-r2")];
    const done = { status: "completed", children: [...first, i2, ...rest] };
    expect(latestChildByStage(done).__scoped).toEqual({ implementation: "i2", validation: "v2", review: "r2" });
    expect(reworkOf(done)).toBe("hecha");
    expect(reworkOf({ status: "running", children: [...first, i2] })).toBe("en curso");
    expect(reworkOf({ status: "completed", children: first })).toBeNull();
    // Its own check fix is a second pass, with its own logs.
    const fix = [child("validation", "v2", "2026-12-21T10:40:00Z", "completed", "validation-r2"), child("implementation", "i3", "2026-12-21T10:45:00Z", "running", "implementation-fix-r2")];
    expect(latestChildByStage({ status: "waiting", children: [...first, i2, ...fix] }).__pass).toEqual({ implementation: 2, validation: 2, review: 2 });
  });

  test("a round back that never reached the PR of a finished run does not count", () => {
    const first = [child("implementation", "i1", "2026-12-21T10:00:00Z"), child("validation", "v1", "2026-12-21T10:10:00Z"), child("review", "r1", "2026-12-21T10:20:00Z")];
    const back = [child("implementation", "i2", "2026-12-21T10:30:00Z", "completed", "implementation-r2"), child("validation", "v2", "2026-12-21T10:40:00Z", "stopped", "validation-r2")];
    const seen = latestChildByStage({ status: "completed", children: [...first, ...back] });
    expect([seen.implementation.runId, seen.validation.runId, seen.review.runId]).toEqual(["i1", "v1", "r1"]);
    // Told apart by run, or the steps of the round would show under them.
    expect(seen.__scoped).toEqual({ implementation: "i1", validation: "v1", review: "r1" });
    expect(reworkOf({ status: "completed", children: [...first, ...back] })).toBe("fallida");
    // Nor do its files: a green step must not open the red log of a round that was left out.
    const arts = ["checks/1-t.log", "iter-2/checks/1-t.log", "changes.patch", "iter-2/changes.patch"].map((p) => ({ path: `artifacts/${p}` }));
    const ended = { status: "completed", children: [...first, { ...back[0] }, { ...back[1], detail: "WHY" }] };
    expect(checkLogPath(0, artifactsOfRound(arts, roundOf(ended, "checks")))).toBe("artifacts/checks/1-t.log");
    expect(reworkReason(ended)).toBe("WHY");
    const left = (total: number | null) => leftBehind({ ...ended, result: { final: { sinSubir: { worktree: "/wt", archivos: [], total } } } });
    expect([left(1), left(6), left(null), leftBehind(ended)]).toEqual([". Queda 1 archivo sin subir en /wt", ". Quedan 6 archivos sin subir en /wt", ". No se pudo mirar si queda trabajo sin subir en /wt", ""]);
    expect(reworkReason({ ...ended, status: "stopped" })).toBe("");
    expect(reworkOf({ status: "cancelled", children: [...first, back[0]] })).toBe("cancelada");
    expect(reworkOf({ status: "cancelled", children: [...first, { ...back[0], status: "cancelled" }] })).toBe("cancelada");
    // It did reach the PR: the run stopped there and that is what it shows.
    expect(latestChildByStage({ status: "stopped", children: [...first, ...back] }).validation.runId).toBe("v2");
  });

  // The round of a step, as the detail gives it.
  const roundOf = (run: any, step: string) => {
    const topology = { stages: [{ id: "implementation", steps: [{ id: "implement" }] }, { id: "validation", steps: [{ id: "checks" }] }, { id: "review", steps: [{ id: "filter-findings" }] }] };
    const childSteps = run.children.flatMap((c: any) => ({ implementation: ["implement"], validation: ["checks"], review: ["filter-findings"] })[c.workflow as "review"].map((name) => ({ name, status: "completed", childRunId: c.runId, group: c.workflow })));
    return buildRunTrace({ ...run, childSteps, steps: [] }, topology).stages.flatMap((s: any) => s.steps).find((s: any) => s.id === step).round;
  };
  test("a step of the round back shows its own files, not the first round's", () => {
    const run = (status: string, ...waits: string[]) => ({ status, children: ["implementation", "validation", "review", ...waits].map((w, i) => child(w.replace(/-r2$/, ""), `c${i}`, `2026-12-21T10:0${i}:00Z`, "completed", w)) });
    const arts = ["worker.json", "worker-2.json", "review.json", "iter-2/worker.json", "ampliacion-pendiente.json"].map((p) => ({ path: `artifacts/${p}` }));
    const two = run("completed", "implementation-r2", "validation-r2", "review-r2");
    expect(artifactsForStep("implement", artifactsOfRound(arts, roundOf(two, "implement")))).toEqual(["artifacts/iter-2/worker.json"]);
    expect(artifactsForStep("filter-findings", artifactsOfRound(arts, roundOf(two, "filter-findings")))).toEqual([]);
    expect(artifactsOfRound(arts, 2).map((a: any) => a.path)).toEqual(["artifacts/iter-2/worker.json", "artifacts/ampliacion-pendiente.json"]);
    // Without a round back nothing is left out.
    expect(roundOf(run("completed"), "implement")).toBeNull();
    expect(artifactsOfRound(arts, null)).toHaveLength(5);
  });

  test("the log of a check is the pass's, the retry's when it was retried", () => {
    const arts = ["checks/1-check.log", "checks/1-check-retry.log", "checks/a2-1-check.log"].map((p) => ({ path: p }));
    expect(checkLogPath(0, arts, 1, true)).toBe("checks/1-check-retry.log");
    expect(checkLogPath(0, arts, 1, false)).toBe("checks/1-check.log");
    expect(checkLogPath(0, arts, 2, false)).toBe("checks/a2-1-check.log");
    expect(artifactLabel("checks/a2-1-check-retry.log")).toBe("Log de check (reintento) · tras el arreglo");
  });

  test("the detail shows a check that failed to pause its run as paused, not failed", () => {
    const topology = { stages: [{ id: "validation", steps: [{ id: "checks", kind: "deterministic" }] }] };
    const run = {
      status: "waiting",
      children: [{ workflow: "validation", parentWait: "validation", runId: "v", status: "paused", startedAt: "1", steps: [] }],
      childSteps: [{ name: "checks", status: "failed", childRunId: "v", group: "validation" }],
      steps: [],
    };
    const st = buildRunTrace(run, topology).stages[0];
    expect(st.status).toBe("paused");
    expect(st.steps[0].status).toBe("paused");
    run.status = "stopped";
    run.children[0].status = "stopped";
    expect(buildRunTrace(run, topology).stages[0].steps[0].status).toBe("failed");
  });

  test("a run waiting on a paused child is paused, alive, and says why", () => {
    expect(effectiveStatus({ status: "waiting", children: [{ status: "paused" }] })).toBe("paused");
    expect(effectiveStatus({ status: "stopped", children: [{ status: "paused" }] })).toBe("stopped");
    const model = buildListModel([{ runId: "a", status: "paused", reason: "infraestructura", startedAt: "2026-12-21T10:00:00Z" }], { tab: "active" });
    expect(model.groups.map((g) => g.head.runId)).toEqual(["a"]);
    expect(statusLine({ status: "paused", reason: "infraestructura: lock" })).toContain("se puede reanudar");
  });
});

// Effect's Struct drops undeclared fields: a field the recovery needs must be declared on every schema it crosses.
describe("recovery fields are declared", () => {
  const rec = (kind: string) => Object.assign((...args: unknown[]) => ({ kind, args }), { kind });
  const Schema = new Proxy({}, { get: (_t, k) => rec(String(k)) }) as any;
  const fields = (s: any) => s.args[0];
  test("worker, implementation and validation schemas", async () => {
    const { makeImplementationSchemas } = await import("../workflows/factory/stages/implementation/schemas.ts");
    const { makeValidationSchemas } = await import("../workflows/factory/stages/validation/schemas.ts");
    const imp = makeImplementationSchemas(Schema, {}, {});
    const val = makeValidationSchemas(Schema, {}, imp);
    expect(fields(imp.WorkerResultSchema).checkAjeno).toMatchObject({ kind: "optional" });
    expect(fields(imp.ImplementationPayloadSchema).attempt).toMatchObject({ kind: "optional" });
    const vp = fields(val.ValidationPayloadSchema);
    expect(vp.attempt).toMatchObject({ kind: "optional" });
    expect(Object.keys(fields(vp.ajeno.args[0])).sort()).toEqual(["command", "fingerprint"]);
    const kind = fields(val.CheckItemSchema).kind.args[0];
    expect(kind.args[0]).toEqual(expect.arrayContaining(["infra", "failed", "outside"]));
    for (const k of ["retried", "flaky", "wrapped"]) expect(fields(val.CheckItemSchema)[k]).toBeDefined();
    const res = fields(val.ValidationResultSchema);
    expect(res.arreglar).toBeDefined();
    expect(JSON.stringify(res.status)).toContain("checks_failed");
  });
});
