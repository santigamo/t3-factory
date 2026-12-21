// What happened to a run's PR after the factory finished: an append-only log per run
// (<runs>/<rootRunId>/outcomes.jsonl) that final.json never absorbs. Three writers:
// - "forge": a deterministic read of the PR on GitHub (scripts/outcomes.ts sync, 0 tokens);
// - "supervisor": the agent that runs the factory, when it acts on the PR;
// - "human": the person who owns the repo, leaving their own verdict.
// "Merged as is" is never taken from the supervisor's word: the forge record compares the PR's head
// right before the merge with the commit the factory delivered (the merge commit would mislead
// with squash or rebase).
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRunsRoot } from "./paths.ts";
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

// A supervisor's or the human's decision on the PR. Validated so the log stays analysable.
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

// A PR the factory did not open, tied to the run whose work the supervisor finished by hand. `pr` is
// `gh pr view <n> --json number,url,state,headRefName,headRefOid`.
export function linkRecord({ actor = "supervisor", actorId = null, note = null, pr, runBranch = null }) {
  if (!ACTORS.includes(actor)) throw new Error(`actor debe ser ${ACTORS.join(" | ")}`);
  const ref = prRef(pr?.url);
  if (!ref) throw new Error("No se pudo leer el PR en GitHub");
  return {
    kind: "link",
    actor,
    actorId,
    prNumber: ref.number,
    prUrl: pr.url,
    branch: pr.headRefName || null,
    // Whether the PR comes from the run's own branch (its worktree) or from another one.
    sameBranch: runBranch && pr.headRefName ? pr.headRefName === runBranch : null,
    headShaAtLink: pr.headRefOid || null,
    note: note ? String(note).slice(0, 1000) : null,
  };
}

// The PRs linked by hand, shaped like a final.json so sync and record treat them alike. They have no
// commit of the factory's: nothing in them counts as delivered as is.
export function linkedFinals(rootRunId, runsRoot = undefined) {
  const own = new Set(runFinals(rootRunId, runsRoot).map((f) => prKey(f?.pr?.url)).filter(Boolean));
  const last = runFinals(rootRunId, runsRoot).pop() || null;
  const byUrl = new Map();
  for (const r of readOutcomes(rootRunId, runsRoot)) {
    if (r.kind !== "link" || own.has(prKey(r.prUrl)) || byUrl.has(prKey(r.prUrl))) continue;
    byUrl.set(prKey(r.prUrl), { iteration: last?.iteration ?? null, baseBranch: last?.baseBranch ?? null, linked: true, pr: { number: r.prNumber, url: r.prUrl, commitSha: null } });
  }
  return [...byUrl.values()];
}

// Every PR that is a result of the run: the factory's first, then the linked ones.
export const prsOfRun = (rootRunId, runsRoot = undefined) => [...finalsByPr(rootRunId, runsRoot), ...linkedFinals(rootRunId, runsRoot)];

// Tie a PR to a run, once. `runIds()` lists all the runs: one PR is the result of one run only, so the
// search and the write share a lock over all of them (two links of the same PR cannot both pass).
export function linkPr({ rootRunId, pr, actor, actorId, note, runBranch, runIds = () => [], runsRoot = getRunsRoot(), lock = withRunLock }) {
  const record = linkRecord({ actor, actorId, note, pr, runBranch });
  const has = (id) => prsOfRun(id, runsRoot).find((f) => prKey(f.pr.url) === prKey(record.prUrl));
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  return withFileLock(join(runsRoot, "link.lock"), () => {
    const owner = runIds().find((id) => id !== rootRunId && has(id));
    if (owner) throw new Error(`El PR #${record.prNumber} ya es de otro run (${owner})`);
    return lock(rootRunId, runsRoot, () => {
      const mine = has(rootRunId);
      if (mine && !mine.linked) throw new Error(`El PR #${record.prNumber} lo abrió este run: no hace falta enlazarlo`);
      return mine ? { rootRunId, pr: record.prNumber, logged: false } : { ...appendOutcome(rootRunId, record, runsRoot), logged: true };
    });
  });
}

// The PR as GitHub sees it now, against what the factory delivered.
// `pr` is `gh pr view --json state,mergedAt,closedAt,headRefOid,mergeCommit,isDraft,url,baseRefName`.
// `prCommits` is the PR's full commit list with parents (REST, paginated): `[{ sha, parents: [sha] }]`.
// "Update branch" adds merge commits that only bring the base in. Such a run is a candidate for
// `merged_after_base_update` only when the history is exactly the factory's commit followed by a
// straight chain of merges whose other parent comes from outside the PR, ending at the merged head;
// syncPr then checks the net change still equals the factory's (a hand-resolved conflict does not).
// What each PR commit carries into the log: enough to tell later who changed what after the factory.
const PR_COMMIT_JQ =
  '.[] | {sha, parents: [.parents[].sha], author: (.author.login // .commit.author.name), committedAt: .commit.committer.date, subject: (.commit.message | split("\\n")[0])} | @json';
