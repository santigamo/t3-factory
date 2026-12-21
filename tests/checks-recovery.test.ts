import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validateCheckWrapper } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { checksFixFinding, classifyFailure, mentionsChange, runChecks, wrapperFor } from "../workflows/factory/stages/validation/checks.ts";
import { pauseReason } from "../workflows/factory/stages/validation/workflow.ts";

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
