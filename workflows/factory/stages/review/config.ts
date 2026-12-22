// The repo's `review` policy: which reviewers look at a PR and how the level is chosen.
import { checkFallbacks } from "../../shared/fallback.ts";
import { matchGuard, normalizeRelPath } from "../../shared/glob.ts";
import { BUILTIN_LENSES, isLensFile } from "./lenses.ts";

const REVIEW_KEYS = new Set(["levels", "verifier", "timeout", "fixRounds", "agreedMinors", "checkMinors", "secondOpinion", "security"]);
const LEVEL_KEYS = new Set(["match", "maxLines", "seats", "negativeTest"]);
const SEAT_KEYS = new Set(["id", "model", "lenses", "trial", "fallbacks"]);
const SECOND_KEYS = new Set(["models", "max"]);
export const DEFAULT_SECOND_MAX = 6;
const SECURITY_KEYS = new Set(["model", "match", "level", "lenses", "fallbacks"]);
// The seat `security` adds to the panel, and who signs what the factory itself finds missing.
export const SECURITY_SEAT = "seguridad";
export const FACTORY_SEAT = "factory";
// Where a mistake tends to be a security one, in any repo. A policy's `match` replaces it.
export const SECURITY_MATCH = [
  "**/auth/**", "**/access/**", "**/permissions/**", "**/security/**", "**/*auth*", "**/*login*", "**/*session*", "**/*permission*", "**/*access*", "**/*token*", "**/*secret*", "**/*crypt*",
  "**/*webhook*", "**/middleware*", "**/middleware/**", "**/*upload*", "**/migrations/**", "**/*.sql", ".github/workflows/**", "**/Dockerfile*", "**/*.tf",
];
export const DEFAULT_REVIEW_TIMEOUT = "20 minutes";

// Who makes each model, whatever app serves it ("opencode-go/glm-5.3": Zhipu), by the whole words of its name. One
// nobody listed, or with the names of two (a model trained on another's), is not guessed: taking two models of one
// maker for strangers would spoil the comparison without anybody noticing.
const MAKERS = {
  anthropic: ["claude", "opus", "sonnet", "haiku", "fable"],
  openai: ["gpt", "chatgpt", "codex"],
  google: ["gemini", "gemma"],
  mistral: ["mistral", "mixtral", "ministral", "devstral", "codestral", "magistral", "pixtral"],
  xai: ["grok"],
  zhipu: ["glm", "chatglm"],
  deepseek: ["deepseek"],
  alibaba: ["qwen", "qwq"],
  moonshot: ["kimi"],
  minimax: ["minimax"],
  meta: ["llama", "codellama"],
  cohere: ["command"],
  amazon: ["nova"],
  microsoft: ["phi"],
  nvidia: ["nemotron"],
};
export function makerOf(model) {
  const name = String(model || "").toLowerCase().split("/").pop();
  const words = new Set(name.match(/[a-z]+/g) || []);
  const found = Object.keys(MAKERS).filter((m) => MAKERS[m].some((w) => words.has(w)) || (m === "openai" && /(?:^|[^a-z0-9])o\d/.test(name)));
  return found.length === 1 ? found[0] : null;
}

