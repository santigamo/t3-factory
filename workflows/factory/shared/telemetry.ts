// Lightweight local per-run telemetry & artifact store (P1).
// Writes private files under ~/.t3/factory-runs/<rootRunId>/ with recursive secret redaction.
// Never throws into workflow control flow.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const DEFAULT_RUNS_ROOT = join(homedir(), ".t3", "factory-runs");
const WORKFLOW_ROOT = join(homedir(), ".t3", "workflows");

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)[^@\s/]+(@)/g, "$1[REDACTED]$2"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_BEARER]"],
  [/((?:api[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?)[^\s"',;}{]{8,}/gi, "$1[REDACTED]"],
];

export function redactSecrets(text) {
  let out = String(text ?? "");
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

// Redact recursively BEFORE JSON.stringify so escaping (`\"`) never breaks regexes or corrupts JSON.
export function redactValue(val, depth = 0) {
  if (depth > 10 || val == null) return val;
  if (typeof val === "string") return redactSecrets(val);
  if (Array.isArray(val)) return val.map((item) => redactValue(item, depth + 1));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = redactValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

export function sha256Short(input) {
  return createHash("sha256").update(String(input ?? "")).digest("hex").slice(0, 16);
}

function hashFileSafe(absPath) {
  try {
    if (!existsSync(absPath)) return null;
    return createHash("sha256").update(readFileSync(absPath)).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

function collectFilesRec(dir, out = []) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collectFilesRec(full, out);
      else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".json"))) {
        out.push(full);
      }
    }
  } catch {
    // ignore
  }
  return out;
}

export function computeWorkflowHash(workflowRoot = WORKFLOW_ROOT) {
  try {
    const hash = createHash("sha256");
    const files = [
      join(workflowRoot, "factory.ts"),
      ...collectFilesRec(join(workflowRoot, "factory")),
    ].sort();
    for (const f of files) {
      if (!existsSync(f)) continue;
      hash.update(f.slice(workflowRoot.length));
      hash.update("\n");
      hash.update(readFileSync(f));
      hash.update("\n");
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

export function getRunDir(rootRunId, runsRoot = DEFAULT_RUNS_ROOT) {
  const cleaned = String(rootRunId || "").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) return null;
  const base = resolve(runsRoot);
  const target = resolve(base, cleaned);
  if (!target.startsWith(`${base}${sep}`)) return null;
  return target;
}

function ensureDirs(runDir) {
  mkdirSync(join(runDir, "artifacts", "checks"), { recursive: true, mode: 0o700 });
}

function readGitHeadSafe(projectDir) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
}

export function initRunTelemetry(rootRunId, payload, extra = {}, runsRoot = DEFAULT_RUNS_ROOT) {
  try {
    const runDir = getRunDir(rootRunId, runsRoot);
    if (!runDir) return null;
    ensureDirs(runDir);
    const manifestPath = join(runDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      const manifest = {
        rootRunId,
        startedAt: new Date().toISOString(),
        project: payload?.project || null,
        kind: payload?.kind || "new",
        prNumber: typeof payload?.prNumber === "number" ? payload.prNumber : null,
        label: payload?.label || null,
        gitHeadAtStart: payload?.project ? readGitHeadSafe(payload.project) : null,
        workflowHash: computeWorkflowHash(),
        defaultModels: extra.defaultModels || null,
        taskHash: sha256Short(payload?.task || ""),
        taskPreview: redactSecrets(String(payload?.task || "").slice(0, 500)),
      };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    }
    appendEventOnce(rootRunId, "factory.started", "factory.started", { kind: payload?.kind || "new", project: payload?.project || null }, runsRoot);
    return runDir;
  } catch {
    return null;
  }
}

export function updateManifest(rootRunId, patch, runsRoot = DEFAULT_RUNS_ROOT) {
  try {
    const runDir = getRunDir(rootRunId, runsRoot);
    if (!runDir) return;
    ensureDirs(runDir);
    const manifestPath = join(runDir, "manifest.json");
    let cur = { rootRunId };
    if (existsSync(manifestPath)) {
      cur = JSON.parse(readFileSync(manifestPath, "utf8"));
    }
    const merged = { ...cur, ...redactValue(patch), updatedAt: new Date().toISOString() };
    writeFileSync(manifestPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
  } catch {
    // never throw into workflow
  }
}

function hasEventKey(eventsPath, key) {
  if (!key || !existsSync(eventsPath)) return false;
  try {
    const lines = readFileSync(eventsPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line) continue;
      if (line.includes(`"eventKey":${JSON.stringify(key)}`)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function appendEvent(rootRunId, event, data = {}, runsRoot = DEFAULT_RUNS_ROOT) {
  return appendEventOnce(rootRunId, null, event, data, runsRoot);
}

// Replay-safe event append: deduplicates by `eventKey` if already written to events.jsonl.
export function appendEventOnce(rootRunId, eventKey, event, data = {}, runsRoot = DEFAULT_RUNS_ROOT) {
  try {
    const runDir = getRunDir(rootRunId, runsRoot);
    if (!runDir) return false;
    ensureDirs(runDir);
    const eventsPath = join(runDir, "events.jsonl");
    if (eventKey && hasEventKey(eventsPath, eventKey)) return false;
    const safeData = redactValue(data);
    const record = {
      ts: new Date().toISOString(),
      ...(eventKey ? { eventKey } : {}),
      event,
      ...(safeData && typeof safeData === "object" && !Array.isArray(safeData) ? safeData : { data: safeData }),
    };
    appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function writeArtifact(rootRunId, relPath, content, runsRoot = DEFAULT_RUNS_ROOT) {
  try {
    const runDir = getRunDir(rootRunId, runsRoot);
    if (!runDir) return null;
    const base = resolve(runDir, "artifacts");
    const target = resolve(base, relPath);
    if (!target.startsWith(`${base}${sep}`)) return null;
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const raw =
      typeof content === "string"
        ? redactSecrets(content)
        : JSON.stringify(redactValue(content), null, 2);
    writeFileSync(target, raw, { mode: 0o600 });
    return target;
  } catch {
    return null;
  }
}

export function policyHashOf(policySource) {
  if (!policySource || policySource === "defaults") return "defaults";
  return hashFileSafe(policySource);
}

export function listArtifacts(rootRunId, runsRoot = DEFAULT_RUNS_ROOT) {
  try {
    const runDir = getRunDir(rootRunId, runsRoot);
    if (!runDir || !existsSync(runDir)) return [];
    const out = [];
    const walk = (dir, prefix) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(full, rel);
        else if (e.isFile()) out.push({ path: rel, bytes: statSync(full).size });
      }
    };
    walk(runDir, "");
    return out.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return [];
  }
}
