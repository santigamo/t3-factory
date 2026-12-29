// Load, strictly validate, and apply repository policy deterministically (0 tokens).
import { checkFallbacks } from "../../shared/fallback.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDependencyFile } from "../../shared/dependencies.ts";
import { matchGuard, normalizeRelPath } from "../../shared/glob.ts";
import { inferRepoPolicy } from "../../shared/infer-policy.ts";
import { getGlobalPoliciesDirs } from "../../shared/paths.ts";
import { chooseLevel, validateReview } from "../review/config.ts";
import { CLEANUP_DEFAULTS, validateCleanup } from "../validation/cleanup.ts";
import { PROTECTION_DEFAULTS, validateProtection } from "../validation/protection.ts";
import { TEST_FILE_RE } from "../validation/verify-diff.ts";

// Prose and static media: nothing a negative test could assert on (legal pages, docs, images).
// Left out on purpose: .mdx (runs JSX), .txt (requirements.txt), .svg (can carry scripts), .css.
// .html stays: static pages such as legal texts; a policy rule can still demand a test for them.
const CONTENT_FILE_RE = /\.(?:md|markdown|rst|html?|png|jpe?g|gif|webp|ico|pdf)$/i;

export function isContentPath(p) {
  return CONTENT_FILE_RE.test(String(p || ""));
}

// allowedPaths are exact files (verifyScope) and verify-diff only counts a test file from that list.
function canHoldTest(p) {
  return TEST_FILE_RE.test(String(p || ""));
}

// Paths some risk-2 rule already decided about: it asks for a negative test, or says it is not needed.
function decidedByRisk2(policy, paths) {
  const rules = (Array.isArray(policy?.riskRules) ? policy.riskRules : []).filter((r) => r.risk === 2);
  return new Set(paths.filter((p) => rules.some((r) => (Array.isArray(r.match) ? r.match : []).some((g) => matchGuard(g, p)))));
}

// Only dependency files, with or without prose next to them (an upgrade note).
export function onlyDependencies(paths) {
  return paths.some(isDependencyFile) && paths.every((p) => isDependencyFile(p) || isContentPath(p));
}

// Does this review level ask for a negative test on these files? (policy `review.levels[n].negativeTest`)
// Not for prose, a change of tests alone, or files a risk-2 rule opts out. `soloDependencias`: nor for dependency
// files, unless a rule asks for it in so many words.
export function levelNeedsNegativeTest(policy, nivel, paths, { soloDependencias = false } = {}) {
  if (policy?.review?.levels?.[String(nivel)]?.negativeTest !== true) return false;
  const rules = (policy.riskRules || []).filter((r) => r.risk === 2);
  // Left out by a risk-2 rule that says so, unless another one asks for it.
  const optedOut = (p) => {
    const hits = rules.filter((r) => (r.match || []).some((g) => matchGuard(g, p)));
    return hits.length > 0 && hits.every((r) => r.requiresNegativeTest === false);
  };
  const asked = (p) => (policy.riskRules || []).some((r) => r.requiresNegativeTest === true && (r.match || []).some((g) => matchGuard(g, p)));
  return paths.some((p) => !isContentPath(p) && !canHoldTest(p) && !optedOut(p) && !(soloDependencias && isDependencyFile(p) && !asked(p)));
}

// Does the plan need a negative test, and is it only the review level that asks? `soloDependencias` leaves the
// dependency files out of every demand that is a default; a rule with `requiresNegativeTest: true` still counts.
function negativeTestDemand(policy, paths, { suggested, nivel, soloDependencias }) {
  const counts = (p) => !(soloDependencias && isDependencyFile(p));
  const byRule = (policy.riskRules || []).some((r) => {
    const hits = paths.filter((p) => (r.match || []).some((g) => matchGuard(g, p)));
    return hits.length > 0 && (r.requiresNegativeTest === true || (r.requiresNegativeTest !== false && r.risk === 2 && hits.some(counts)));
  });
  // Risk-2 rules decided for their own paths. A risk 2 raised by the Tech Lead asks for a negative test when the
  // plan touches code no such rule covers (an opt-out on infra/** must not silence it for apps/**); a content-only
  // change (legal text, docs) has nothing to assert.
  const decided = decidedByRisk2(policy, paths);
  if (byRule || (suggested === 2 && paths.some((p) => !isContentPath(p) && !decided.has(p) && counts(p)))) return { exige: true, porNivel: false };
  // The level the plan already points to can ask for one too: better written by the worker than missed in 04.
  const porNivel = nivel !== null && levelNeedsNegativeTest(policy, nivel, paths, { soloDependencias });
  return { exige: porNivel, porNivel };
}

