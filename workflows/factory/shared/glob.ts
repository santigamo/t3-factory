// Minimal path normalization and glob matching (no external deps).

export function normalizeRelPath(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "no es string" };
  const s = raw.trim().replaceAll("\\", "/");
  if (!s) return { ok: false, reason: "vacía" };
  if (s.includes("\0")) return { ok: false, reason: "carácter nulo" };
  if (s.startsWith("/") || /^[A-Za-z]:\//.test(s)) return { ok: false, reason: "debe ser relativa" };
  if (s.includes("//")) return { ok: false, reason: "barra doble" };
  const hadTrailingSlash = s.endsWith("/");
  const trimmed = hadTrailingSlash ? s.slice(0, -1) : s;
  const parts = trimmed.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return { ok: false, reason: "sin normalizar ('.' o '..')" };
  }
  return { ok: true, path: hadTrailingSlash ? `${parts.join("/")}/` : parts.join("/") };
}

// Brackets are not one: `matchGlob` reads them as they are, and `app/[id]/page.tsx` is a file.
export function isGlobPattern(p) {
  return typeof p === "string" && (p.endsWith("/") || /[*?]/.test(p));
}

export function matchGlob(pattern, target) {
  const np = normalizeRelPath(pattern);
  const nt = normalizeRelPath(target);
  if (!np.ok || !nt.ok) return false;
  const pat = np.path;
  const tgt = nt.path;
  if (pat.endsWith("/")) {
    return tgt.startsWith(pat);
  }
  // Convert glob safely:
  //   **/* -> (?:.+/)?  (so `src/**/x.ts` matches both `src/x.ts` and `src/a/b/x.ts`)
  //   **/  -> (?:.+/)?
  //   **   -> .*
  //   *    -> [^/]*
  //   ?    -> [^/]
  //   regex metachars (including `[` / `]`) escaped literally
  let re = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          re += "(?:.+/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re).test(tgt);
}

// Paths a person opens in an answer: exact files, folders (with or without the last `/`) or patterns. Not a way to
// open the whole repo: the first part has to be a name, whole (`**.ts` or `*a/` would open everything too). { abre, noAbre }
export function readOpened(list) {
  const abre = [];
  const noAbre = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const n = normalizeRelPath(raw);
    const first = n.ok ? n.path.split("/")[0] : "";
    if (first && !/[*?]/.test(first) && first.toLowerCase() !== ".git") abre.push(n.path);
    else if (String(raw).trim()) noAbre.push(String(raw).trim().slice(0, 200));
  }
  return { abre: [...new Set(abre)], noAbre };
}

export function opens(pattern, path) {
  return matchGlob(pattern, path) || matchGlob(`${pattern.replace(/\/$/, "")}/`, path);
}

// For rules that restrict (closed paths, risk, approvals): on a case-insensitive disk `INFRA/x` is
// `infra/x`, so a different casing must not slip past them.
export function matchGuard(pattern, target) {
  return matchGlob(String(pattern).toLowerCase(), String(target).toLowerCase());
}
