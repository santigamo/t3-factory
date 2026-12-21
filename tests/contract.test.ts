import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { approvalsFor, buildFinalReport, mergeBlockers, writeFinalReport } from "../workflows/factory/shared/final.ts";
import {
  appendOutcome,
  decisionRecord,
  forgeObservation,
  forgeRecordIfChanged,
  readOutcomes,
  revertOf,
} from "../workflows/factory/shared/outcomes.ts";

const dirs: string[] = [];
const prevHome = process.env.T3_HOME;
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = prevHome;
});
const tmpHome = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-home-"));
  dirs.push(d);
  process.env.T3_HOME = d;
  delete process.env.T3CODE_HOME;
  return d;
};

const APPROVAL = [{ match: ["packages/contracts/**", "migrations/**"], reason: "Contratos públicos o esquema" }];

describe("final.json: may the supervisor merge?", () => {
  test("approval rules are matched on the files that really changed", () => {
    expect(approvalsFor(APPROVAL, ["src/a.ts", "packages/contracts/x.ts"])).toEqual([{ motivo: "Contratos públicos o esquema", rutas: ["packages/contracts/x.ts"] }]);
    expect(approvalsFor(APPROVAL, ["src/a.ts"])).toEqual([]);
  });
  test("green CI alone is not enough when a change needs a human approval", () => {
    const preflight = { politica: { riskLevel: 2, taskId: "eccos-1", approvalRules: APPROVAL, worker: { instanceId: "opencode", model: "m" } } };
    const validation = { diff: { changedPaths: ["packages/contracts/x.ts"] }, checks: { ok: true }, ci: { verdict: "passing", rounds: 2 } };
    const r = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation });
    expect(r.listoParaMerge).toBe(false);
    expect(r.requiereAprobacionHumana).toBe(true);
    expect(r.bloqueosMerge[0]).toContain("requiere aprobación humana: Contratos públicos o esquema (packages/contracts/x.ts)");
    const clean = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation: { ...validation, diff: { changedPaths: ["src/a.ts"] } } });
    expect(clean.listoParaMerge).toBe(true);
    expect(clean.bloqueosMerge).toEqual([]);
  });
  test("a PR without CI or a stopped run is never ready", () => {
    expect(mergeBlockers({ estado: "pr_ready", approvals: [] })[0]).toContain("no corre CI");
    expect(mergeBlockers({ estado: "stopped", approvals: [] })[0]).toContain("no terminó en CI verde");
  });
  test("deterministic signals for measuring later", () => {
    const preflight = {
      politica: { riskLevel: 1, taskId: "eccos-1", worker: { instanceId: "opencode", model: "m" } },
      planCorregido: true,
      revision: { decisiones: [{ id: "b1", respuesta: "x", personalizada: true, nota: "" }] },
      validacion: { bloqueantes: [{ id: "b1" }] },
    };
    const r = buildFinalReport({
      rootRunId: "r",
      estado: "ci_passed",
      preflight,
      validation: { diff: { changedPaths: ["a"] }, checks: { ok: true }, ci: { verdict: "passing", rounds: 3 } },
      manifest: { factoryCommit: "abc", workflowHash: "wh", policyHash: "ph" },
    });
    expect(r.senales).toEqual({ planCorregido: true, revisionHumana: true, bloqueantes: 1, respuestasPropias: 1, checksLocalesOk: true, ciVeredicto: "passing", ciRondas: 3, ciVerdeALaPrimera: true });
    expect(r.factory).toEqual({ commit: "abc", workflowHash: "wh", policyHash: "ph" });
    expect(r.ticketId).toBe("eccos-1");
    expect(r.worker).toEqual({ instanceId: "opencode", model: "m" });
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed", iteration: 2, validation: { ci: { verdict: "passing" } } }).senales.ciVerdeALaPrimera).toBe(false);
  });
  test("a replay reaching the same exit keeps the first completedAt", () => {
    const home = tmpHome();
    const first = writeFinalReport({ rootRunId: "run-a", estado: "stopped" });
    expect(first.completedAt).toBeTruthy();
    const file = path.join(home, "factory-runs", "run-a", "artifacts", "final.json");
    fs.writeFileSync(file, JSON.stringify({ ...first, completedAt: "2026-01-01T00:00:00.000Z" }));
    const again = writeFinalReport({ rootRunId: "run-a", estado: "stopped" });
    expect(again.completedAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("policy: rules that ask for a human approval", () => {
  test("carried to the applied policy whether or not the plan touches them today", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-pol-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, ".t3"));
    fs.writeFileSync(
      path.join(dir, ".t3", "factory.policy.json"),
      JSON.stringify({ defaultChecks: ["bun test"], riskRules: [{ match: ["migrations/**"], risk: 2, requiresHumanApproval: true, reason: "Esquema" }, { match: ["docs/**"], risk: 1 }] }),
    );
    const res = applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" });
    expect(res.approvalRules).toEqual([{ match: ["migrations/**"], reason: "Esquema" }]);
    expect(res.riskLevel).toBe(1);
  });
  test("the flag must be a boolean", () => {
    expect(() => validatePolicy({ riskRules: [{ match: ["a/**"], requiresHumanApproval: "yes" }] })).toThrow(/requiresHumanApproval/);
  });
});