// Fail in Encargo what would otherwise fail in Pruebas after paying for the Taller.
export function verifyFeasibility(politica, validacion = {}, nivel = null) {
  const errores = [];
  // A plan the Tech Lead wants closed as already solved, or returned as out of scope, is not going to the Taller.
  if (validacion?.veredicto === "yaResuelto" || validacion?.veredicto === "fueraDeAlcance") return { ok: true, errores };
  const allowed = Array.isArray(politica?.allowedPaths) ? politica.allowedPaths : [];
  if (politica?.requiresNegativeTest && !allowed.some(canHoldTest)) {
    const why = (politica.riskReasons || []).length ? ` (${politica.riskReasons.join(", ")})` : "";
    errores.push(
      `Se exige una prueba negativa por ${nivel === null ? `riesgo 2${why}` : `el nivel de revisión ${nivel}`}, pero allowedPaths no incluye ningún archivo de test ` +
        "(*.test.* / *.spec.* / test_*.py). Añade el test al plan o revisa el riesgo.",
    );
  }
  return { ok: errores.length === 0, errores };
}

const DEFAULT_WORKERS = {
  "1": { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
  "2": {
    instanceId: "antigravity",
    model: "gemini-helium",
    options: [{ id: "thought_level", value: "high" }],
  },
};

const DEFAULT_POLICY = {
  baseBranch: "main",
  forge: "github",
  allowNoChecks: false,
  defaultChecks: [],
  workerByRisk: DEFAULT_WORKERS,
  riskRules: [],
};

function isValidModelChoice(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return false;
  if (typeof m.instanceId !== "string" || !m.instanceId.trim()) return false;
  if (typeof m.model !== "string" || !m.model.trim()) return false;
  if (m.options !== undefined) {
    if (!Array.isArray(m.options)) return false;
    if (m.options.some((o) => !o || typeof o.id !== "string" || typeof o.value !== "string")) return false;
  }
  return true;
}

const ALLOWED_POLICY_KEYS = new Set([
  "baseBranch",
  "forge",
  "allowNoChecks",
  "defaultChecks",
  "fullCheck",
  "contextHints",
  "models",
  "workerByRisk",
  "riskRules",
  "prTitlePattern",
  "prTemplate",
  "checkWrapper",
  "scopeExpansion",
  "review",
  "ciTimeout",
  "ciRequiredChecks",
  "ciRunsFullCheck",
  "parkedPrDays",
  "activePrConflicts",
  "activePrAskPaths",
  "cleanup",
  "protection",
]);

const WRAPPER_KEYS = new Set(["argv", "commands", "infraExitCodes", "timeoutMs"]);
const WRAPPER_SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "cmd", "cmd.exe", "powershell", "pwsh"]);

// `checkWrapper`: an absolute program (never a shell) run as `<argv…> <check…>`, for heavy checks that
// must take a machine-wide lock. Its listed exit codes mean "infrastructure", not a red check.
export function validateCheckWrapper(w, source) {
  const bad = (why) => new Error(`Política inválida en ${source}: checkWrapper ${why}.`);
  if (!w || typeof w !== "object" || Array.isArray(w)) throw bad("debe ser un objeto");
  for (const k of Object.keys(w)) if (!WRAPPER_KEYS.has(k)) throw bad(`no admite la clave "${k}"`);
  if (!Array.isArray(w.argv) || w.argv.length === 0 || w.argv.some((a) => typeof a !== "string" || !a || a.includes("\0"))) {
    throw bad("necesita argv: una lista de strings no vacíos");
  }
  const bin = w.argv[0];
  if (!bin.startsWith("/")) throw bad(`argv[0] debe ser una ruta absoluta (llegó "${bin}")`);
  if (WRAPPER_SHELLS.has(bin.split("/").pop().toLowerCase())) throw bad(`argv[0] no puede ser un shell ("${bin}")`);
  if (w.commands !== undefined && (!Array.isArray(w.commands) || w.commands.some((c) => typeof c !== "string" || !c.trim()))) {
    throw bad("commands debe ser una lista de checks (por defecto, solo fullCheck)");
  }
  if (w.infraExitCodes !== undefined && (!Array.isArray(w.infraExitCodes) || w.infraExitCodes.some((c) => !Number.isInteger(c) || c < 1 || c > 255))) {
    throw bad("infraExitCodes debe ser una lista de códigos de salida 1-255");
  }
  if (w.timeoutMs !== undefined && (!Number.isInteger(w.timeoutMs) || w.timeoutMs < 60000 || w.timeoutMs > 3 * 3600000)) {
    throw bad("timeoutMs debe estar entre 60000 y 10800000");
  }
}

