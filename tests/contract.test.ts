import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { approvalsFor, buildFinalReport, mergeBlockers, writeFinalReport } from "../workflows/factory/shared/final.ts";
import {
  appendOutcome,
  decisionRecord,
  finalsByPr,
  forgeObservation,
  forgeRecordIfChanged,
  readOutcomes,
  revertOf,
  syncPr,
  withRunLock,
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
    const validation = { diff: { changedPaths: ["packages/contracts/x.ts"] }, checks: { ok: true }, ci: { verdict: "passing", rounds: 2 }, publish: { prNumber: 3, commitSha: "abc" } };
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
  test("fail-closed: a run from before approval rules, or without PR or green reading, is not ready", () => {
    const ok = { estado: "ci_passed", approvals: [], politica: { approvalRules: [] }, pr: { number: 1, commitSha: "a" }, ci: { verdict: "passing" } };
    expect(mergeBlockers(ok)).toEqual([]);
    expect(mergeBlockers({ ...ok, politica: {} })[0]).toContain("anterior al contrato");
    expect(mergeBlockers({ ...ok, pr: { number: 1 } })[0]).toContain("sin PR ni commit");
    expect(mergeBlockers({ ...ok, ci: { verdict: "none" } })[0]).toContain("sin lectura de CI en verde");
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
      manifest: { factoryCommit: "abc", workflowHash: "wh", policyHash: "ph", project: "/p/eccos", startedAt: "2026-12-21T10:00:00.000Z" },
      completedAt: "2026-12-21T10:30:00.000Z",
    });
    expect(r.project).toBe("/p/eccos");
    expect(r.durationMs).toBe(30 * 60 * 1000);
    // Older runs: unknown is null, never false.
    expect(buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight: { politica: {} } }).senales.planCorregido).toBeNull();
    expect(buildFinalReport({ rootRunId: "r", estado: "pr_ready", validation: { ci: { verdict: "none" } } }).senales.ciVerdeALaPrimera).toBeNull();
    expect(r.senales).toEqual({ planCorregido: true, revisionHumana: true, bloqueantes: 1, respuestasPropias: 1, checksLocalesOk: true, pruebaNegativa: null, ciVeredicto: "passing", ciRondas: 3, ciVerdeALaPrimera: true });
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
    // A different exit is a different report.
    expect(writeFinalReport({ rootRunId: "run-a", estado: "stopped", stopStage: "validation" }).completedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
  test("a stop in Pruebas still says whether the local checks passed", () => {
    const home = tmpHome();
    const art = path.join(home, "factory-runs", "run-c", "artifacts");
    fs.mkdirSync(art, { recursive: true });
    fs.writeFileSync(path.join(art, "checks.json"), JSON.stringify({ ok: false, results: [] }));
    fs.writeFileSync(path.join(art, "diff.json"), JSON.stringify({ changedPaths: ["a.ts"], negativeTestStatus: "missing" }));
    const r = writeFinalReport({ rootRunId: "run-c", estado: "stopped", stopStage: "validation" });
    expect(r.senales.checksLocalesOk).toBe(false);
    expect(r.senales.pruebaNegativa).toBe("missing");
    expect(r.changedPaths).toEqual(["a.ts"]);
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
  test("the flag must be a boolean and needs paths", () => {
    expect(() => validatePolicy({ riskRules: [{ match: ["a/**"], requiresHumanApproval: "yes" }] })).toThrow(/requiresHumanApproval/);
    expect(() => validatePolicy({ riskRules: [{ requiresHumanApproval: true }] })).toThrow(/necesita rutas/);
    expect(() => validatePolicy({ riskRules: [{ match: [], requiresHumanApproval: true }] })).toThrow(/necesita rutas/);
  });
  test("a policy without approval rules still says so (empty, not absent)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-pol-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, ".t3"));
    fs.writeFileSync(path.join(dir, ".t3", "factory.policy.json"), JSON.stringify({ defaultChecks: ["bun test"] }));
    expect(applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" }).approvalRules).toEqual([]);
  });
});

describe("outcomes.jsonl: what happened to the PR", () => {
  const FACTORY = "f".repeat(40);
  const A = "a".repeat(40);
  const pr = (over: any = {}) => ({ state: "MERGED", headRefOid: FACTORY, mergeCommit: { oid: "m".repeat(40) }, mergedAt: "2026-12-21T10:00:00Z", isDraft: false, url: "https://github.com/o/r/pull/12", baseRefName: "main", ...over });
  const c = (sha: string, parents = [A]) => ({ sha, parents });

  test("merged as delivered, with someone's commits, after only base updates, force-pushed, closed and open", () => {
    expect(forgeObservation(pr(), FACTORY, [c(A), c(FACTORY)])).toMatchObject({ disposition: "merged_as_is", extraCommitsAfterFactory: 0, factoryCommitInPr: true });
    const B = "b".repeat(40);
    expect(forgeObservation(pr({ headRefOid: B }), FACTORY, [c(FACTORY), c(B, [FACTORY])])).toMatchObject({ disposition: "merged_with_changes", extraCommitsAfterFactory: 1, baseMergesAfterFactory: 0 });
    // "Update branch": a merge commit bringing main in, nothing else.
    expect(forgeObservation(pr({ headRefOid: B }), FACTORY, [c(FACTORY), c(B, [FACTORY, "9".repeat(40)])])).toMatchObject({ disposition: "merged_after_base_update", baseMergesAfterFactory: 1 });
    const C = "c".repeat(40);
    expect(forgeObservation(pr({ headRefOid: C }), FACTORY, [c(C)])).toMatchObject({ disposition: "merged_with_changes", factoryCommitInPr: false, extraCommitsAfterFactory: 1 });
    expect(forgeObservation(pr({ state: "CLOSED" }), FACTORY, []).disposition).toBe("closed_unmerged");
    expect(forgeObservation(pr({ state: "OPEN" }), FACTORY, []).disposition).toBe("open");
    // No factory commit known: never "as is".
    expect(forgeObservation(pr({ headRefOid: undefined }), undefined, []).disposition).toBe("merged_with_changes");
  });
  test("a later revert is found by git revert or by naming the PR, in any case", () => {
    const ctx = { mergeCommitSha: "m".repeat(40), repo: "o/r", prNumber: 12 };
    expect(revertOf([{ sha: "x", message: `Revert "feat"\n\nThis reverts commit ${"m".repeat(40)}.` }], ctx)).toBe("x");
    expect(revertOf([{ sha: "y", message: "Revert \"feat\" (#13)\n\nReverts o/r#12" }], ctx)).toBe("y");
    expect(revertOf([{ sha: "w", message: "revert the alert\n\nreverts #12" }], ctx)).toBe("w");
    expect(revertOf([{ sha: "z", message: "Reverts o/r#120" }], ctx)).toBeNull();
  });
  test("sync logs only changes, and a seen revert is never undone", () => {
    const meta = { iteration: 1, prNumber: 12, factoryCommitSha: FACTORY };
    const open = forgeRecordIfChanged([], forgeObservation(pr({ state: "OPEN" }), FACTORY, []), meta);
    expect(open?.disposition).toBe("open");
    expect(forgeRecordIfChanged([open], forgeObservation(pr({ state: "OPEN" }), FACTORY, []), meta)).toBeNull();
    const merged = forgeRecordIfChanged([open], forgeObservation(pr(), FACTORY, [c(FACTORY)]), { ...meta, revertSha: "rv" });
    expect(merged?.revertedBy).toBe("rv");
    // Later the revert is no longer among the commits read: it stays.
    expect(forgeRecordIfChanged([open, merged], forgeObservation(pr(), FACTORY, [c(FACTORY)]), { ...meta, revertSha: null })).toBeNull();
    // A new iteration is a change even if GitHub looks the same.
    expect(forgeRecordIfChanged([open], forgeObservation(pr({ state: "OPEN" }), FACTORY, []), { ...meta, iteration: 2 })).not.toBeNull();
  });
  test("syncPr reads GitHub page by page, appends once, and a failing revert check does not lose the merge", () => {
    tmpHome();
    const final = { iteration: 1, baseBranch: "main", pr: { number: 12, url: "https://github.com/o/r/pull/12", commitSha: FACTORY } };
    let revertFails = false;
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr") return JSON.stringify(pr());
      if (args[1] === "--paginate" && args[2].includes("/pulls/12/commits")) return `${JSON.stringify(c(A))}\n${JSON.stringify(c(FACTORY))}\n`;
      if (args[1] === "--paginate" && args[2].includes("/commits?sha=main")) {
        if (revertFails) throw new Error("502");
        return `${JSON.stringify({ sha: "n1", message: "feat: other" })}\n`;
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    expect(syncPr({ rootRunId: "run-s", final, gh })).toMatchObject({ disposition: "merged_as_is", logged: true, reverted: false });
    expect(syncPr({ rootRunId: "run-s", final, gh })).toMatchObject({ logged: false });
    expect(calls.find((a) => a[0] === "pr")).toContain(final.pr.url);
    revertFails = true;
    expect(syncPr({ rootRunId: "run-s", final, gh })).toMatchObject({ logged: false });
    expect(readOutcomes("run-s").filter((r) => r.kind === "forge")).toHaveLength(1);
  });
  test("every PR a run opened is synced, the newest report of each", () => {
    const home = tmpHome();
    const art = path.join(home, "factory-runs", "run-i", "artifacts");
    fs.mkdirSync(path.join(art, "iter-2"), { recursive: true });
    fs.mkdirSync(path.join(art, "iter-3"), { recursive: true });
    fs.writeFileSync(path.join(art, "final.json"), JSON.stringify({ iteration: 1, pr: { number: 12 } }));
    fs.writeFileSync(path.join(art, "iter-2", "final.json"), JSON.stringify({ iteration: 2, pr: { number: 15 } }));
    fs.writeFileSync(path.join(art, "iter-3", "final.json"), JSON.stringify({ iteration: 3, pr: null }));
    expect(finalsByPr("run-i").map((f) => [f.pr.number, f.iteration])).toEqual([[12, 1], [15, 2]]);
  });
  test("a lock left by a dead process does not block, a live one is respected", () => {
    const home = tmpHome();
    const lock = path.join(home, "factory-runs", "run-l", "outcomes.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    expect(withRunLock("run-l", undefined, () => "ran")).toBe("ran");
    expect(fs.existsSync(lock)).toBe(false);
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
