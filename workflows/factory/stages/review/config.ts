// The repo's `review` policy: which reviewers look at a PR and how the level is chosen.
import { matchGuard, normalizeRelPath } from "../../shared/glob.ts";
import { BUILTIN_LENSES, isLensFile } from "./lenses.ts";

const REVIEW_KEYS = new Set(["levels", "verifier", "timeout", "fixRounds"]);
const LEVEL_KEYS = new Set(["match", "maxLines", "seats"]);
const SEAT_KEYS = new Set(["id", "model", "lenses"]);
export const DEFAULT_REVIEW_TIMEOUT = "20 minutes";

export function validateReview(review, source, isValidModelChoice) {
  const bad = (why) => new Error(`Política inválida en ${source}: review ${why}.`);
  const plain = (o) => o && typeof o === "object" && !Array.isArray(o);
  const keys = (o, allowed, where) => {
    for (const k of Object.keys(o)) if (!allowed.has(k)) throw bad(`no admite la clave "${k}" en ${where}`);
  };
  if (!plain(review)) throw bad("debe ser un objeto");
  keys(review, REVIEW_KEYS, "la raíz");
  if (!isValidModelChoice(review.verifier)) throw bad("necesita verifier (instanceId y model): quien comprueba los hallazgos en el código");
  if (review.timeout !== undefined && !/^[1-9]\d? minutes$/.test(review.timeout)) throw bad('timeout debe ser como "20 minutes" (máximo 99)');
  if (review.fixRounds !== undefined && review.fixRounds !== 0 && review.fixRounds !== 1) throw bad("fixRounds debe ser 0 (solo informa) o 1 (una vuelta al Taller)");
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
    if (level.match !== undefined && (!Array.isArray(level.match) || level.match.some((g) => typeof g !== "string" || !normalizeRelPath(g).ok))) {
      throw bad(`${where}.match debe ser una lista de patrones relativos`);
    }
    if (!Array.isArray(level.seats) || level.seats.length === 0 || level.seats.length > 8) throw bad(`${where} necesita entre 1 y 8 seats`);
    const ids = new Set();
    for (const seat of level.seats) {
      if (!plain(seat)) throw bad(`${where}: cada seat debe ser un objeto`);
      keys(seat, SEAT_KEYS, `un seat de ${where}`);
      if (typeof seat.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(seat.id) || ids.has(seat.id)) throw bad(`${where}: cada seat necesita un id único en minúsculas`);
      ids.add(seat.id);
      if (!isValidModelChoice(seat.model)) throw bad(`${where}: el seat "${seat.id}" necesita model (instanceId y model)`);
      if (!Array.isArray(seat.lenses) || seat.lenses.length === 0) throw bad(`${where}: el seat "${seat.id}" necesita lenses`);
      for (const l of seat.lenses) {
          const file = typeof l === "string" && isLensFile(l) && (/^(?:\/|~\/)/.test(l) || normalizeRelPath(l).ok) && !l.endsWith("/");
          if (typeof l !== "string" || !(file || Object.hasOwn(BUILTIN_LENSES, l))) {
          throw bad(`${where}: lente desconocida "${l}" (${Object.keys(BUILTIN_LENSES).join(", ")}, o la ruta de un archivo)`);
        }
      }
    }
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