// `scopeExpansion`: lets the worker ask for files outside the plan instead of stopping the run. Small
// edits to files matching `autoMatch` are approved alone; the rest goes to the advisor or a person.
export const SCOPE_EXPANSION_DEFAULTS = {
  autoMatch: ["**/*.test.*", "**/*.spec.*", "**/test_*.py", "**/*_test.py", "**/*_test.go"],
  maxLinesPerFile: 30,
  maxFiles: 3,
  advisor: true,
};

export function validateScopeExpansion(e, source) {
  const bad = (why) => new Error(`Política inválida en ${source}: scopeExpansion ${why}.`);
  if (!e || typeof e !== "object" || Array.isArray(e)) throw bad("debe ser un objeto ({} usa los valores por defecto)");
  for (const k of Object.keys(e)) if (!Object.hasOwn(SCOPE_EXPANSION_DEFAULTS, k)) throw bad(`no admite la clave "${k}"`);
  if (e.autoMatch !== undefined && (!Array.isArray(e.autoMatch) || e.autoMatch.some((g) => typeof g !== "string" || !normalizeRelPath(g).ok))) {
    throw bad("autoMatch debe ser una lista de patrones relativos");
  }
  if (e.maxLinesPerFile !== undefined && (!Number.isInteger(e.maxLinesPerFile) || e.maxLinesPerFile < 1 || e.maxLinesPerFile > 500)) {
    throw bad("maxLinesPerFile debe ser un entero entre 1 y 500");
  }
  if (e.maxFiles !== undefined && (!Number.isInteger(e.maxFiles) || e.maxFiles < 0 || e.maxFiles > 20)) {
    throw bad("maxFiles debe ser un entero entre 0 (nada automático) y 20");
  }
  if (e.advisor !== undefined && typeof e.advisor !== "boolean") throw bad("advisor debe ser true o false");
}

// "45 minutes", "2 hours": what T3's durable waits accept.
export const CI_TIMEOUT_RE = /^[1-9]\d{0,3} (minute|minutes|hour|hours)$/;
const ALLOWED_MODEL_ROLES = new Set(["techLead", "advisor", "advisorFallbacks"]);
const ALLOWED_RISK_RULE_KEYS = new Set([
  "match",
  "risk",
  "requiresHumanApproval",
  "requiresNegativeTest",
  "requiresFullCheck",
  "reason",
  "checks",
  "structuredChecks",
]);
const ALLOWED_STRUCTURED_CHECK_KEYS = new Set([
  "label",
  "bin",
  "args",
  "cwd",
  "copyIfMissing",
  "env",
  "timeoutMs",
]);

function rejectUnknownKeys(obj, allowed, source, scope) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new Error(`Política inválida en ${source}: clave desconocida "${k}" en ${scope}.`);
    }
  }
}

function validateStructuredCheck(sc, source, seen) {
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
    const safeLabel =
      sc && typeof sc === "object" && !Array.isArray(sc) && typeof sc.label === "string" && sc.label.trim()
        ? sc.label.trim()
        : "<sin label>";
    throw new Error(
      `Política inválida en ${source}: structuredCheck "${safeLabel}" malformado (requiere label, bin y args[] de strings).`,
    );
  }
  rejectUnknownKeys(sc, ALLOWED_STRUCTURED_CHECK_KEYS, source, `structuredCheck "${sc.label.trim()}"`);
  const key = sc.label.trim();
  const canonical = JSON.stringify(sc);
  if (seen.has(key) && seen.get(key) !== canonical) {
    throw new Error(`Política inválida en ${source}: structuredCheck "${key}" tiene definiciones en conflicto.`);
  }
  seen.set(key, canonical);
}

