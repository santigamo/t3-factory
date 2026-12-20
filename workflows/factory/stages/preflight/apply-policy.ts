// Load and apply repository policy deterministically (0 tokens).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { matchGlob, normalizeRelPath } from "../../shared/glob.ts";

const DEFAULT_POLICY = {
  baseBranch: "main",
  defaultChecks: [],
  workerByRisk: {
    "1": { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
    "2": {
      instanceId: "antigravity",
      model: "gemini-helium",
      options: [{ id: "thought_level", value: "high" }],
    },
  },
  riskRules: [],
};

function validatePolicy(policy, source) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error(`Política inválida en ${source}: debe ser un objeto JSON.`);
  }
  if (policy.riskRules !== undefined && !Array.isArray(policy.riskRules)) {
    throw new Error(`Política inválida en ${source}: riskRules debe ser un array.`);
  }
  if (policy.defaultChecks !== undefined && !Array.isArray(policy.defaultChecks)) {
    throw new Error(`Política inválida en ${source}: defaultChecks debe ser un array.`);
  }
  if (policy.workerByRisk !== undefined && (typeof policy.workerByRisk !== "object" || !policy.workerByRisk)) {
    throw new Error(`Política inválida en ${source}: workerByRisk debe ser un objeto.`);
  }
}

export function loadRepoPolicy(projectDir) {
  const candidates = [
    join(projectDir, ".t3", "factory.policy.json"),
    join(homedir(), ".t3", "workflows", "factory", "policies", `${basename(projectDir)}.json`),
    join(homedir(), ".t3", "workflows", "policies", `${basename(projectDir)}.json`),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(p, "utf8"));
    } catch (err) {
      throw new Error(`No se pudo parsear la política ${p}: ${err?.message || err}`);
    }
    validatePolicy(parsed, p);
    return { source: p, policy: parsed };
  }
  return { source: "defaults", policy: DEFAULT_POLICY };
}

function deriveTaskId(payload) {
  const raw = String(payload?.task || "");
  const firstLine = raw.split(/\r?\n/, 1)[0] || "";
  // 1) Explicit label if short & safe
  if (typeof payload?.label === "string" && /^[a-z0-9][a-z0-9._-]{2,48}$/i.test(payload.label.trim())) {
    return payload.label.trim().toLowerCase();
  }
  // 2) Heading style "# Task P1: enable ..." -> "p1-enable-..."
  const heading = firstLine.match(/^#+\s*task\s+([a-z0-9]+)\s*[:\-]\s*(.+)$/i);
  if (heading) {
    const slug = heading[2]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32);
    return `${heading[1].toLowerCase()}-${slug}`.replace(/-$/, "");
  }
  // 3) Bead-style ID on first line only (avoids matching paths like ~/wiki/... in body)
  const firstClean = firstLine.replace(/~?\/[^\s)]+/g, " ");
  const mb = firstClean.match(/\b([a-z][a-z0-9]{1,12}-[a-z0-9]+(?:\.[a-z0-9]+)*)\b/i);
  if (mb) return mb[1].toLowerCase();
  return null;
}

function deriveBranch(taskId, kind) {
  const base = (taskId || `task-${Date.now().toString(36)}`).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return kind === "review-fixes" ? `fix/${base}` : `feat/${base}`;
}

