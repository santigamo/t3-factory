// Freeze what T3 Code will not keep (per-turn metrics, agent conversations) next to the run's
// artifacts, through apps/factory-ui/archive.py, which reuses the UI's metrics code. Best effort:
// it never fails a run. Everything runs in child processes, so the T3 server is never blocked, and
// a cancelled run kills them (the AbortSignal Effect.promise hands over).
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveT3Home } from "./paths.ts";
import { appendEvent, appendEventOnce, hasEvent } from "./telemetry.ts";

export const ARCHIVE_TIMEOUT_MS = 120000;

export function archiveScriptPath(t3Home = resolveT3Home()) {
  return join(t3Home, "apps", "factory-ui", "archive.py");
}

// scripts/outcomes.ts of the checkout this module comes from (installed as a symlink to it).
export function outcomesCliPath(moduleUrl = import.meta.url) {
  try {
    const shared = dirname(realpathSync(fileURLToPath(moduleUrl))); // <repo>/workflows/factory/shared
    return join(shared, "..", "..", "..", "scripts", "outcomes.ts");
  } catch {
    return null;
  }
}

function lastJsonLine(stdout, pick) {
  const lines = String(stdout || "").trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && pick(v)) return v;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

function runChild(run, cmd, args, { timeout, signal }) {
  return new Promise((resolve) => {
    try {
      run(cmd, args, { timeout, signal, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    } catch (err) {
      resolve({ err, stdout: "", stderr: String(err?.message || err) });
    }
  });
}

// Freeze one run (metrics.json and conversations/). Never rejects.
export async function freezeRunData(rootRunId, { script = archiveScriptPath(), timeout = ARCHIVE_TIMEOUT_MS, run = execFile, signal = undefined } = {}) {
  if (!existsSync(script)) return { ok: false, error: `no existe ${script}` };
  const { err, stdout, stderr } = await runChild(run, "python3", [script, "freeze", String(rootRunId)], { timeout, signal });
  const summary = lastJsonLine(stdout, (v) => "rootRunId" in v);
  if (err || !summary || summary.error) {
    return { ok: false, error: summary?.error || String(stderr || err?.message || "sin salida").slice(0, 500) };
  }
  return { ok: true, summary };
}

// At a run's close: freeze it (python3, like every other freeze, so it does not depend on node), then
// rebuild the global index in a separate process (reading every run's files must not block the T3
// server). A missing node or CLI only costs the index, which `outcomes sync` rebuilds. Never rejects.
export async function archiveRun(rootRunId, { cli = outcomesCliPath(), timeout = ARCHIVE_TIMEOUT_MS, run = execFile, signal = undefined, freeze = freezeRunData } = {}) {
  const frozen = await freeze(rootRunId, { timeout, run, signal });
  if (signal?.aborted) return { frozen, index: { ok: false, error: "cancelado" } };
  if (!cli || !existsSync(cli)) return { frozen, index: { ok: false, error: `no existe ${cli}` } };
  const { err, stdout, stderr } = await runChild(run, "node", ["--experimental-strip-types", cli, "index"], { timeout, signal });
  const index = lastJsonLine(stdout, (v) => "runs" in v);
  return { frozen, index: !err && index ? { ok: true, ...index } : { ok: false, error: String(stderr || err?.message || "sin salida").slice(0, 500) } };
}

// A freeze as part of a workflow, once: the body re-runs on every replay (each resume after a wait),
// and a freeze that already succeeded is not repeated. A failed one is retried on the next replay.
export function freezeOnce(Effect, { rootRunId, key, event, archive = (signal) => freezeRunData(rootRunId, { signal }) }) {
  return Effect.gen(function* () {
    if (yield* Effect.sync(() => hasEvent(rootRunId, key))) return null;
    const res = yield* Effect.promise((signal) => archive(signal));
    const frozen = res.frozen || res; // archiveRun returns { frozen, index }
    yield* Effect.sync(() => {
      if (frozen.ok) appendEventOnce(rootRunId, key, event, { frozen: frozen.summary, ...(res.index ? { index: res.index } : {}) });
      else appendEvent(rootRunId, `${event}.failed`, { key, error: frozen.error });
    });
    return res;
  });
}