export function validatePolicy(policy, source = "inline") {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error(`Política inválida en ${source}: debe ser un objeto JSON.`);
  }
  rejectUnknownKeys(policy, ALLOWED_POLICY_KEYS, source, "raíz");
  if (policy.forge !== undefined && policy.forge !== "github" && policy.forge !== "none") {
    throw new Error(`Política inválida en ${source}: forge debe ser "github" o "none".`);
  }
  if (policy.allowNoChecks !== undefined && typeof policy.allowNoChecks !== "boolean") {
    throw new Error(`Política inválida en ${source}: allowNoChecks debe ser booleano.`);
  }
  if (policy.defaultChecks !== undefined && (!Array.isArray(policy.defaultChecks) || policy.defaultChecks.some((c) => typeof c !== "string"))) {
    throw new Error(`Política inválida en ${source}: defaultChecks debe ser un array de strings.`);
  }
  if (policy.fullCheck !== undefined && policy.fullCheck !== null && typeof policy.fullCheck !== "string") {
    throw new Error(`Política inválida en ${source}: fullCheck debe ser string o null.`);
  }
  if (policy.checkWrapper !== undefined) validateCheckWrapper(policy.checkWrapper, source);
  if (policy.review !== undefined) validateReview(policy.review, source, isValidModelChoice);
  if (policy.cleanup !== undefined) validateCleanup(policy.cleanup, source, isValidModelChoice);
  if (policy.protection !== undefined) validateProtection(policy.protection, source);
  if (policy.activePrConflicts !== undefined && !["ask", "advisor"].includes(policy.activePrConflicts)) {
    throw new Error(`Política inválida en ${source}: activePrConflicts debe ser "ask" o "advisor".`);
  }
  if (policy.activePrAskPaths !== undefined && (!Array.isArray(policy.activePrAskPaths) || !policy.activePrAskPaths.every((g) => typeof g === "string" && normalizeRelPath(g).ok))) {
    throw new Error(`Política inválida en ${source}: activePrAskPaths debe ser una lista de patrones relativos.`);
  }
  if (policy.parkedPrDays !== undefined && (!Number.isInteger(policy.parkedPrDays) || policy.parkedPrDays < 1 || policy.parkedPrDays > 365)) {
    throw new Error(`Política inválida en ${source}: parkedPrDays debe ser un entero entre 1 y 365 (días sin actividad de un PR en borrador).`);
  }
  if (policy.scopeExpansion !== undefined) validateScopeExpansion(policy.scopeExpansion, source);
  if (policy.prTemplate !== undefined && typeof policy.prTemplate !== "boolean") {
    throw new Error(`Política inválida en ${source}: prTemplate debe ser true o false.`);
  }
  if (policy.prTitlePattern !== undefined) {
    try {
      if (typeof policy.prTitlePattern !== "string" || !policy.prTitlePattern.trim()) throw new Error("vacío");
      new RegExp(policy.prTitlePattern);
    } catch (err) {
      throw new Error(`Política inválida en ${source}: prTitlePattern debe ser una expresión regular válida (${err?.message || err}).`);
    }
  }
  if (policy.ciTimeout !== undefined && (typeof policy.ciTimeout !== "string" || !CI_TIMEOUT_RE.test(policy.ciTimeout))) {
    throw new Error(`Política inválida en ${source}: ciTimeout debe ser como "45 minutes" o "2 hours".`);
  }
  if (policy.ciRunsFullCheck !== undefined && typeof policy.ciRunsFullCheck !== "boolean") {
    throw new Error(`Política inválida en ${source}: ciRunsFullCheck debe ser true o false.`);
  }
  if (policy.ciRequiredChecks !== undefined && (!Array.isArray(policy.ciRequiredChecks) || policy.ciRequiredChecks.some((c) => typeof c !== "string" || !c.trim()))) {
    throw new Error(`Política inválida en ${source}: ciRequiredChecks debe ser un array de nombres de check.`);
  }
  if (policy.workerByRisk !== undefined) {
    if (typeof policy.workerByRisk !== "object" || !policy.workerByRisk || Array.isArray(policy.workerByRisk)) {
      throw new Error(`Política inválida en ${source}: workerByRisk debe ser un objeto.`);
    }
    for (const [k, v] of Object.entries(policy.workerByRisk)) {
      if (k !== "1" && k !== "2") {
        throw new Error(`Política inválida en ${source}: clave de workerByRisk desconocida "${k}" (usa "1" o "2").`);
      }
      if (!isValidModelChoice(v)) {
        throw new Error(`Política inválida en ${source}: workerByRisk["${k}"] requiere instanceId y model válidos.`);
      }
    }
  }
  if (policy.models !== undefined) {
    if (typeof policy.models !== "object" || !policy.models || Array.isArray(policy.models)) {
      throw new Error(`Política inválida en ${source}: models debe ser un objeto.`);
    }
    rejectUnknownKeys(policy.models, ALLOWED_MODEL_ROLES, source, "models");
    for (const role of ["techLead", "advisor"]) {
      if (policy.models[role] !== undefined && !isValidModelChoice(policy.models[role])) {
        throw new Error(`Política inválida en ${source}: models.${role} inválido.`);
      }
    }
    checkFallbacks(policy.models.advisorFallbacks, policy.models.advisor, "models.advisorFallbacks", { isValidModelChoice, bad: (why) => new Error(`Política inválida en ${source}: ${why}.`) });
  }
  if (policy.contextHints !== undefined && (!Array.isArray(policy.contextHints) || policy.contextHints.some((h) => typeof h !== "string"))) {
    throw new Error(`Política inválida en ${source}: contextHints debe ser un array de strings.`);
  }
  if (Array.isArray(policy.riskRules) && policy.riskRules.some((r) => r?.requiresFullCheck === true) && !(typeof policy.fullCheck === "string" && policy.fullCheck.trim())) {
    throw new Error(`Política inválida en ${source}: hay una riskRule con requiresFullCheck y falta fullCheck.`);
  }
  if (policy.riskRules !== undefined) {
    if (!Array.isArray(policy.riskRules)) {
      throw new Error(`Política inválida en ${source}: riskRules debe ser un array.`);
    }
    const seenStructured = new Map();
    for (const rule of policy.riskRules) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        throw new Error(`Política inválida en ${source}: cada riskRule debe ser un objeto.`);
      }
      rejectUnknownKeys(rule, ALLOWED_RISK_RULE_KEYS, source, "riskRule");
      if (rule.match !== undefined) {
        if (!Array.isArray(rule.match) || rule.match.some((p) => typeof p !== "string")) {
          throw new Error(`Política inválida en ${source}: riskRule.match debe ser un array de strings.`);
        }
        for (const pat of rule.match) {
          const norm = normalizeRelPath(pat);
          if (!norm.ok) {
            throw new Error(`Política inválida en ${source}: patrón inválido en riskRule.match "${pat}" (${norm.reason}).`);
          }
        }
      }
      for (const flag of ["requiresNegativeTest", "requiresFullCheck", "requiresHumanApproval"]) {
        if (rule[flag] !== undefined && typeof rule[flag] !== "boolean") {
          throw new Error(`Política inválida en ${source}: riskRule.${flag} debe ser true o false (recibido: ${JSON.stringify(rule[flag])}).`);
        }
      }
      if (rule.requiresHumanApproval === true && (!Array.isArray(rule.match) || rule.match.length === 0)) {
        throw new Error(`Política inválida en ${source}: una riskRule con requiresHumanApproval necesita rutas en match.`);
      }
      if (rule.risk !== undefined && rule.risk !== 1 && rule.risk !== 2) {
        throw new Error(`Política inválida en ${source}: riskRule.risk debe ser el entero 1 o 2 (recibido: ${JSON.stringify(rule.risk)}).`);
      }
      if (rule.checks !== undefined && (!Array.isArray(rule.checks) || rule.checks.some((c) => typeof c !== "string"))) {
        throw new Error(`Política inválida en ${source}: riskRule.checks debe ser un array de strings.`);
      }
      if (rule.structuredChecks !== undefined) {
        if (!Array.isArray(rule.structuredChecks)) {
          throw new Error(`Política inválida en ${source}: riskRule.structuredChecks debe ser un array.`);
        }
        for (const sc of rule.structuredChecks) validateStructuredCheck(sc, source, seenStructured);
      }
    }
  }
}