export function applyPolicy(projectDir, validacion, payload = {}) {
  const { source, policy } = loadRepoPolicy(projectDir);
  const allowedRaw = Array.isArray(validacion.allowedPaths) ? validacion.allowedPaths : [];
  const stayClearRaw = Array.isArray(validacion.stayClearPaths) ? validacion.stayClearPaths : [];

  // Normalize strictly before matching rules (prevents e.g. `src/./control-plane.ts` downgrading risk)
  const allowed = [];
  for (const p of allowedRaw) {
    const n = normalizeRelPath(p);
    if (n.ok) allowed.push(n.path);
  }
  const stayClear = [];
  for (const p of stayClearRaw) {
    const n = normalizeRelPath(p);
    if (n.ok) stayClear.push(n.path);
  }

  const suggested = validacion.riskSuggested === 2 ? 2 : 1;
  let riskFloor = 1;
  let requiresNegativeTest = false;
  let requiresFullCheck = false;
  const riskReasons = [];
  const checks = new Set(Array.isArray(policy.defaultChecks) ? policy.defaultChecks : []);
  const structuredChecks = [];
  const seenStructured = new Map();

  for (const rule of Array.isArray(policy.riskRules) ? policy.riskRules : []) {
    const patterns = Array.isArray(rule.match) ? rule.match : [];
    const hit = allowed.some((f) => patterns.some((pat) => matchGlob(pat, f)));
    if (!hit) continue;
    const rRisk = rule.risk === 2 ? 2 : 1;
    if (rRisk > riskFloor) riskFloor = rRisk;
    if (rule.requiresNegativeTest === true || (rule.requiresNegativeTest !== false && rRisk === 2)) {
      requiresNegativeTest = true;
    }
    if (rule.requiresFullCheck === true) requiresFullCheck = true;
    if (rule.reason && !riskReasons.includes(rule.reason)) riskReasons.push(rule.reason);
    for (const c of Array.isArray(rule.checks) ? rule.checks : []) checks.add(c);
    if (rule.structuredChecks !== undefined && !Array.isArray(rule.structuredChecks)) {
      throw new Error(`Política inválida en ${source}: structuredChecks debe ser un array.`);
    }
    for (const sc of Array.isArray(rule.structuredChecks) ? rule.structuredChecks : []) {
      if (
        !sc ||
        typeof sc !== "object" ||
        Array.isArray(sc) ||
        typeof sc.label !== "string" ||
        !sc.label.trim() ||
        typeof sc.bin !== "string" ||
        !sc.bin.trim() ||
        !Array.isArray(sc.args) ||
        sc.args.some((a) => typeof a !== "string")
      ) {
        throw new Error(`Política inválida en ${source}: structuredCheck malformado (${JSON.stringify(sc)}).`);
      }
      const key = sc.label.trim();
      const canonical = JSON.stringify(sc);
      if (seenStructured.has(key)) {
        if (seenStructured.get(key) !== canonical) {
          throw new Error(`Política inválida en ${source}: structuredCheck "${key}" tiene definiciones en conflicto.`);
        }
        continue;
      }
      seenStructured.set(key, canonical);
      structuredChecks.push(sc);
    }
  }

  const riskLevel = Math.max(suggested, riskFloor);
  if (riskLevel === 2) requiresNegativeTest = true;

  const fullCheck = typeof policy.fullCheck === "string" && policy.fullCheck.trim()
    ? policy.fullCheck.trim()
    : null;
  if (requiresFullCheck && fullCheck) {
    checks.add(fullCheck);
  }
  if (checks.size === 0 && fullCheck) {
    checks.add(fullCheck);
  }

  const workerMap =
    policy.workerByRisk && typeof policy.workerByRisk === "object" ? policy.workerByRisk : {};
  const workerCfg = workerMap[String(riskLevel)] || workerMap["1"] || DEFAULT_POLICY.workerByRisk["1"];
  const worker = {
    instanceId: workerCfg.instanceId,
    model: workerCfg.model,
    ...(Array.isArray(workerCfg.options) && workerCfg.options.length > 0
      ? { options: workerCfg.options }
      : {}),
  };

  const kind = payload.kind === "review-fixes" ? "review-fixes" : "new";
  const taskId = deriveTaskId(payload);
  const prNumber = typeof payload.prNumber === "number" ? payload.prNumber : null;
  const baseShaOverride =
    typeof payload.baseSha === "string" && /^[0-9a-f]{7,40}$/i.test(payload.baseSha.trim())
      ? payload.baseSha.trim()
      : null;

  return {
    policySource: source,
    kind,
    ...(taskId ? { taskId } : {}),
    branch: deriveBranch(taskId, kind),
    prNumber,
    baseBranch: typeof policy.baseBranch === "string" ? policy.baseBranch : "main",
    baseShaOverride,
    riskSuggested: suggested,
    riskFloor,
    riskLevel,
    riskReasons,
    requiresNegativeTest,
    requiresFullCheck,
    fullCheck,
    requiredChecks: [...checks],
    ...(structuredChecks.length > 0 ? { structuredChecks } : {}),
    allowedPaths: allowed,
    stayClearPaths: stayClear,
    worker,
  };
}
