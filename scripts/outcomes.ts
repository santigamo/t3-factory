#!/usr/bin/env node
// What happened to the factory's PRs after the run (append-only outcomes.jsonl per run).
//
//   bun run outcomes sync [rootRunId…]          read each run's PRs on GitHub and log changes (0 tokens)
//   bun run outcomes record <rootRunId> --decision approve|request_changes|close|defer
//        [--reason scope|bug|design|tests|ci_flake|superseded|duplicate|other] [--note "…"]
//        [--actor supervisor|human] [--actor-id <who>] [--pr <number>]
//   bun run outcomes show <rootRunId>
//   bun run outcomes index                      rebuild <runs>/index.jsonl (sync and record also do it)
import { existsSync, readdirSync } from "node:fs";
import { appendOutcome, decisionRecord, finalsByPr, readOutcomes, syncPr } from "../workflows/factory/shared/outcomes.ts";
import { getRunsRoot } from "../workflows/factory/shared/paths.ts";
import { writeRunsIndex } from "../workflows/factory/shared/runs-index.ts";
import { getRunDir } from "../workflows/factory/shared/telemetry.ts";
import { ghRunner } from "../workflows/factory/stages/validation/publish.ts";

const USAGE = "Uso: outcomes sync [rootRunId…] | record <rootRunId> --decision … | show <rootRunId> | index";
const [cmd, ...rest] = process.argv.slice(2);

// --name value or --name=value; a missing value is an error, never the next flag.
function flag(name) {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === `--${name}`) {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`--${name} necesita un valor`);
      return v;
    }
    if (rest[i].startsWith(`--${name}=`)) {
      const v = rest[i].slice(name.length + 3);
      if (!v) throw new Error(`--${name} necesita un valor`);
      return v;
    }
  }
  return null;
}

function runId(id) {
  if (!id || !getRunDir(id) || !existsSync(getRunDir(id))) throw new Error(`Run no encontrado: ${id || "(falta rootRunId)"}`);
  return id;
}

try {
  if (cmd === "sync") {
    const ids = rest.filter((a) => !a.startsWith("--"));
    const all = existsSync(getRunsRoot()) ? readdirSync(getRunsRoot(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
    const gh = ghRunner(process.cwd());
    for (const id of ids.length ? ids : all) {
      for (const final of finalsByPr(id)) {
        try {
          console.log(JSON.stringify(syncPr({ rootRunId: id, final, gh })));
        } catch (err) {
          console.log(JSON.stringify({ rootRunId: id, pr: final.pr.number, error: String(err?.message || err).slice(0, 300) }));
        }
      }
    }
    console.error(`[index] ${JSON.stringify(writeRunsIndex())}`);
  } else if (cmd === "record") {
    const id = runId(rest[0]);
    const want = flag("pr");
    const finals = finalsByPr(id);
    const final = want ? finals.find((f) => String(f.pr.number) === want) : finals[finals.length - 1];
    if (!final) throw new Error(want ? `El run no abrió el PR #${want}` : "El run no abrió ningún PR");
    const rec = decisionRecord({
      actor: flag("actor") || "supervisor",
      actorId: flag("actor-id"),
      decision: flag("decision"),
      reasonCode: flag("reason"),
      note: flag("note"),
      final,
    });
    console.log(JSON.stringify(appendOutcome(id, rec)));
    console.error(`[index] ${JSON.stringify(writeRunsIndex())}`);
  } else if (cmd === "index") {
    console.log(JSON.stringify(writeRunsIndex()));
  } else if (cmd === "show") {
    for (const r of readOutcomes(runId(rest[0]))) console.log(JSON.stringify(r));
  } else {
    console.error(USAGE);
    process.exit(2);
  }
} catch (err) {
  console.error(`[error] ${err?.message || err}`);
  process.exit(1);
}