export function resolveModel(role, risk = 1, overrides = {}, policy = {}, defaultModels = {}) {
  if (role === "techLead") {
    return overrides.techLeadModel || policy?.models?.techLead || defaultModels.techLead || DEFAULT_WORKERS["2"];
  }
  if (role === "advisor") {
    return overrides.advisorModel || policy?.models?.advisor || defaultModels.advisor || DEFAULT_WORKERS["2"];
  }
  const map = policy?.workerByRisk || {};
  const key = String(risk === 2 ? 2 : 1);
  return map[key] || DEFAULT_WORKERS[key] || DEFAULT_WORKERS["2"];
}

// The advisor of this run and who takes its place when it does not answer, in order (never itself). To be kept in a
// step: a replay with another policy must neither ask somebody new nor sign an old answer with another name.
export function advisorModels(payload, policy, defaultModels) {
  const asesor = resolveModel("advisor", 2, payload, policy, defaultModels);
  return { asesor, reservas: (policy?.models?.advisorFallbacks || []).filter((m) => m.model !== asesor.model) };
}

export function loadRepoPolicy(projectDir, overrides = {}) {
  const repoName = basename(projectDir);
  const candidates = [
    join(projectDir, ".t3", "factory.policy.json"),
    ...getGlobalPoliciesDirs().map((dir) => join(dir, `${repoName}.json`)),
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
  if (overrides.policy) {
    validatePolicy(overrides.policy, "override");
    return { source: "override", policy: overrides.policy, inferredReasons: [] };
  }
  const inferred = inferRepoPolicy(projectDir);
  validatePolicy(inferred.policy, "inferred");
  return { source: "inferred", policy: inferred.policy, inferredReasons: inferred.reasons };
}

export function deriveTaskId(payload) {
  const raw = String(payload?.task || "");
  const firstLine = raw.split(/\r?\n/, 1)[0] || "";
  if (typeof payload?.label === "string" && /^[a-z0-9][a-z0-9._-]{2,48}$/i.test(payload.label.trim())) {
    return payload.label.trim().toLowerCase();
  }
  const heading = firstLine.match(/^#+\s*task\s+([a-z0-9]+)\s*[:\-]\s*(.+)$/i);
  if (heading) {
    const slug = heading[2]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32);
    return `${heading[1].toLowerCase()}-${slug}`.replace(/-$/, "");
  }
  const firstClean = firstLine.replace(/~?\/[^\s)]+/g, " ");
  const mb = firstClean.match(/\b([a-z][a-z0-9]{1,12}-[a-z0-9]+(?:\.[a-z0-9]+)*)\b/i);
  if (mb) return mb[1].toLowerCase();
  return null;
}