describe("outcomes.jsonl: what happened to the PR", () => {
  const FACTORY = "f".repeat(40);
  const pr = (over: any = {}) => ({ state: "MERGED", headRefOid: FACTORY, commits: [{ oid: "a".repeat(40) }, { oid: FACTORY }], mergeCommit: { oid: "m".repeat(40) }, mergedAt: "2026-12-21T10:00:00Z", isDraft: false, url: "u", ...over });

  test("merged as delivered, merged with extra commits, force-pushed, closed and open", () => {
    expect(forgeObservation(pr(), FACTORY)).toMatchObject({ disposition: "merged_as_is", extraCommitsAfterFactory: 0, factoryCommitInPr: true });
    const fixed = forgeObservation(pr({ headRefOid: "b".repeat(40), commits: [{ oid: FACTORY }, { oid: "b".repeat(40) }] }), FACTORY);
    expect(fixed).toMatchObject({ disposition: "merged_with_changes", extraCommitsAfterFactory: 1 });
    expect(forgeObservation(pr({ headRefOid: "c".repeat(40), commits: [{ oid: "c".repeat(40) }] }), FACTORY)).toMatchObject({ disposition: "merged_with_changes", factoryCommitInPr: false, extraCommitsAfterFactory: 1 });
    expect(forgeObservation(pr({ state: "CLOSED" }), FACTORY).disposition).toBe("closed_unmerged");
    expect(forgeObservation(pr({ state: "OPEN" }), FACTORY).disposition).toBe("open");
  });
  test("a later revert is found by git revert or by GitHub's Revert button", () => {
    const ctx = { mergeCommitSha: "m".repeat(40), repo: "o/r", prNumber: 12 };
    expect(revertOf([{ sha: "x", message: `Revert "feat"\n\nThis reverts commit ${"m".repeat(40)}.` }], ctx)).toBe("x");
    expect(revertOf([{ sha: "y", message: "Revert \"feat\" (#13)\n\nReverts o/r#12" }], ctx)).toBe("y");
    expect(revertOf([{ sha: "z", message: "Reverts o/r#120" }], ctx)).toBeNull();
  });
  test("sync logs only changes", () => {
    const meta = { iteration: 1, prNumber: 12, factoryCommitSha: FACTORY };
    const open = forgeRecordIfChanged([], forgeObservation(pr({ state: "OPEN" }), FACTORY), meta);
    expect(open?.disposition).toBe("open");
    expect(forgeRecordIfChanged([open], forgeObservation(pr({ state: "OPEN" }), FACTORY), meta)).toBeNull();
    expect(forgeRecordIfChanged([open], forgeObservation(pr(), FACTORY), meta)?.disposition).toBe("merged_as_is");
  });
  test("decisions are validated and appended, never rewritten", () => {
    tmpHome();
    const final = { iteration: 1, pr: { number: 12, commitSha: FACTORY } };
    expect(() => decisionRecord({ actor: "supervisor", decision: "close", final })).toThrow(/reasonCode/);
    expect(() => decisionRecord({ actor: "robot", decision: "approve", final })).toThrow(/actor/);
    appendOutcome("run-b", decisionRecord({ actor: "supervisor", decision: "request_changes", reasonCode: "tests", final }));
    appendOutcome("run-b", decisionRecord({ actor: "human", decision: "approve", final }));
    const log = readOutcomes("run-b");
    expect(log.map((r) => [r.actor, r.decision])).toEqual([["supervisor", "request_changes"], ["human", "approve"]]);
    expect(log[0].prNumber).toBe(12);
    expect(new Set(log.map((r) => r.eventId)).size).toBe(2);
  });
});