export const MAX_LOGGED_COMMITS = 100;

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
    // Who changed what after the factory (or the whole PR after a force-push), for later analysis.
    commitsAfterFactory: after.slice(0, MAX_LOGGED_COMMITS).map((c) => ({
      sha: c.sha,
      parents: Array.isArray(c.parents) ? c.parents : [],
      author: c.author ?? null,
      committedAt: c.committedAt ?? null,
      subject: typeof c.subject === "string" ? c.subject.slice(0, 200) : null,
    })),
    mergedAt: pr?.mergedAt || null,
    closedAt: pr?.closedAt || null,
    evidenceUrl: pr?.url || null,
  };
}

// GitHub's compare API lists at most 300 files: beyond that it cannot be verified.
export const COMPARE_FILE_LIMIT = 300;

// GitHub's per-file patch starts at the first @@ hunk: no ---/+++ headers to skip.
function changedLines(patch) {
  return String(patch)
    .split("\n")
    .filter((l) => l.startsWith("+") || l.startsWith("-"));
}

// The merges only brought the base in: every file the factory delivered ends up the same in the net
// change, with the same added and removed lines. The blob shortcut holds only for files added or
// removed in both: for a modified file the blob is just the final content, and keeping the factory's
// side of a conflict (undoing the base's change) leaves the same blob. Anything unverifiable (binary
// or huge file without patch, truncated list) is not verified.
export function sameNetChange(factoryFiles, netFiles) {
  if (!Array.isArray(factoryFiles) || !Array.isArray(netFiles) || factoryFiles.length === 0) return false;
  if (factoryFiles.length >= COMPARE_FILE_LIMIT || netFiles.length >= COMPARE_FILE_LIMIT) return false;
  if (factoryFiles.length !== netFiles.length) return false;
  const net = new Map(netFiles.map((f) => [f.filename, f]));
  for (const f of factoryFiles) {
    const n = net.get(f.filename);
    if (!n || n.status !== f.status || (n.previous_filename ?? null) !== (f.previous_filename ?? null)) return false;
    if ((f.status === "added" || f.status === "removed") && f.sha && f.sha === n.sha) continue;
    if (typeof f.patch !== "string" || typeof n.patch !== "string") return false;
    if (JSON.stringify(changedLines(f.patch)) !== JSON.stringify(changedLines(n.patch))) return false;
  }
  return true;
}

// Where the factory's delivered change starts: the base tip of the last base merge before its commit
// (iteration 2 after an earlier update), or the parent of the PR's first commit.
export function deliveredStart(prCommits, factoryCommitSha) {
  const commits = (Array.isArray(prCommits) ? prCommits : []).filter((c) => c?.sha);
  const idx = commits.findIndex((c) => c.sha === factoryCommitSha);
  if (idx < 0) return null;
  const inPr = new Set(commits.map((c) => c.sha));
  for (let i = idx; i >= 0; i--) {
    const c = commits[i];
    if (Array.isArray(c.parents) && c.parents.length === 2 && !inPr.has(c.parents[1])) return c.parents[1];
  }
  return commits[0]?.parents?.[0] || null;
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
      // Records from before commits were logged get them once.
      Array.isArray(r.commitsAfterFactory) ? r.commitsAfterFactory.length : 0,
    ]);
  if (lastForge && key(lastForge) === key(record)) return null;
  return record;
}

