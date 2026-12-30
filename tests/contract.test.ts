import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { approvalsFor, buildFinalReport, mergeBlockers, writeFinalReport } from "../workflows/factory/shared/final.ts";
import {
  appendOutcome,
  COMPARE_FILE_LIMIT,
  decisionRecord,
  deliveredStart,
  finalsByPr,
  linkPr,
  prsOfRun,
  forgeObservation,
  forgeRecordIfChanged,
  readOutcomes,
  revertOf,
  sameNetChange,
  syncPr,
  withRunLock,
} from "../workflows/factory/shared/outcomes.ts";
import { indexRow } from "../workflows/factory/shared/runs-index.ts";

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
    const validation = { diff: { ok: true, changedPaths: ["packages/contracts/x.ts"] }, checks: { ok: true }, ci: { verdict: "passing", rounds: 2, commitSha: "abc" }, publish: { prNumber: 3, commitSha: "abc" } };
    const r = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation });
    expect(r.listoParaMerge).toBe(false);
    expect(r.requiereAprobacionHumana).toBe(true);
    expect(r.bloqueosMerge[0]).toContain("requiere aprobación humana: Contratos públicos o esquema (packages/contracts/x.ts)");
    const clean = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation: { ...validation, diff: { ok: true, changedPaths: ["src/a.ts"] } } });
    expect(clean.listoParaMerge).toBe(true);
    expect(clean.bloqueosMerge).toEqual([]);
    // The diff check failed: the approval rules cannot be trusted.
    const failedDiff = buildFinalReport({ rootRunId: "r", estado: "ci_passed", preflight, validation: { ...validation, diff: { ok: false, changedPaths: ["src/a.ts"] } } });
    expect(failedDiff.listoParaMerge).toBe(false);
  });
  test("a PR without CI or a stopped run is never ready", () => {
    expect(mergeBlockers({ estado: "pr_ready", approvals: [] })[0]).toContain("no corre CI");
    expect(mergeBlockers({ estado: "stopped", approvals: [] })[0]).toContain("no terminó en CI verde");
  });
  test("fail-closed: a run from before approval rules, or without PR or green reading, is not ready", () => {
    const ok = { estado: "ci_passed", approvals: [], politica: { approvalRules: [] }, pr: { number: 1, commitSha: "a" }, ci: { verdict: "passing", commitSha: "a" }, changedPaths: ["x.ts"], diffOk: true };
    expect(mergeBlockers(ok)).toEqual([]);
    expect(mergeBlockers({ ...ok, ci: { verdict: "passing", commitSha: "b" } })[0]).toContain("no es del commit publicado");
    expect(mergeBlockers({ ...ok, changedPaths: null })[0]).toContain("sin diff verificado");
    expect(mergeBlockers({ ...ok, changedPaths: [] })[0]).toContain("sin diff verificado");
    expect(mergeBlockers({ ...ok, politica: {} })[0]).toContain("anterior al contrato");
    expect(mergeBlockers({ ...ok, pr: { number: 1 } })[0]).toContain("sin PR ni commit");
    expect(mergeBlockers({ ...ok, ci: { verdict: "none" } })[0]).toContain("sin lectura de CI en verde");
    expect(mergeBlockers({ ...ok, diffOk: false })[0]).toContain("sin diff verificado");
    // A diff.json without a verdict (anomalous or old) is not a verified diff either.
    expect(mergeBlockers({ ...ok, diffOk: null })[0]).toContain("sin diff verificado");
    for (const bad of ["./x.ts", "a//b.ts", "../x.ts", "/abs.ts", " x.ts"]) {
      expect(mergeBlockers({ ...ok, changedPaths: ["ok.ts", bad] })[0]).toContain("rutas no normalizadas");
    }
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
    expect(r.senales).toEqual({ planCorregido: true, revisionHumana: true, bloqueantes: 1, respuestasPropias: 1, checksLocalesOk: true, arregloChecks: false, ampliaciones: 0, checksInestables: [], pruebaNegativa: null, ciVeredicto: "passing", ciRondas: 3, ciVerdeALaPrimera: true, ciRepetidos: [] });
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
    // "Update branch": a merge bringing main in. Only with the net change verified equal.
    const upd = [c(FACTORY), c(B, [FACTORY, "9".repeat(40)])];
    expect(forgeObservation(pr({ headRefOid: B }), FACTORY, upd)).toMatchObject({ disposition: "merged_with_changes", baseUpdateCandidate: true, lastBaseTip: "9".repeat(40) });
    expect(forgeObservation(pr({ headRefOid: B }), FACTORY, upd, { baseUpdateVerified: true }).disposition).toBe("merged_after_base_update");
    // A merge whose other parent is someone's commit inside the PR is not a base update.
    const H = "h".repeat(40);
    expect(forgeObservation(pr({ headRefOid: B }), FACTORY, [c(H), c(FACTORY), c(B, [FACTORY, H])], { baseUpdateVerified: true }).disposition).toBe("merged_with_changes");
    // The merge chain must end at the merged head.
    expect(forgeObservation(pr({ headRefOid: "z".repeat(40) }), FACTORY, upd, { baseUpdateVerified: true }).disposition).toBe("merged_with_changes");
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
  test("a base update counts only if the net change equals the factory's (a hand-resolved conflict does not)", () => {
    tmpHome();
    const B = "b".repeat(40);
    const TIP = "9".repeat(40);
    const final = { iteration: 1, baseBranch: "main", pr: { number: 12, url: "https://github.com/o/r/pull/12", commitSha: FACTORY } };
    const files = [{ filename: "a.ts", status: "modified", sha: "blob1", patch: "@@ -1,3 +1,3 @@\n ctx\n-old\n+new" }];
    const ghWith = (net: any[]) => (args: string[]) => {
      if (args[0] === "pr") return JSON.stringify(pr({ headRefOid: B }));
      if (args[2]?.includes("/pulls/12/commits")) return `${JSON.stringify(c(FACTORY, ["s".repeat(40)]))}\n${JSON.stringify(c(B, [FACTORY, TIP]))}\n`;
      if (args[1] === `repos/o/r/compare/${"s".repeat(40)}...${FACTORY}`) return JSON.stringify(files);
      if (args[1] === `repos/o/r/compare/${TIP}...${B}`) return JSON.stringify(net);
      if (args[2]?.includes("/commits?sha=")) return "";
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    expect(syncPr({ rootRunId: "run-u1", final, gh: ghWith(files) }).disposition).toBe("merged_after_base_update");
    // The base touched other lines of the same file: different blob, same delivered lines.
    const shifted = [{ ...files[0], sha: "blob2", patch: "@@ -9,3 +9,3 @@\n other ctx\n-old\n+new" }];
    expect(syncPr({ rootRunId: "run-u2", final, gh: ghWith(shifted) }).disposition).toBe("merged_after_base_update");
    // A conflict resolved by hand one line for one line: same counts, different line.
    const resolved = [{ ...files[0], sha: "blob3", patch: "@@ -1,3 +1,3 @@\n ctx\n-old\n+new, by hand" }];
    expect(syncPr({ rootRunId: "run-u3", final, gh: ghWith(resolved) }).disposition).toBe("merged_with_changes");
  });
  test("iteration 2 after an earlier base update compares from the base it was built on", () => {
    tmpHome();
    const S = "s".repeat(40);
    const T1 = "1".repeat(40);
    const X = "x".repeat(40);
    const M = "e".repeat(40);
    const B = "b".repeat(40);
    const TIP = "9".repeat(40);
    const final = { iteration: 2, baseBranch: "main", pr: { number: 12, url: "https://github.com/o/r/pull/12", commitSha: FACTORY } };
    const files = [{ filename: "a.ts", status: "modified", sha: "blob1", patch: "@@ -1 +1 @@\n-a\n+b" }];
    const commits = [c(X, [S]), c(M, [X, T1]), c(FACTORY, [M]), c(B, [FACTORY, TIP])];
    const gh = (args: string[]) => {
      if (args[0] === "pr") return JSON.stringify(pr({ headRefOid: B }));
      if (args[2]?.includes("/pulls/12/commits")) return commits.map((x) => JSON.stringify(x)).join("\n");
      if (args[1] === `repos/o/r/compare/${T1}...${FACTORY}`) return JSON.stringify(files);
      if (args[1] === `repos/o/r/compare/${TIP}...${B}`) return JSON.stringify(files);
      if (args[2]?.includes("/commits?sha=")) return "";
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    expect(syncPr({ rootRunId: "run-i2", final, gh }).disposition).toBe("merged_after_base_update");
  });
  test("the net change is compared line by line, and what cannot be compared is not verified", () => {
    const f = { filename: "a.ts", status: "modified", sha: "s1", patch: "@@ -1 +1 @@\n-a\n+b" };
    expect(sameNetChange([f], [f])).toBe(true);
    // Same final blob of a modified file does not prove the same change: keeping the factory's side
    // of a conflict undoes the base's change and leaves the same blob.
    expect(sameNetChange([f], [{ ...f, patch: "@@ -1 +1 @@\n-a from main\n+b" }])).toBe(false);
    expect(sameNetChange([{ ...f, patch: undefined }], [{ ...f, patch: undefined }])).toBe(false);
    // A file added in both with the same blob is identical, even without patch (binary).
    const added = { filename: "logo.png", status: "added", sha: "s9" };
    expect(sameNetChange([added], [added])).toBe(true);
    expect(sameNetChange([added], [{ ...added, sha: "s8" }])).toBe(false);
    // Lines whose content starts with -- or ++ are real lines (GitHub's patch has no file headers).
    expect(sameNetChange([{ ...f, patch: "@@ -1 +1 @@\n---flag\n+b" }], [{ ...f, sha: "s2", patch: "@@ -1 +1 @@\n---other\n+b" }])).toBe(false);
    expect(sameNetChange([f], [{ ...f, sha: "s2", patch: "@@ -7 +7 @@\n-a\n+b" }])).toBe(true);
    expect(sameNetChange([f], [{ ...f, sha: "s2", patch: "@@ -1 +1 @@\n-a\n+c" }])).toBe(false);
    // A binary or huge file has no patch: not verifiable.
    expect(sameNetChange([{ ...f, patch: undefined }], [{ ...f, sha: "s2", patch: undefined }])).toBe(false);
    expect(sameNetChange([f], [{ ...f, status: "added" }])).toBe(false);
    expect(sameNetChange([{ ...f, status: "renamed", previous_filename: "x.ts" }], [{ ...f, status: "renamed", previous_filename: "y.ts" }])).toBe(false);
    expect(sameNetChange([f], [f, { ...f, filename: "b.ts" }])).toBe(false);
    expect(sameNetChange([], [])).toBe(false);
    // GitHub lists at most 300 files: a full list may be truncated.
    const many = Array.from({ length: COMPARE_FILE_LIMIT }, (_, i) => ({ ...f, filename: `f${i}.ts` }));
    expect(sameNetChange(many, many)).toBe(false);
    expect(sameNetChange(many.slice(1), many.slice(1))).toBe(true);
  });
  test("the delivered change starts at the last base merge before the factory commit", () => {
    const S = "s".repeat(40);
    const T1 = "1".repeat(40);
    const X = "x".repeat(40);
    const M = "e".repeat(40);
    expect(deliveredStart([c(X, [S]), c(FACTORY, [X])], FACTORY)).toBe(S);
    // Iteration 2 after an "Update branch": the base it was built on is the merge's second parent.
    expect(deliveredStart([c(X, [S]), c(M, [X, T1]), c(FACTORY, [M]), c("b".repeat(40), [FACTORY, "9".repeat(40)])], FACTORY)).toBe(T1);
    // A merge of a commit already in the PR is not a base merge.
    expect(deliveredStart([c(X, [S]), c(M, [S, X]), c(FACTORY, [M])], FACTORY)).toBe(S);
    expect(deliveredStart([c(X, [S])], FACTORY)).toBeNull();
  });
  test("merged PRs older than the revert window are not re-read", () => {
    tmpHome();
    const final = { iteration: 1, baseBranch: "main", pr: { number: 12, url: "https://github.com/o/r/pull/12", commitSha: FACTORY } };
    const calls: string[][] = [];
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr") return JSON.stringify(pr({ mergedAt: "2026-01-01T00:00:00Z" }));
      if (args[2]?.includes("/pulls/12/commits")) return `${JSON.stringify(c(FACTORY))}\n`;
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    expect(syncPr({ rootRunId: "run-w", final, gh, now: Date.parse("2026-03-01T00:00:00Z") }).disposition).toBe("merged_as_is");
    expect(calls.some((a) => a[2]?.includes("/commits?sha="))).toBe(false);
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
    // Iteration 4 goes back to #12: #12 is now the last one touched.
    fs.mkdirSync(path.join(art, "iter-4"), { recursive: true });
    fs.writeFileSync(path.join(art, "iter-4", "final.json"), JSON.stringify({ iteration: 4, pr: { number: 12 } }));
    expect(finalsByPr("run-i").map((f) => [f.pr.number, f.iteration])).toEqual([[15, 2], [12, 4]]);
  });
  test("a lock left by a dead process does not block, a live one is respected", () => {
    const home = tmpHome();
    const lock = path.join(home, "factory-runs", "run-l", "outcomes.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    // A reaped lock is taken right away, without waiting a turn.
    const t0 = Date.now();
    expect(withRunLock("run-l", undefined, () => "ran")).toBe("ran");
    expect(Date.now() - t0).toBeLessThan(40);
    expect(fs.existsSync(lock)).toBe(false);
    // A fresh lock of a process that no longer exists is taken over at once.
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: "dead" }));
    expect(withRunLock("run-l", undefined, () => "ran again")).toBe("ran again");
    // The holder never removes a lock that someone else took over meanwhile.
    withRunLock("run-l", undefined, () => fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "someone-else" })));
    expect(JSON.parse(fs.readFileSync(lock, "utf8")).token).toBe("someone-else");
    fs.rmSync(lock);
  });
  test("a half-written lock expires by age, and only one reaper removes a stale lock", () => {
    const home = tmpHome();
    const lock = path.join(home, "factory-runs", "run-t", "outcomes.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.writeFileSync(lock, '{"pid":');
    fs.utimesSync(lock, old, old);
    // Someone else is reaping this very lock right now: do not remove it behind their back.
    const reaper = `${lock}.reap.${fs.statSync(lock).ino}`;
    fs.writeFileSync(reaper, "");
    // ...and wait for them instead of burning every attempt at once.
    const t0 = Date.now();
    expect(() => withRunLock("run-t", undefined, () => "ran", { attempts: 4 })).toThrow(/ocupado/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(fs.readFileSync(lock, "utf8")).toBe('{"pid":');
    // That reaper died long ago: its mark expires too.
    fs.utimesSync(reaper, old, old);
    expect(withRunLock("run-t", undefined, () => "ran")).toBe("ran");
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(reaper)).toBe(false);
    // A fresh half-written lock is respected (its writer may still be alive).
    fs.writeFileSync(lock, "");
    expect(() => withRunLock("run-t", undefined, () => "ran", { attempts: 3 })).toThrow(/ocupado/);
    expect(fs.readdirSync(path.dirname(lock)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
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

  // The run stopped, the supervisor finished its work and opened the PR by hand.
  test("a PR linked by hand is synced, recorded and indexed as the run's result", () => {
    const home = tmpHome();
    const art = (id: string, final: any) => {
      const d = path.join(home, "factory-runs", id, "artifacts");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "final.json"), JSON.stringify(final));
    };
    art("run-stop", { iteration: 1, estado: "stopped", baseBranch: "main", pr: null });
    art("run-ok", { iteration: 1, estado: "ci_passed", pr: { number: 7, url: "https://github.com/o/r/pull/7", commitSha: FACTORY } });
    const runIds = () => ["run-stop", "run-ok"];
    const view = (n: number) => ({ number: n, url: `https://github.com/o/r/pull/${n}`, headRefName: "feat/x", headRefOid: A });
    const link = (id: string, n: number) => linkPr({ rootRunId: id, pr: view(n), note: "hecho a mano", runBranch: "feat/x", runIds });
    expect(link("run-stop", 12)).toMatchObject({ kind: "link", actor: "supervisor", prNumber: 12, sameBranch: true, logged: true });
    expect(link("run-stop", 12).logged).toBe(false);
    expect(() => link("run-ok", 12)).toThrow(/otro run \(run-stop\)/);
    expect(() => link("run-stop", 7)).toThrow(/otro run \(run-ok\)/);
    expect(() => link("run-ok", 7)).toThrow(/lo abrió este run/);
    expect(readOutcomes("run-stop").filter((r) => r.kind === "link")).toHaveLength(1);

    const [final] = prsOfRun("run-stop");
    expect(final).toMatchObject({ linked: true, pr: { number: 12, commitSha: null } });
    const gh = (args: string[]) => (args[0] === "pr" ? JSON.stringify(pr({ url: view(12).url })) : args[2].includes("/pulls/12/commits") ? `${JSON.stringify(c(A))}\n` : "");
    // Never "as delivered" nor "with changes": the factory delivered nothing.
    expect(syncPr({ rootRunId: "run-stop", final, gh }).disposition).toBe("merged_finished_by_supervisor");
    expect(syncPr({ rootRunId: "run-stop", final: { pr: { ...final.pr } }, gh })).toMatchObject({ skipped: "sin PR" });
    appendOutcome("run-stop", decisionRecord({ actor: "human", decision: "approve", final }));
    expect(indexRow("run-stop")).toMatchObject({
      estado: "stopped", prNumber: 12, finishedBy: "supervisor", forgeDisposition: "merged_finished_by_supervisor",
      prs: [{ number: 12, linked: true }], lastDecision: { decision: "approve" },
    });
    // The search over all the runs happens under one lock, so two links cannot both find it free.
    let held = false;
    link("run-stop", 12);
    linkPr({ rootRunId: "run-stop", pr: view(12), runIds: () => ((held = fs.existsSync(path.join(home, "factory-runs", "link.lock"))), []) });
    expect(held).toBe(true);
    // Same PR, other casing: still taken.
    expect(() => linkPr({ rootRunId: "run-ok", pr: { ...view(12), url: "https://github.com/O/R/pull/12" }, runIds })).toThrow(/otro run/);
    // The run opened a PR and stopped (red CI); its work was finished in another one.
    art("run-red", { iteration: 1, estado: "stopped", pr: { number: 8, url: "https://github.com/o/r/pull/8", commitSha: FACTORY } });
    link("run-red", 13);
    expect(indexRow("run-red")).toMatchObject({ prNumber: 13, finishedBy: "supervisor", prs: [{ number: 8 }, { number: 13, linked: true }] });
    expect(indexRow("run-ok")).toMatchObject({ prNumber: 7, finishedBy: "factory", prs: [{ number: 7, linked: false }] });
  });
});

describe("PRs linked by hand, rule by rule", () => {
  const SHA = "a".repeat(40);
  const url = (n: number) => `https://github.com/o/r/pull/${n}`;
  const view = (n: number, over: any = {}) => ({ number: n, url: url(n), headRefName: "feat/x", headRefOid: SHA, ...over });
  const link = (n: number) => ({ kind: "link", actor: "supervisor", prNumber: n, prUrl: url(n), branch: null });
  const art = (home: string, id: string, final: any) => {
    const d = path.join(home, "factory-runs", id, "artifacts");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "final.json"), JSON.stringify(final));
  };

  test("only a known actor links, the branch is compared, and the write goes under the run's lock", () => {
    tmpHome();
    expect(() => linkPr({ rootRunId: "r1", pr: view(3), actor: "robot" })).toThrow(/actor/);
    const locked: string[] = [];
    const lock = (id: string, _root: any, fn: () => any) => (locked.push(id), fn());
    expect(linkPr({ rootRunId: "r1", pr: view(3, { headRefName: "other" }), runBranch: "feat/x", lock })).toMatchObject({ sameBranch: false });
    expect(linkPr({ rootRunId: "r2", pr: view(4), lock }).sameBranch).toBeNull();
    expect(locked).toEqual(["r1", "r2"]);
  });
  test("a link to the PR the run opened itself is not a second PR", () => {
    const home = tmpHome();
    art(home, "run-own", { iteration: 1, pr: { number: 7, url: url(7), commitSha: "f".repeat(40) } });
    appendOutcome("run-own", link(7));
    expect(prsOfRun("run-own")).toHaveLength(1);
    expect(indexRow("run-own")!.prs).toEqual([{ number: 7, disposition: null, revertedBy: null, linked: false }]);
  });
  test("a PR finished by hand is reported as GitHub shows it until it is merged", () => {
    tmpHome();
    const final = { linked: true, iteration: 1, pr: { number: 12, url: url(12), commitSha: null } };
    const gh = (state: string) => (args: string[]) =>
      args[0] === "pr"
        ? JSON.stringify({ state, headRefOid: SHA, mergedAt: null, isDraft: false, url: url(12), baseRefName: "main" })
        : args[2].includes("/pulls/12/commits")
          ? `${JSON.stringify({ sha: SHA, parents: [] })}\n`
          : "";
    expect(syncPr({ rootRunId: "run-x", final, gh: gh("OPEN") }).disposition).toBe("open");
    expect(syncPr({ rootRunId: "run-x", final, gh: gh("CLOSED") }).disposition).toBe("closed_unmerged");
  });
  test("a run's row: no PR means nobody finished it, its own PR beats a linked one, else the last linked", () => {
    const home = tmpHome();
    art(home, "run-none", { iteration: 1, estado: "stopped", pr: null, ampliaciones: [{ path: "a" }, { path: "b" }] });
    art(home, "run-bare", { iteration: 1, estado: "stopped" });
    expect(indexRow("run-none")).toMatchObject({ prNumber: null, finishedBy: null, ampliaciones: 2 });
    expect(indexRow("run-bare")!.ampliaciones).toBeNull();
    appendOutcome("run-none", link(12));
    appendOutcome("run-none", link(13));
    expect(indexRow("run-none")).toMatchObject({ prNumber: 13, finishedBy: "supervisor" });
    art(home, "run-both", { iteration: 1, pr: { number: 7, url: url(7), commitSha: "f".repeat(40) } });
    appendOutcome("run-both", link(20));
    expect(indexRow("run-both")).toMatchObject({ prNumber: 7, finishedBy: "factory", prs: [{ number: 7, linked: false }, { number: 20, linked: true }] });
  });
});
