// Simple relative path normalization and glob matching.
// Supports `**`, `*`, and directory prefixes ending with `/`.
import { posix } from "node:path";

export function normalizeRelPath(raw) {
  if (typeof raw !== "string") return { ok: false, error: "ruta no es string" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "ruta vacía" };
  if (trimmed.includes("\\")) return { ok: false, error: `barra invertida no permitida: "${raw}"` };
  if (trimmed.startsWith("/")) return { ok: false, error: `ruta absoluta no permitida: "${raw}"` };
  const norm = posix.normalize(trimmed);
  if (!norm || norm === ".") return { ok: false, error: `ruta vacía o raíz: "${raw}"` };
  if (norm === ".." || norm.startsWith("../")) {
    return { ok: false, error: `ruta escapa del repo: "${raw}"` };
  }
  return { ok: true, path: norm };
}

export function isGlobPattern(p) {
  return /[*?\[]/.test(String(p || ""));
}

export function matchGlob(pattern, relPath) {
  const normP = posix.normalize(String(pattern || "").trim().replace(/\\/g, "/"));
  const normF = posix.normalize(String(relPath || "").trim().replace(/\\/g, "/"));
  if (!normP || normP === ".") return false;
  if (normP.endsWith("/")) return normF.startsWith(normP);
  const reStr = normP
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${reStr}$`).test(normF);
}
