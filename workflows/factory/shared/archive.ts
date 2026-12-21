// Freeze what T3 Code will not keep (per-turn metrics, agent conversations) next to the run's
// artifacts, through apps/factory-ui/archive.py, which reuses the UI's metrics code. Best effort:
// it never fails a run, and runs asynchronously so the T3 server is not blocked while it reads.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveT3Home } from "./paths.ts";
import { writeRunsIndex } from "./runs-index.ts";

export const ARCHIVE_TIMEOUT_MS = 120000;

export function archiveScriptPath(t3Home = resolveT3Home()) {
  return join(t3Home, "apps", "factory-ui", "archive.py");
}

export function freezeRunData(rootRunId, { script = archiveScriptPath(), timeout = ARCHIVE_TIMEOUT_MS, run = execFile } = {}) {
  return new Promise((resolve) => {
    if (!existsSync(script)) {
      resolve({ ok: false, error: `no existe ${script}` });
      return;
    }
    try {
      run("python3", [script, "freeze", String(rootRunId)], { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const line = String(stdout || "").trim().split("\n").pop() || "";
        let summary = null;
        try {
          summary = line ? JSON.parse(line) : null;
        } catch {
          summary = null;
        }
        if (err || !summary || summary.error) {
          resolve({ ok: false, error: summary?.error || String(stderr || err?.message || "sin salida").slice(0, 500) });
        } else {
          resolve({ ok: true, summary });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err) });
    }
  });
}

// At a run's close: freeze its data, then rebuild the global index (which reads the frozen totals).
export async function archiveRun(rootRunId, opts = {}) {
  const frozen = await freezeRunData(rootRunId, opts);
  let index;
  try {
    index = { ok: true, ...writeRunsIndex(opts.runsRoot) };
  } catch (err) {
    index = { ok: false, error: String(err?.message || err) };
  }
  return { frozen, index };
}