function deriveBranch(taskId, kind, fallbackSeed = "", tipo = null) {
  const seedHash = createHash("sha256").update(String(fallbackSeed || "task")).digest("hex").slice(0, 8);
  const base = (taskId || `task-${seedHash}`)
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  return kind === "review-fixes" || tipo === "fix" ? `fix/${base}` : `feat/${base}`;
}

const RUN_SCRIPT_RE = /^(?:bun|pnpm|npm|yarn)\s+run\s+([\w:.-]+)$/;
const RUN_REF_RE = /\b(?:bun|pnpm|npm|yarn)\s+run\s+([\w:.-]+)/g;

// Scripts that `fullCheck` provably runs: follows `<pm> run <script>` references in package.json
// bodies, but stops at the first `cd` (scripts run inside another folder belong to a different
// package.json). Any failure returns an empty set, so nothing is dropped.
export function scriptsCoveredBy(projectDir, fullCheck) {
  const covered = new Set();
  const m = String(fullCheck || "").trim().match(RUN_SCRIPT_RE);
  if (!m) return covered;
  let scripts;
  try {
    scripts = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"))?.scripts;
  } catch {
    return covered;
  }
  if (!scripts || typeof scripts !== "object") return covered;
  const queue = [m[1]];
  while (queue.length > 0) {
    const name = queue.shift();
    if (covered.has(name)) continue;
    covered.add(name); // referenced => runs as part of the full check (even if it only exists to fail)
    if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") continue;
    const beforeCd = scripts[name].split(/(?:^|&&|;|\|\|)\s*cd\s/)[0];
    for (const ref of beforeCd.matchAll(RUN_REF_RE)) queue.push(ref[1]);
  }
  return covered;
}

