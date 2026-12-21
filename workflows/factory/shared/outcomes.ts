// What happened to a run's PR after the factory finished: an append-only log per run
// (<runs>/<rootRunId>/outcomes.jsonl) that final.json never absorbs. Three writers:
// - "forge": a deterministic read of the PR on GitHub (scripts/outcomes.ts sync, 0 tokens);
// - "supervisor": the agent that runs the factory, when it acts on the PR;
// - "human": Santi, when he wants to leave his own verdict.
// "Merged as is" is never taken from the supervisor's word: the forge record compares the PR's head
// right before the merge with the commit the factory delivered (the merge commit would mislead
// with squash or rebase).
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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
// `pr` is `gh pr view --json state,mergedAt,closedAt,headRefOid,mergeCommit,commits,isDraft,url`.
export function forgeObservation(pr, factoryCommitSha) {
  const commits = (Array.isArray(pr?.commits) ? pr.commits : []).map((c) => c.oid).filter(Boolean);
  const idx = commits.indexOf(factoryCommitSha);
  // Commits after the factory's, or all of them if the factory's commit is no longer in the PR (force-push).
  const extra = idx >= 0 ? commits.length - idx - 1 : commits.length;
  const state = String(pr?.state || "").toUpperCase();
  const asDelivered = pr?.headRefOid === factoryCommitSha;
  const disposition =
    state === "MERGED" ? (asDelivered ? "merged_as_is" : "merged_with_changes") : state === "CLOSED" ? "closed_unmerged" : "open";
  return {
    prState: state.toLowerCase() || "unknown",
    disposition,
    draft: typeof pr?.isDraft === "boolean" ? pr.isDraft : null,
    headSha: pr?.headRefOid || null,
    mergeCommitSha: pr?.mergeCommit?.oid || null,
    extraCommitsAfterFactory: extra,
    factoryCommitInPr: idx >= 0,
    mergedAt: pr?.mergedAt || null,
    closedAt: pr?.closedAt || null,
    evidenceUrl: pr?.url || null,
  };
}

// A merged PR undone later: a commit on the base branch that reverts its merge commit
// (`git revert`) or GitHub's Revert button ("Reverts owner/repo#N").
export function revertOf(commitMessages, { mergeCommitSha, repo, prNumber }) {
  for (const m of commitMessages || []) {
    const msg = String(m?.message ?? m ?? "");
    if (mergeCommitSha && msg.includes(`This reverts commit ${mergeCommitSha}`)) return m?.sha || true;
    if (repo && prNumber && new RegExp(`\\bReverts ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#${prNumber}\\b`).test(msg)) return m?.sha || true;
  }
  return null;
}

// Append a forge record only when something changed since the last one (sync is idempotent).
export function forgeRecordIfChanged(previous, observation, { iteration, prNumber, factoryCommitSha, revertSha = null }) {
  const lastForge = [...(previous || [])].reverse().find((r) => r.kind === "forge" && r.prNumber === prNumber);
  const record = { kind: "forge", actor: "forge", iteration, prNumber, factoryCommitSha, ...observation, revertedBy: revertSha || null };
  const key = (r) => JSON.stringify([r.prState, r.disposition, r.headSha, r.mergeCommitSha, r.draft, r.extraCommitsAfterFactory, r.revertedBy]);
  if (lastForge && key(lastForge) === key(record)) return null;
  return record;
}