// owner/repo and number from a PR URL.
export function prRef(url) {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(String(url || ""));
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

// The same PR whatever the casing of its URL.
export function prKey(url) {
  const ref = prRef(url);
  return ref ? `${ref.repo.toLowerCase()}#${ref.number}` : null;
}

// Reverts are looked for during this window after the merge; older merged PRs are not re-read.
export const REVERT_WINDOW_DAYS = 30;

// One run, one PR: read it on GitHub through `gh` (injected) and log what changed. All network
// reads happen first; the per-run lock only covers read-dedupe-append, a few milliseconds.
export function syncPr({ rootRunId, final, gh, runsRoot = undefined, lock = withRunLock, now = Date.now() }) {
  const ref = prRef(final?.pr?.url);
  if (!ref || (!final?.pr?.commitSha && !final?.linked)) return { rootRunId, skipped: "sin PR" };
  const pr = JSON.parse(gh(["pr", "view", final.pr.url, "--json", "state,mergedAt,closedAt,headRefOid,mergeCommit,isDraft,url,baseRefName"]));
  const prCommits = ghLines(gh, ["api", "--paginate", `repos/${ref.repo}/pulls/${ref.number}/commits?per_page=100`, "--jq", PR_COMMIT_JQ]);
  let obs = forgeObservation(pr, final.pr.commitSha, prCommits);
  if (obs.baseUpdateCandidate && String(pr?.state || "").toUpperCase() === "MERGED") {
    let verified = false;
    try {
      // What the factory delivered as a whole: from the PR's starting point to its commit (one commit
      // in a first iteration, several after review fixes).
      const start = deliveredStart(prCommits, final.pr.commitSha);
      if (!start) throw new Error("PR sin punto de partida");
      const fields = "[.files[] | {filename, previous_filename, status, sha, patch}]";
      const factoryFiles = JSON.parse(gh(["api", `repos/${ref.repo}/compare/${start}...${final.pr.commitSha}`, "--jq", fields]));
      const netFiles = JSON.parse(gh(["api", `repos/${ref.repo}/compare/${obs.lastBaseTip}...${obs.headSha}`, "--jq", fields]));
      verified = sameNetChange(factoryFiles, netFiles);
    } catch {
      verified = false; // cannot verify: count it as someone's change
    }
    obs = forgeObservation(pr, final.pr.commitSha, prCommits, { baseUpdateVerified: verified });
  }
  // The supervisor finished it: every commit is someone's, and that is not a change to a delivery.
  if (final.linked && obs.disposition.startsWith("merged")) obs = { ...obs, disposition: "merged_finished_by_supervisor" };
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

const LOCK_TTL_MS = 120000;

function lockIsStale(lockPath) {
  let held = null;
  try {
    held = JSON.parse(readFileSync(lockPath, "utf8") || "null");
  } catch {
    held = null; // unreadable: only its age can tell
  }
  if (Number.isInteger(held?.pid)) {
    try {
      process.kill(held.pid, 0);
    } catch (err) {
      if (err?.code === "ESRCH") return true; // its process is gone
    }
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_TTL_MS;
  } catch {
    return false; // gone meanwhile: just retry
  }
}

// Remove the lock if it is stale: one remover per lock inode, and the staleness is judged only while
// holding that remover's mark and with the lock still being the same file. Returns whether it removed it.
// Known window, accepted: if a remover's mark is itself orphaned (>2 min) and two processes clear it at
// the same instant, both can remove, and the second may delete the first's new lock. At worst two syncs
// run together and append a duplicate forge record to the append-only log; nothing is lost.
function reapStale(lockPath) {
  let ino;
  try {
    ino = statSync(lockPath).ino;
  } catch {
    return false;
  }
  const reaper = `${lockPath}.reap.${ino}`;
  try {
    if (Date.now() - statSync(reaper).mtimeMs > LOCK_TTL_MS) rmSync(reaper, { force: true }); // left by a dead reaper
  } catch {
    // no reaper yet
  }
  let fd;
  try {
    fd = openSync(reaper, "wx", 0o600);
  } catch {
    return false; // someone else is reaping this one
  }
  try {
    if (statSync(lockPath).ino === ino && lockIsStale(lockPath)) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } catch {
    return false; // gone meanwhile
  } finally {
    closeSync(fd);
    rmSync(reaper, { force: true });
  }
}

// Exclusive per-run lock. The lock file appears whole and at once (written aside, then hard-linked
// into place, which fails if one exists). A stale lock (dead process, or older than 2 minutes while
// the guarded section takes milliseconds) is reaped; the holder removes only its own lock.
export function withRunLock(rootRunId, runsRoot, fn, opts = {}) {
  const dir = getRunDir(rootRunId, runsRoot);
  if (!dir) throw new Error(`rootRunId inválido: ${rootRunId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLock(join(dir, "outcomes.lock"), fn, opts);
}

// The same exclusive lock on any lock file (the global run index uses one too).
export function withFileLock(lockPath, fn, { attempts = 100 } = {}) {
  const token = randomUUID();
  const tmp = `${lockPath}.${token}.tmp`;
  let ino = null;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  const tmpIno = statSync(tmp).ino; // the lock, once linked, is this same file
  try {
    for (let i = 0; i < attempts && ino === null; i++) {
      try {
        linkSync(tmp, lockPath);
        ino = tmpIno;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        if (!reapStale(lockPath)) sleepMs(50);
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  if (ino === null) throw new Error(`ocupado por otro proceso (${lockPath})`);
  try {
    return fn();
  } finally {
    try {
      if (statSync(lockPath).ino === ino && JSON.parse(readFileSync(lockPath, "utf8")).token === token) rmSync(lockPath, { force: true });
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
    if (!f) continue;
    // The report of a round back is also at the root: the same one, not another iteration.
    if (first && out[0] === first && f.iteration === first.iteration) out.shift();
    out.push(f);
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