// The launcher's closed paths, normalized; a malformed one is an error, never silently open.
export function hardStayClearOf(raw) {
  const paths = [];
  const errores = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    const n = normalizeRelPath(p);
    if (n.ok) paths.push(n.path);
    else errores.push(`"${p}" (${n.reason})`);
  }
  return { paths: [...new Set(paths)], errores };
}

export function applyPolicy(projectDir, validacion, payload = {}, overrides = {}) {
  const { source, policy } = loadRepoPolicy(projectDir, overrides);
  const allowed = [];
  for (const p of Array.isArray(validacion.allowedPaths) ? validacion.allowedPaths : []) {
    const n = normalizeRelPath(p);
    if (n.ok) allowed.push(n.path);
  }
  const stayClear = [];
  for (const p of Array.isArray(validacion.stayClearPaths) ? validacion.stayClearPaths : []) {
    const n = normalizeRelPath(p);
    if (n.ok) stayClear.push(n.path);
  }
  // Closed by whoever launched the run: on top of the Tech Lead's, and only a person can open them.
  const hardStayClear = hardStayClearOf(payload.stayClearPaths).paths;
  for (const p of hardStayClear) if (!stayClear.includes(p)) stayClear.push(p);

  const suggested = validacion.riskSuggested === 2 ? 2 : 1;
  let riskFloor = 1;
  let requiresFullCheck = false;
  const riskReasons = [];
  const checks = new Set(Array.isArray(policy.defaultChecks) ? policy.defaultChecks : []);
  const structuredChecks = [];
  const seenStructured = new Set();

  for (const rule of Array.isArray(policy.riskRules) ? policy.riskRules : []) {
    const patterns = Array.isArray(rule.match) ? rule.match : [];
    const hit = allowed.some((f) => patterns.some((pat) => matchGuard(pat, f)));
    if (!hit) continue;
    const rRisk = rule.risk === 2 ? 2 : 1;
    if (rRisk > riskFloor) riskFloor = rRisk;
    if (rule.requiresFullCheck === true) requiresFullCheck = true;
    if (rule.reason && !riskReasons.includes(rule.reason)) riskReasons.push(rule.reason);
    for (const c of Array.isArray(rule.checks) ? rule.checks : []) checks.add(c);
    for (const sc of Array.isArray(rule.structuredChecks) ? rule.structuredChecks : []) {
      const key = sc.label.trim();
      if (!seenStructured.has(key)) {
        seenStructured.add(key);
        structuredChecks.push(sc);
      }
    }
  }

  // Human approval is decided at the end, on the files that really changed (the plan's paths can
  // miss one): carry every rule that asks for it, whether or not the plan touches it today.
  const approvalRules = (Array.isArray(policy.riskRules) ? policy.riskRules : [])
    .filter((r) => r.requiresHumanApproval === true && Array.isArray(r.match) && r.match.length > 0)
    .map((r) => ({ match: [...r.match], reason: typeof r.reason === "string" && r.reason.trim() ? r.reason.trim() : null }));

  const riskLevel = Math.max(suggested, riskFloor);
  const nivelPlan = policy.review ? chooseLevel(policy.review, { propuesto: validacion.nivelRevision ?? null, riskLevel, changedPaths: allowed }).nivel : null;
  const demand = (soloDependencias) => negativeTestDemand(policy, allowed, { suggested, nivel: nivelPlan, soloDependencias });
  const { exige: requiresNegativeTest, porNivel } = demand(onlyDependencies(allowed));
  // Spared for now: Pruebas asks for it if the diff turns out to change something else in a manifest.
  const soloDependencias = !requiresNegativeTest && demand(false).exige;

  const fullCheck =
    typeof policy.fullCheck === "string" && policy.fullCheck.trim()
      ? policy.fullCheck.trim()
      : null;
  if (requiresFullCheck) {
    if (!fullCheck) {
      throw new Error(`Política inválida en ${source}: requiresFullCheck es true pero fullCheck no está definido.`);
    }
    checks.add(fullCheck);
    // Don't run twice what the full check already runs (e.g. `bun run lint` inside `bun run check`).
    const covered = scriptsCoveredBy(projectDir, fullCheck);
    for (const c of [...checks]) {
      const m = c.trim().match(RUN_SCRIPT_RE);
      if (c !== fullCheck && m && covered.has(m[1])) checks.delete(c);
    }
  }
  if (checks.size === 0 && structuredChecks.length === 0 && fullCheck) {
    checks.add(fullCheck);
  }

  const workerCfg = resolveModel("worker", riskLevel, payload, policy);
  const worker = {
    instanceId: workerCfg.instanceId,
    model: workerCfg.model,
    ...(Array.isArray(workerCfg.options) && workerCfg.options.length > 0
      ? { options: workerCfg.options }
      : {}),
  };

  const kind = payload.kind === "review-fixes" ? "review-fixes" : "new";
  const taskId = deriveTaskId(payload);
  const fallbackSeed = payload.rootRunId || payload.task || "task";
  const prNumber = typeof payload.prNumber === "number" ? payload.prNumber : null;
  const baseShaOverride =
    typeof payload.baseSha === "string" && /^[0-9a-f]{7,40}$/i.test(payload.baseSha.trim())
      ? payload.baseSha.trim()
      : null;

  const politica = {
    policySource: source,
    kind,
    ...(taskId ? { taskId } : {}),
    branch: deriveBranch(taskId, kind, fallbackSeed, validacion.ficha?.tipo),
    prNumber,
    baseBranch: typeof policy.baseBranch === "string" ? policy.baseBranch : "main",
    baseShaOverride,
    forge: policy.forge === "none" ? "none" : "github",
    allowNoChecks: policy.allowNoChecks === true,
    ...(Array.isArray(policy.contextHints) && policy.contextHints.length > 0
      ? { contextHints: policy.contextHints }
      : {}),
    riskSuggested: suggested,
    riskFloor,
    riskLevel,
    riskReasons,
    requiresNegativeTest,
    ...(soloDependencias ? { soloDependencias } : {}),
    requiresFullCheck,
    fullCheck,
    requiredChecks: [...checks],
    ...(structuredChecks.length > 0 ? { structuredChecks } : {}),
    allowedPaths: allowed,
    stayClearPaths: stayClear,
    ...(hardStayClear.length ? { hardStayClearPaths: hardStayClear } : {}),
    ...(policy.review ? { inspeccion: true, ...([0, 1, 2].includes(validacion.nivelRevision) ? { nivelRevision: validacion.nivelRevision } : {}) } : {}),
    ...(policy.cleanup ? { cleanup: { ...CLEANUP_DEFAULTS, ...policy.cleanup } } : {}),
    ...(policy.protection ? { protection: { ...PROTECTION_DEFAULTS, ...policy.protection } } : {}),
    ...(policy.scopeExpansion ? { scopeExpansion: { ...SCOPE_EXPANSION_DEFAULTS, ...policy.scopeExpansion } } : {}),
    worker,
    ...(typeof policy.ciTimeout === "string" ? { ciTimeout: policy.ciTimeout } : {}),
    ...(policy.checkWrapper ? { checkWrapper: policy.checkWrapper } : {}),
    // Always present (even empty): its absence means "a run from before approvals" and blocks merge.
    approvalRules,
    ...(policy.ciRunsFullCheck ? { ciRunsFullCheck: true } : {}),
    ...(Array.isArray(policy.ciRequiredChecks) && policy.ciRequiredChecks.length > 0 ? { ciRequiredChecks: policy.ciRequiredChecks } : {}),
  };
  return { ...politica, viabilidad: verifyFeasibility(politica, validacion, porNivel ? nivelPlan : null) };
}
