// What happened to a run's PR after the factory finished: an append-only log per run
// (<runs>/<rootRunId>/outcomes.jsonl) that final.json never absorbs. Three writers:
// - "forge": a deterministic read of the PR on GitHub (scripts/outcomes.ts sync, 0 tokens);
// - "supervisor": the agent that runs the factory, when it acts on the PR;
// - "human": Santi, when he wants to leave his own verdict.
// "Merged as is" is never taken from the supervisor's word: the forge record compares the PR's head
// right before the merge with the commit the factory delivered (the merge commit would mislead
// with squash or rebase).
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { getRunDir } from "./telemetry.ts";

export const OUTCOME_SCHEMA_VERSION = 1;
export const DECISIONS = ["approve", "request_changes", "close", "defer"];
export const REASON_CODES = ["scope", "bug", "design", "tests", "ci_flake", "superseded", "duplicate", "other"];
export const ACTORS = ["supervisor", "human"];

function outcomesPath(rootRunId, runsRoot) {
  const dir = getRunDir(rootRunId, runsRoot);
  return dir ? join(dir, "outcomes.jsonl") : null;
}

export function readOutcomes(rootRunId, runsRoot = undefined) {
  const p = outcomesPath(rootRunId, runsRoot);
  if (!p || !existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function appendOutcome(rootRunId, record, runsRoot = undefined) {
  const dir = getRunDir(rootRunId, runsRoot);
  if (!dir) throw new Error(`rootRunId inválido: ${rootRunId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const line = { schemaVersion: OUTCOME_SCHEMA_VERSION, eventId: randomUUID(), observedAt: new Date().toISOString(), rootRunId, ...record };
  appendFileSync(join(dir, "outcomes.jsonl"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  return line;
}

// A supervisor's or Santi's decision on the PR. Validated so the log stays analysable.
export function decisionRecord({ actor, actorId = null, decision, reasonCode = null, note = null, final }) {
  if (!ACTORS.includes(actor)) throw new Error(`actor debe ser ${ACTORS.join(" | ")}`);
  if (!DECISIONS.includes(decision)) throw new Error(`decision debe ser ${DECISIONS.join(" | ")}`);
  if (reasonCode !== null && !REASON_CODES.includes(reasonCode)) throw new Error(`reasonCode debe ser ${REASON_CODES.join(" | ")}`);
  if ((decision === "close" || decision === "request_changes") && !reasonCode) throw new Error(`${decision} necesita reasonCode`);
  return {
    kind: "decision",
    actor,
    actorId,
    iteration: final?.iteration ?? null,
    prNumber: final?.pr?.number ?? null,
    factoryCommitSha: final?.pr?.commitSha ?? null,
    decision,
    reasonCode,
    note: note ? String(note).slice(0, 1000) : null,
  };
}

// The PR as GitHub sees it now, against what the factory delivered.
// `pr` is `gh pr view --json state,mergedAt,closedAt,headRefOid,mergeCommit,isDraft,url,baseRefName`.
// `prCommits` is the PR's full commit list with parents (REST, paginated): `[{ sha, parents: [sha] }]`.
// "Update branch" adds merge commits that only bring the base in. Such a run is a candidate for
// `merged_after_base_update` only when the history is exactly the factory's commit followed by a
// straight chain of merges whose other parent comes from outside the PR, ending at the merged head;
// syncPr then checks the net change still equals the factory's (a hand-resolved conflict does not).
export function forgeObservation(pr, factoryCommitSha, prCommits = [], { baseUpdateVerified = null } = {}) {
  const commits = (Array.isArray(prCommits) ? prCommits : []).filter((c) => c?.sha);
  const idx = factoryCommitSha ? commits.findIndex((c) => c.sha === factoryCommitSha) : -1;
  // Commits after the factory's, or all of them if the factory's commit is no longer in the PR (force-push).
  const after = idx >= 0 ? commits.slice(idx + 1) : commits;
  const inPr = new Set(commits.map((c) => c.sha));
  const baseMerges = after.filter((c) => Array.isArray(c.parents) && c.parents.length > 1).length;
  let prev = factoryCommitSha;
  const straightBaseMerges =
    idx >= 0 &&
    idx === commits.length - 1 - after.length &&
    after.length > 0 &&
    after.every((c) => {
      const ok = Array.isArray(c.parents) && c.parents.length === 2 && c.parents[0] === prev && !inPr.has(c.parents[1]);
      prev = c.sha;
      return ok;
    }) &&
    after[after.length - 1].sha === pr?.headRefOid;
  const state = String(pr?.state || "").toUpperCase();
  const asDelivered = Boolean(factoryCommitSha) && pr?.headRefOid === factoryCommitSha;
  const disposition =
    state === "MERGED"
      ? asDelivered
        ? "merged_as_is"
        : straightBaseMerges && baseUpdateVerified === true
          ? "merged_after_base_update"
          : "merged_with_changes"
      : state === "CLOSED"
        ? "closed_unmerged"
        : "open";
  return {
    prState: state.toLowerCase() || "unknown",
    disposition,
    draft: typeof pr?.isDraft === "boolean" ? pr.isDraft : null,
    baseBranch: pr?.baseRefName || null,
    headSha: pr?.headRefOid || null,
    mergeCommitSha: pr?.mergeCommit?.oid || null,
    extraCommitsAfterFactory: after.length,
    baseMergesAfterFactory: baseMerges,
    baseUpdateCandidate: straightBaseMerges,
    // The other parent of the last base merge: the base tip the PR was brought up to.
    lastBaseTip: straightBaseMerges ? after[after.length - 1].parents[1] : null,
    factoryCommitInPr: idx >= 0,
    mergedAt: pr?.mergedAt || null,
    closedAt: pr?.closedAt || null,
    evidenceUrl: pr?.url || null,
  };
}

// Same files with the same added/removed line counts: the merges brought the base in and nothing
// else. A hand-resolved conflict or an edit inside a merge changes some count.
export function sameNetChange(factoryFiles, netFiles) {
  const norm = (fs) =>
    JSON.stringify(
      (Array.isArray(fs) ? fs : [])
        .map((f) => [f.filename, f.status, f.additions, f.deletions])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  return Array.isArray(factoryFiles) && Array.isArray(netFiles) && factoryFiles.length > 0 && norm(factoryFiles) === norm(netFiles);
}

const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A merged PR undone later: a commit on the base branch that reverts its merge commit
// (`git revert`) or names the PR ("Reverts owner/repo#N", "Reverts #N", any case).
export function revertOf(commitMessages, { mergeCommitSha, repo, prNumber }) {
  const byPr = prNumber ? new RegExp(`\\bReverts\\s+(?:${repo ? escapeRe(repo) : "[\\w.-]+/[\\w.-]+"})?#${prNumber}\\b`, "i") : null;
  for (const m of commitMessages || []) {
    const msg = String(m?.message ?? m ?? "");
    if (mergeCommitSha && msg.toLowerCase().includes(`this reverts commit ${mergeCommitSha.toLowerCase()}`)) return m?.sha || true;
    if (byPr && byPr.test(msg)) return m?.sha || true;
  }
  return null;
}

export function lastForgeRecord(previous, prNumber) {
  return [...(previous || [])].reverse().find((r) => r.kind === "forge" && r.prNumber === prNumber) || null;
}

// Append a forge record only when something changed since the last one (sync is idempotent).
// A revert, once seen, stays: a later sync that cannot see it again (older than the commits it
// reads, or the check failed) never turns it back into null. `revertSha === undefined` = not checked.
export function forgeRecordIfChanged(previous, observation, { iteration, prNumber, factoryCommitSha, revertSha = undefined }) {
  const lastForge = lastForgeRecord(previous, prNumber);
  const revertedBy = lastForge?.revertedBy || revertSha || null;
  const record = { kind: "forge", actor: "forge", iteration, prNumber, factoryCommitSha, ...observation, revertedBy };
  const key = (r) =>
    JSON.stringify([
      r.iteration,
      r.factoryCommitSha,
      r.prState,
      r.disposition,
      r.headSha,
      r.mergeCommitSha,
      r.draft,
      r.extraCommitsAfterFactory,
      r.factoryCommitInPr,
      r.revertedBy,
    ]);
  if (lastForge && key(lastForge) === key(record)) return null;
  return record;
}

// owner/repo and number from a PR URL.
export function prRef(url) {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(String(url || ""));
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

// Reverts are looked for during this window after the merge; older merged PRs are not re-read.
export const REVERT_WINDOW_DAYS = 30;

// One run, one PR: read it on GitHub through `gh` (injected) and log what changed. All network
// reads happen first; the per-run lock only covers read-dedupe-append, a few milliseconds.
export function syncPr({ rootRunId, final, gh, runsRoot = undefined, lock = withRunLock, now = Date.now() }) {
  const ref = prRef(final?.pr?.url);
  if (!ref || !final?.pr?.commitSha) return { rootRunId, skipped: "sin PR" };
  const pr = JSON.parse(gh(["pr", "view", final.pr.url, "--json", "state,mergedAt,closedAt,headRefOid,mergeCommit,isDraft,url,baseRefName"]));
  const prCommits = ghLines(gh, ["api", "--paginate", `repos/${ref.repo}/pulls/${ref.number}/commits?per_page=100`, "--jq", ".[] | {sha, parents: [.parents[].sha]} | @json"]);
  let obs = forgeObservation(pr, final.pr.commitSha, prCommits);
  if (obs.baseUpdateCandidate && String(pr?.state || "").toUpperCase() === "MERGED") {
    let verified = false;
    try {
      // What the factory delivered as a whole: from the PR's starting point to its commit (one commit
      // in a first iteration, several after review fixes).
      const start = prCommits[0]?.parents?.[0];
      if (!start) throw new Error("PR sin punto de partida");
      const factoryFiles = JSON.parse(gh(["api", `repos/${ref.repo}/compare/${start}...${final.pr.commitSha}`, "--jq", "[.files[] | {filename, status, additions, deletions}]"]));
      const netFiles = JSON.parse(gh(["api", `repos/${ref.repo}/compare/${obs.lastBaseTip}...${obs.headSha}`, "--jq", "[.files[] | {filename, status, additions, deletions}]"]));
      verified = sameNetChange(factoryFiles, netFiles);
    } catch {
      verified = false; // cannot verify: count it as someone's change
    }
    obs = forgeObservation(pr, final.pr.commitSha, prCommits, { baseUpdateVerified: verified });
  }
  const seenBefore = readOutcomes(rootRunId, runsRoot);
  let revertSha = undefined;
  const base = obs.baseBranch || final.baseBranch;
  const recent = obs.mergedAt && now - Date.parse(obs.mergedAt) < REVERT_WINDOW_DAYS * 86400000;
  if (obs.disposition.startsWith("merged") && base && recent && !lastForgeRecord(seenBefore, ref.number)?.revertedBy) {
    try {
      const commits = ghLines(gh, ["api", "--paginate", `repos/${ref.repo}/commits?sha=${encodeURIComponent(base)}&since=${encodeURIComponent(obs.mergedAt)}&per_page=100`, "--jq", ".[] | {sha, message: .commit.message} | @json"]);
      const hit = revertOf(commits, { mergeCommitSha: obs.mergeCommitSha, repo: ref.repo, prNumber: ref.number });
      revertSha = hit === true ? "unknown" : hit;
    } catch {
      revertSha = undefined; // could not check: leave whatever was known
    }
  }
  return lock(rootRunId, runsRoot, () => {
    const previous = readOutcomes(rootRunId, runsRoot);
    const record = forgeRecordIfChanged(previous, obs, { iteration: final.iteration ?? null, prNumber: ref.number, factoryCommitSha: final.pr.commitSha, revertSha });
    if (record) appendOutcome(rootRunId, record, runsRoot);
    return { rootRunId, pr: ref.number, disposition: obs.disposition, reverted: Boolean(record?.revertedBy ?? lastForgeRecord(previous, ref.number)?.revertedBy), logged: Boolean(record) };
  });
}

function ghLines(gh, args) {
  return String(gh(args) || "")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lockPath) {
  try {
    const held = JSON.parse(readFileSync(lockPath, "utf8") || "{}");
    if (Number.isInteger(held.pid)) {
      try {
        process.kill(held.pid, 0);
      } catch (err) {
        if (err?.code === "ESRCH") return true; // its process is gone
      }
    }
    return Date.now() - statSync(lockPath).mtimeMs > 120000;
  } catch {
    return false; // gone or half-written: retry
  }
}

// Exclusive per-run lock (O_EXCL file holding pid + token). A lock whose process is dead, or older
// than 2 minutes, is taken over; only the holder's own token is ever removed.
export function withRunLock(rootRunId, runsRoot, fn) {
  const dir = getRunDir(rootRunId, runsRoot);
  if (!dir) throw new Error(`rootRunId inválido: ${rootRunId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = join(dir, "outcomes.lock");
  const token = randomUUID();
  let held = false;
  for (let i = 0; i < 100 && !held; i++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, token }));
      closeSync(fd);
      held = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (lockIsStale(lockPath)) rmSync(lockPath, { force: true });
      else sleepMs(50);
    }
  }
  if (!held) throw new Error(`outcomes.jsonl ocupado por otro proceso (${lockPath})`);
  try {
    return fn();
  } finally {
    try {
      if (JSON.parse(readFileSync(lockPath, "utf8")).token === token) rmSync(lockPath, { force: true });
    } catch {
      // already gone
    }
  }
}

function readJsonFile(p) {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

// Every final.json of a run, oldest iteration first.
export function runFinals(rootRunId, runsRoot = undefined) {
  const dir = getRunDir(rootRunId, runsRoot);
  const art = dir ? join(dir, "artifacts") : null;
  if (!art || !existsSync(art)) return [];
  const out = [];
  const first = readJsonFile(join(art, "final.json"));
  if (first) out.push(first);
  const iters = readdirSync(art).map((d) => /^iter-(\d+)$/.exec(d)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  for (const n of iters) {
    const f = readJsonFile(join(art, `iter-${n}`, "final.json"));
    if (f) out.push(f);
  }
  return out;
}

// The newest final.json for each PR a run opened (iteration 2 may stop before its PR, or open another).
export function finalsByPr(rootRunId, runsRoot = undefined) {
  const byPr = new Map();
  for (const f of runFinals(rootRunId, runsRoot)) {
    if (!f?.pr?.number) continue;
    byPr.delete(f.pr.number); // re-insert: the PR touched last comes last
    byPr.set(f.pr.number, f);
  }
  return [...byPr.values()];
}
