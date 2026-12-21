import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { evaluateCi, latestChecks, requiredChecksOf } from "../workflows/factory/stages/validation/ci.ts";
import { ciStopReason } from "../workflows/factory/stages/validation/workflow.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";

// Real checks of a public eccos PR: the PR-title lint ran twice, and "typecheck & test" (the only
// required check of main) started 90 s after the title lint had already passed.
const ROLLUP = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/eccos-pr233-rollup.json"), "utf8"));
const SHA = "c9478accb5f6b24da200007f7088b876930d00ef";
const REQUIRED = ["typecheck & test"];
const open = (rollup: any[], over: any = {}) => ({ state: "OPEN", headRefOid: SHA, statusCheckRollup: rollup, ...over });

describe("CI reading", () => {
  test("re-runs collapse to one entry per check, the latest one", () => {
    const checks = latestChecks([
      { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z" },
      { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:05:00Z" },
    ]);
    expect(checks).toEqual([{ name: "lint", workflow: "CI", state: "passing", url: null }]);
    expect(latestChecks(ROLLUP).filter((c) => c.name === "type(scope) subject")).toHaveLength(1);
  });
  test("a re-run queued after a failure is pending, not red", () => {
    const checks = latestChecks([
      { __typename: "CheckRun", name: "tests", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:02:00Z" },
      { __typename: "CheckRun", name: "tests", workflowName: "CI", status: "QUEUED", conclusion: "" },
    ]);
    expect(checks.map((c) => c.state)).toEqual(["pending"]);
  });
  test("an unknown conclusion is not green, and statuses order by createdAt", () => {
    expect(latestChecks([{ __typename: "CheckRun", name: "x", workflowName: "W", status: "COMPLETED", conclusion: "" }])[0].state).toBe("failing");
    const ctx = latestChecks([
      { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS", createdAt: "2026-01-01T00:05:00Z" },
      { __typename: "StatusContext", context: "ci/legacy", state: "FAILURE", createdAt: "2026-01-01T00:00:00Z" },
    ]);
    expect(ctx.map((c) => c.state)).toEqual(["passing"]);
  });
  test("the real finished PR reads green", () => {
    expect(evaluateCi({ pr: open(ROLLUP), expectedSha: SHA, required: REQUIRED }).verdict).toBe("passing");
  });
  test("only the title lint done so far is not green: the required check has not appeared yet", () => {
    const early = ROLLUP.filter((c: any) => c.workflowName === "PR title").slice(0, 1);
    const ev = evaluateCi({ pr: open(early), expectedSha: SHA, required: REQUIRED });
    expect(ev.verdict).toBe("pending");
    expect(ev.missing).toEqual(["typecheck & test"]);
  });
  test("a red check counts even when it is not required", () => {
    const red = ROLLUP.map((c: any) => (c.workflowName === "PR title" ? { ...c, conclusion: "FAILURE", completedAt: "2030-01-01T00:00:00Z" } : c));
    const ev = evaluateCi({ pr: open(red), expectedSha: SHA, required: REQUIRED });
    expect(ev.verdict).toBe("failing");
    expect(ev.failing.map((c) => c.name)).toEqual(["type(scope) subject"]);
  });
  test("a job still running, a closed PR, a moved branch and no CI at all", () => {
    const running = [...ROLLUP, { __typename: "CheckRun", name: "late", workflowName: "CI", status: "IN_PROGRESS", conclusion: "", startedAt: "2030-01-01T00:00:00Z" }];
    expect(evaluateCi({ pr: open(running), expectedSha: SHA, required: REQUIRED }).verdict).toBe("pending");
    expect(evaluateCi({ pr: open(ROLLUP, { state: "MERGED" }), expectedSha: SHA }).verdict).toBe("closed");
    expect(evaluateCi({ pr: open(ROLLUP, { headRefOid: "other" }), expectedSha: SHA }).verdict).toBe("moved");
    expect(evaluateCi({ pr: open([]), expectedSha: SHA }).verdict).toBe("none");
  });
  test("commit statuses (not check runs) are read too", () => {
    const ev = evaluateCi({ pr: open([{ __typename: "StatusContext", context: "ci/legacy", state: "ERROR" }]), expectedSha: SHA });
    expect(ev.verdict).toBe("failing");
  });
  test("required checks come from rulesets and classic protection", () => {
    const gh = (a: string[]) => {
      if (a[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
      if (a[1] === "repos/o/r/rules/branches/main") return JSON.stringify([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "typecheck & test" }] } }, { type: "deletion" }]);
      if (a[1] === "repos/o/r/branches/main/protection/required_status_checks") return JSON.stringify({ contexts: ["legacy"], checks: [{ context: "legacy" }] });
      throw new Error("404");
    };
    expect(requiredChecksOf(gh, "main").sort()).toEqual(["legacy", "typecheck & test"]);
    // Not being able to read them is not "nothing required".
    expect(() => requiredChecksOf(() => { throw new Error("no gh"); }, "main")).toThrow();
    const noRules = (a: string[]) => {
      if (a[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
      throw Object.assign(new Error("gh"), { stderr: a[1].includes("/rules/") ? "HTTP 404" : "HTTP 403" });
    };
    expect(requiredChecksOf(noRules, "main")).toEqual([]);
    const rulesDown = (a: string[]) => {
      if (a[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
      throw Object.assign(new Error("gh"), { stderr: "HTTP 502" });
    };
    expect(() => requiredChecksOf(rulesDown, "main")).toThrow();
    const protectionDown = (a: string[]) => {
      if (a[0] === "repo") return JSON.stringify({ nameWithOwner: "o/r" });
      if (a[1].includes("/rules/")) return "[]";
      throw Object.assign(new Error("gh"), { stderr: "HTTP 502" });
    };
    expect(() => requiredChecksOf(protectionDown, "main")).toThrow();
  });
});

describe("why wait-ci stops", () => {
  const ci = (over: any) => ({ verdict: "passing", failing: [], missing: [], ...over });
  const pr = { prUrl: "https://github.com/o/r/pull/1" };
  test("each bad verdict says why, with the PR", () => {
    expect(ciStopReason(ci({ verdict: "failing", failing: [{ name: "tests" }] }), pr)).toBe("CI en rojo (https://github.com/o/r/pull/1): tests");
    expect(ciStopReason(ci({ verdict: "timeout", missing: ["typecheck & test"] }), pr)).toContain("sin aparecer: typecheck & test");
    expect(ciStopReason(ci({ verdict: "moved" }), pr)).toContain("empujó");
    expect(ciStopReason(ci({ verdict: "closed" }), pr)).toContain("se cerró");
    expect(ciStopReason(ci({ verdict: "passing" }), pr)).toBeNull();
    expect(ciStopReason(ci({ verdict: "none" }), pr)).toBeNull();
  });
});

describe("final report for the supervisor", () => {
  test("a stop in CI still says which PR, which commit and which checks failed", () => {
    const report = buildFinalReport({
      rootRunId: "run-1",
      estado: "stopped",
      stopStage: "validation",
      stopReason: "CI en rojo",
      preflight: {
        politica: { riskLevel: 2, baseBranch: "main" },
        revision: { decisiones: [{ id: "b1", pregunta: "¿A o B?", respuesta: "B", personalizada: true, nota: "" }] },
      },
      pr: { prNumber: 5, prUrl: "u5", draft: true, branch: "feat/x", commitSha: "abc", title: "feat: x" },
      ci: { verdict: "failing", commitSha: "abc", failing: [{ name: "tests" }], missing: [], required: [] },
    });
    expect(report.listoParaMerge).toBe(false);
    expect(report.pr).toEqual({ number: 5, url: "u5", draft: true, branch: "feat/x", commitSha: "abc", title: "feat: x" });
    expect(report.ci.failing).toEqual([{ name: "tests" }]);
    expect(report.decisiones).toEqual([{ id: "b1", pregunta: "¿A o B?", respuesta: "B", propia: true, nota: null }]);
    expect(report.riesgo).toBe(2);
  });
  test("only a green CI is ready to merge, and only when the report can vouch for it", () => {
    const preflight = { politica: { approvalRules: [] } };
    const validation = { ci: { verdict: "passing", commitSha: "abc" }, publish: { prNumber: 1, commitSha: "abc" }, diff: { ok: true, changedPaths: ["a.ts"] } };
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation }).listoParaMerge).toBe(true);
    expect(buildFinalReport({ rootRunId: "r", estado: "pr_ready", preflight, validation }).listoParaMerge).toBe(false);
    // Fail-closed: a bare ci_passed (no PR, no reading, no approval rules) is not ready.
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed" }).bloqueosMerge).toHaveLength(4);
  });
});
