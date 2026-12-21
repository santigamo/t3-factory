#!/usr/bin/env node
// What happened to the factory's PRs after the run (append-only outcomes.jsonl per run).
//
//   bun run outcomes sync [rootRunId…]          read each run's PRs on GitHub and log changes (0 tokens)
//   bun run outcomes record <rootRunId> --decision approve|request_changes|close|defer
//        [--reason scope|bug|design|tests|ci_flake|superseded|duplicate|other] [--note "…"]
//        [--actor supervisor|human] [--actor-id <who>] [--pr <number>]
//   bun run outcomes link <rootRunId> --pr <number|url> [--note "…"] [--actor supervisor|human] [--actor-id <who>]
//        a PR opened by hand with the run's work: sync, record and the index count it as the run's result
//   bun run outcomes show <rootRunId>
//   bun run outcomes index                      rebuild <runs>/index.jsonl (sync and record also do it)
//   bun run outcomes freeze [rootRunId…|--all]  freeze metrics and conversations (archive.py), then index
//
// sync also freezes every run first: a run cancelled from outside, crashed or held never reached the
// factory's own freeze, and T3 compacts its events after about a day.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendOutcome, decisionRecord, linkPr, prRef, prsOfRun, readOutcomes, runFinals, syncPr } from "../workflows/factory/shared/outcomes.ts";
import { getRunsRoot } from "../workflows/factory/shared/paths.ts";
import { writeRunsIndex } from "../workflows/factory/shared/runs-index.ts";
import { getRunDir } from "../workflows/factory/shared/telemetry.ts";
import { ghRunner } from "../workflows/factory/stages/validation/publish.ts";

const USAGE = "Uso: outcomes sync [rootRunId…] | record <rootRunId> --decision … | link <rootRunId> --pr <n|url> | show <rootRunId> | index | freeze [rootRunId…|--all]";
const ARCHIVE_PY = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "factory-ui", "archive.py");

// archive.py prints one JSON line per run; its failure is reported, never fatal here.
function freeze(ids) {
  const res = spawnSync("python3", [ARCHIVE_PY, "freeze", ...ids], { encoding: "utf8", timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.status !== 0) console.error(`[freeze] ${String(res.stderr || res.error?.message || `exit ${res.status}`).trim().slice(0, 500)}`);
  return res.status === 0;
}

function index() {
  try {
    return { index: writeRunsIndex() };
  } catch (err) {
    return { index: { error: String(err?.message || err) } };
  }
}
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
    freeze(ids.length ? ids : ["--all"]);
    const gh = ghRunner(process.cwd());
    for (const id of ids.length ? ids : all) {
      for (const final of prsOfRun(id)) {
        try {
          console.log(JSON.stringify(syncPr({ rootRunId: id, final, gh })));
        } catch (err) {
          console.log(JSON.stringify({ rootRunId: id, pr: final.pr.number, error: String(err?.message || err).slice(0, 300) }));
        }
      }
    }
    console.error(`[index] ${JSON.stringify(index())}`);
  } else if (cmd === "record") {
    const id = runId(rest[0]);
    const want = flag("pr");
    const finals = prsOfRun(id);
    const final = want ? finals.find((f) => String(f.pr.number) === want) : finals[finals.length - 1];
    if (!final) throw new Error(want ? `El PR #${want} no es de este run. Si terminaste su trabajo a mano: outcomes link ${id} --pr ${want}` : "El run no tiene ningún PR");
    const rec = decisionRecord({
      actor: flag("actor") || "supervisor",
      actorId: flag("actor-id"),
      decision: flag("decision"),
      reasonCode: flag("reason"),
      note: flag("note"),
      final,
    });
    console.log(JSON.stringify(appendOutcome(id, rec)));
    console.error(`[index] ${JSON.stringify(index())}`);
  } else if (cmd === "link") {
    const id = runId(rest[0]);
    const want = flag("pr");
    if (!want || !(/^\d+$/.test(want) || prRef(want))) throw new Error("link necesita --pr <número o URL del PR>");
    const last = runFinals(id).pop() || {};
    const manifestPath = join(getRunDir(id), "manifest.json");
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
    const project = last.project || manifest.project;
    if (!project || !existsSync(project)) throw new Error(`No encuentro el repo del run (${project || "sin project"})`);
    // Read in the run's repo: a bare number means that repo, and a URL must be of it.
    const gh = ghRunner(project);
    const pr = JSON.parse(gh(["pr", "view", want, "--json", "number,url,state,headRefName,headRefOid"]));
    const repo = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
    if (prRef(pr.url)?.repo.toLowerCase() !== String(repo).toLowerCase()) throw new Error(`El PR es de ${prRef(pr.url)?.repo}, y el run de ${repo}`);
    const runIds = () => readdirSync(getRunsRoot(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    const res = linkPr({ rootRunId: id, pr, actor: flag("actor") || "supervisor", actorId: flag("actor-id"), note: flag("note"), runBranch: manifest.branch || null, runIds });
    console.log(JSON.stringify(res));
    console.error(`[index] ${JSON.stringify(index())}`);
  } else if (cmd === "index") {
    console.log(JSON.stringify(writeRunsIndex()));
  } else if (cmd === "freeze") {
    const ids = rest.filter((a) => a === "--all" || !a.startsWith("--"));
    if (!ids.length) throw new Error("freeze necesita rootRunId… o --all");
    const ok = freeze(ids);
    // The index is rebuilt even if a freeze failed: it reads whatever each run has.
    console.log(JSON.stringify(index()));
    if (!ok) process.exit(1);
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
