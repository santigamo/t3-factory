#!/usr/bin/env node
// What happened to the factory's PRs after the run (append-only outcomes.jsonl per run).
//
//   bun run outcomes sync [rootRunId…]          read each run's PR on GitHub and log changes (0 tokens)
//   bun run outcomes record <rootRunId> --decision approve|request_changes|close|defer
//        [--reason scope|bug|design|tests|ci_flake|superseded|duplicate|other] [--note "…"]
//        [--actor supervisor|human] [--actor-id <who>]
//   bun run outcomes show <rootRunId>
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendOutcome,
  decisionRecord,
  forgeObservation,
  forgeRecordIfChanged,
  readOutcomes,
  revertOf,
} from "../workflows/factory/shared/outcomes.ts";
import { getRunsRoot } from "../workflows/factory/shared/paths.ts";
import { ghRunner } from "../workflows/factory/stages/validation/publish.ts";

const [cmd, ...rest] = process.argv.slice(2);

function flag(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] ?? null : null;
}

function runDir(rootRunId) {
  return join(getRunsRoot(), rootRunId);
}

function readJson(p) {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

// The newest iteration's final report of a run.
export function latestFinal(rootRunId) {
  const art = join(runDir(rootRunId), "artifacts");
  if (!existsSync(art)) return null;
  const iters = readdirSync(art).map((d) => /^iter-(\d+)$/.exec(d)?.[1]).filter(Boolean).map(Number).sort((a, b) => b - a);
  for (const n of iters) {
    const f = readJson(join(art, `iter-${n}`, "final.json"));
    if (f) return f;
  }
  return readJson(join(art, "final.json"));
}

function syncOne(rootRunId) {
  const final = latestFinal(rootRunId);
  if (!final?.pr?.number) return { rootRunId, skipped: "sin PR" };
  const manifest = readJson(join(runDir(rootRunId), "manifest.json"));
  const project = manifest?.project;
  if (!project || !existsSync(project)) return { rootRunId, skipped: "proyecto no encontrado" };
  const gh = ghRunner(project);
  const pr = JSON.parse(gh(["pr", "view", String(final.pr.number), "--json", "state,mergedAt,closedAt,headRefOid,mergeCommit,commits,isDraft,url"]));
  const obs = forgeObservation(pr, final.pr.commitSha);
  let revertSha = null;
  if (obs.disposition.startsWith("merged") && obs.mergedAt && final.baseBranch) {
    const repo = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
    const commits = JSON.parse(
      gh(["api", `repos/${repo}/commits?sha=${encodeURIComponent(final.baseBranch)}&since=${encodeURIComponent(obs.mergedAt)}&per_page=100`]) || "[]",
    ).map((c) => ({ sha: c.sha, message: c.commit?.message || "" }));
    const hit = revertOf(commits, { mergeCommitSha: obs.mergeCommitSha, repo, prNumber: final.pr.number });
    revertSha = hit === true ? "unknown" : hit;
  }
  const record = forgeRecordIfChanged(readOutcomes(rootRunId), obs, {
    iteration: final.iteration,
    prNumber: final.pr.number,
    factoryCommitSha: final.pr.commitSha,
    revertSha,
  });
  if (record) appendOutcome(rootRunId, record);
  return { rootRunId, pr: final.pr.number, disposition: obs.disposition, reverted: Boolean(revertSha), logged: Boolean(record) };
}

function allRunsWithPr() {
  const root = getRunsRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((id) => latestFinal(id)?.pr?.number);
}

try {
  if (cmd === "sync") {
    const ids = rest.filter((a) => !a.startsWith("--"));
    for (const id of ids.length ? ids : allRunsWithPr()) {
      try {
        console.log(JSON.stringify(syncOne(id)));
      } catch (err) {
        console.log(JSON.stringify({ rootRunId: id, error: String(err?.message || err).slice(0, 300) }));
      }
    }
  } else if (cmd === "record") {
    const id = rest[0];
    const final = id ? latestFinal(id) : null;
    if (!final) throw new Error(`No hay final.json para ${id || "(falta rootRunId)"}`);
    const rec = decisionRecord({
      actor: flag("actor") || "supervisor",
      actorId: flag("actor-id"),
      decision: flag("decision"),
      reasonCode: flag("reason"),
      note: flag("note"),
      final,
    });
    console.log(JSON.stringify(appendOutcome(id, rec)));
  } else if (cmd === "show") {
    for (const r of readOutcomes(rest[0])) console.log(JSON.stringify(r));
  } else {
    console.error("Uso: outcomes sync [rootRunId…] | record <rootRunId> --decision … | show <rootRunId>");
    process.exit(2);
  }
} catch (err) {
  console.error(`[error] ${err?.message || err}`);
  process.exit(1);
}