export function validateReview(review, source, isValidModelChoice) {
  const bad = (why) => new Error(`Política inválida en ${source}: review ${why}.`);
  const plain = (o) => o && typeof o === "object" && !Array.isArray(o);
  const keys = (o, allowed, where) => {
    for (const k of Object.keys(o)) if (!allowed.has(k)) throw bad(`no admite la clave "${k}" en ${where}`);
  };
  // Only the second opinion needs to know who makes each one.
  const knownMakers = (models, where) => {
    const unknown = review.secondOpinion && models.find((m) => !makerOf(m.model));
    if (unknown) throw bad(`secondOpinion no sabe quién fabrica "${unknown.model}" (${where}): añádelo a MAKERS en stages/review/config.ts`);
  };
  if (!plain(review)) throw bad("debe ser un objeto");
  keys(review, REVIEW_KEYS, "la raíz");
  if (!isValidModelChoice(review.verifier)) throw bad("necesita verifier (instanceId y model): quien comprueba los hallazgos en el código");
  if (review.timeout !== undefined && !/^[1-9]\d? minutes$/.test(review.timeout)) throw bad('timeout debe ser como "20 minutes" (máximo 99)');
  if (review.fixRounds !== undefined && review.fixRounds !== 0 && review.fixRounds !== 1) throw bad("fixRounds debe ser 0 (solo informa) o 1 (una vuelta al Taller)");
  if (review.agreedMinors !== undefined && (!Number.isInteger(review.agreedMinors) || review.agreedMinors < 2 || review.agreedMinors > 8)) throw bad("agreedMinors debe ser un entero entre 2 y 8: cuántos revisores deben coincidir en un menor");
  if (review.checkMinors !== undefined && typeof review.checkMinors !== "boolean") throw bad("checkMinors debe ser true o false");
  if (review.secondOpinion !== undefined) {
    const s = review.secondOpinion;
    if (!plain(s)) throw bad("secondOpinion debe ser un objeto");
    keys(s, SECOND_KEYS, "secondOpinion");
    if (!Array.isArray(s.models) || !s.models.length || s.models.length > 4 || !s.models.every(isValidModelChoice)) throw bad("secondOpinion.models necesita entre 1 y 4 modelos (instanceId y model)");
    knownMakers([...s.models, review.verifier], "secondOpinion");
    if (s.models.some((m) => makerOf(m.model) === makerOf(review.verifier.model))) throw bad("secondOpinion.models no puede tener un modelo del mismo proveedor que verifier");
    if (s.max !== undefined && (!Number.isInteger(s.max) || s.max < 1 || s.max > 24)) throw bad("secondOpinion.max debe ser un entero entre 1 y 24: hallazgos por run");
  }
  const lensOk = (l) => typeof l === "string" && (Object.hasOwn(BUILTIN_LENSES, l) || (isLensFile(l) && (/^(?:\/|~\/)/.test(l) || normalizeRelPath(l).ok) && !l.endsWith("/")));
  const patterns = (list) => Array.isArray(list) && list.every((g) => typeof g === "string" && normalizeRelPath(g).ok);
  if (review.security !== undefined) {
    const s = review.security;
    if (!plain(s)) throw bad("security debe ser un objeto");
    keys(s, SECURITY_KEYS, "security");
    if (!isValidModelChoice(s.model)) throw bad("security necesita model (instanceId y model)");
    checkFallbacks(s.fallbacks, s.model, "security.fallbacks", { isValidModelChoice, bad });
    knownMakers([s.model, ...(s.fallbacks || [])], "security");
    if (s.match !== undefined && !patterns(s.match)) throw bad("security.match debe ser una lista de patrones relativos");
    if (s.level !== undefined && ![0, 1, 2].includes(s.level)) throw bad("security.level debe ser 0, 1 o 2: desde ese nivel entra siempre");
    if (s.lenses !== undefined && (!Array.isArray(s.lenses) || !s.lenses.length || !s.lenses.every(lensOk))) throw bad("security.lenses debe ser una lista de lentes");
  }
  if (!plain(review.levels)) throw bad("necesita levels");
  keys(review.levels, new Set(["0", "1", "2"]), "levels");
  for (const n of ["1", "2"]) if (!review.levels[n]) throw bad(`necesita levels["${n}"]`);
  for (const [n, level] of Object.entries(review.levels)) {
    const where = `levels["${n}"]`;
    if (!plain(level)) throw bad(`${where} debe ser un objeto`);
    keys(level, LEVEL_KEYS, where);
    if (n === "0" && (!Number.isInteger(level.maxLines) || level.maxLines < 1)) throw bad(`${where} necesita maxLines: por encima se revisa con el nivel 1`);
    if (n !== "0" && level.maxLines !== undefined) throw bad(`${where} no admite maxLines (solo el nivel 0)`);
    if (n === "0" && level.match !== undefined) throw bad(`${where} no admite match: las rutas solo suben el nivel`);
    if (level.match !== undefined && !patterns(level.match)) throw bad(`${where}.match debe ser una lista de patrones relativos`);
    if (level.negativeTest !== undefined && typeof level.negativeTest !== "boolean") throw bad(`${where}.negativeTest debe ser true o false`);
    if (!Array.isArray(level.seats) || level.seats.length === 0 || level.seats.length > 8) throw bad(`${where} necesita entre 1 y 8 seats`);
    const ids = new Set();
    for (const seat of level.seats) {
      if (!plain(seat)) throw bad(`${where}: cada seat debe ser un objeto`);
      keys(seat, SEAT_KEYS, `un seat de ${where}`);
      if (typeof seat.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(seat.id) || ids.has(seat.id)) throw bad(`${where}: cada seat necesita un id único en minúsculas`);
      if (seat.id === FACTORY_SEAT || (review.security && seat.id === SECURITY_SEAT)) throw bad(`${where}: el id "${seat.id}" está reservado`);
      ids.add(seat.id);
      if (!isValidModelChoice(seat.model)) throw bad(`${where}: el seat "${seat.id}" necesita model (instanceId y model)`);
      checkFallbacks(seat.fallbacks, seat.model, `${where}: fallbacks del seat "${seat.id}"`, { isValidModelChoice, bad });
      if (seat.trial && seat.fallbacks) throw bad(`${where}: el seat "${seat.id}" está a prueba (trial) y no admite fallbacks: se compararía otro modelo`);
      knownMakers([seat.model, ...(seat.fallbacks || [])], where);
      if (seat.trial !== undefined && typeof seat.trial !== "boolean") throw bad(`${where}: trial del seat "${seat.id}" debe ser true o false`);
      if (!Array.isArray(seat.lenses) || seat.lenses.length === 0) throw bad(`${where}: el seat "${seat.id}" necesita lenses`);
      for (const l of seat.lenses) {
        if (!lensOk(l)) throw bad(`${where}: lente desconocida "${l}" (${Object.keys(BUILTIN_LENSES).join(", ")}, o la ruta de un archivo)`);
      }
    }
    if (level.seats.every((s) => s.trial === true)) throw bad(`${where} necesita algún seat que no esté a prueba (trial)`);
  }
}

// The Tech Lead proposes a level; risk, the policy's paths and the size of the real diff only raise it.
export function chooseLevel(review, { propuesto = null, riskLevel = 1, changedPaths = [], changedLines = 0, ampliados = 0 }) {
  const known = [0, 1, 2].includes(propuesto);
  let nivel = known ? propuesto : 1;
  const motivos = [known ? `propuesto por el Tech Lead: ${propuesto}` : "sin propuesta: 1"];
  const raise = (to, why) => {
    if (to <= nivel) return;
    nivel = to;
    motivos.push(`${why}: ${to}`);
  };
  if (!review.levels["0"]) raise(1, "el repo no tiene nivel 0");
  else if (changedLines > review.levels["0"].maxLines) raise(1, `${changedLines} líneas (máximo del nivel 0: ${review.levels["0"].maxLines})`);
  // The Tech Lead proposed the level without knowing about them.
  if (ampliados > 0) raise(1, `${ampliados} archivos añadidos al plan`);
  if (riskLevel >= 2) raise(2, "riesgo 2");
  for (const n of [1, 2]) {
    const hit = changedPaths.find((p) => (review.levels[String(n)].match || []).some((g) => matchGuard(g, p)));
    if (hit) raise(n, `toca ${hit}`);
  }
  return { nivel, motivos };
}

// The security reviewer: from its level up, and at any level when the change touches one of its paths.
export function securitySeat(review, { nivel, changedPaths = [] }) {
  const s = review.security;
  if (!s) return null;
  const hit = changedPaths.find((p) => (s.match || SECURITY_MATCH).some((g) => matchGuard(g, p)));
  const always = nivel >= (s.level ?? 2);
  if (!hit && !always) return null;
  return { seat: { id: SECURITY_SEAT, model: s.model, lenses: s.lenses || [SECURITY_SEAT], ...(s.fallbacks ? { fallbacks: s.fallbacks } : {}) }, motivo: `revisión de seguridad: ${hit ? `toca ${hit}` : `nivel ${nivel}`}` };
}
