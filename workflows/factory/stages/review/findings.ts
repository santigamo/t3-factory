// What the panel's findings must survive before anyone acts on them (0 tokens).
import { gitTry } from "../../shared/git.ts";
import { normalizeRelPath } from "../../shared/glob.ts";

export const VERIFY_BATCH = 6;
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
export const isSerious = (h) => h.severidad === "blocker" || h.severidad === "major";

// Files as they are in a commit: what was published, whatever a reviewer did to the worktree since.
export function commitReader(cwd) {
  const cache = new Map();
  return (sha, path) => {
    const key = `${sha}:${path}`;
    if (!cache.has(key)) {
      const res = gitTry(cwd, ["cat-file", "blob", key]);
      cache.set(key, res.ok ? squash(res.stdout) : null);
    }
    return cache.get(key);
  };
}

// A finding that cites code that is not there is dropped: the reviewer did not read what it says it read.
// Code the change removed counts too, in the files it touched: what is missing can be the failure.
export function citationProblem(h, { read, baseSha, commitSha, changedPaths }) {
  const n = normalizeRelPath(h.archivo);
  if (!n.ok || n.path.endsWith("/")) return "ruta inválida";
  const sources = [read(commitSha, n.path), changedPaths.includes(n.path) ? read(baseSha, n.path) : null].filter((t) => t !== null);
  if (!sources.length) return "el archivo no existe";
  const cita = squash(h.cita);
  if (cita.length < 8) return "sin cita del código";
  // Copied from a diff with its mark: the code is the same.
  const bare = cita.replace(/^[+-]\s*/, "");
  if (!sources.some((t) => t.includes(cita) || (bare.length >= 8 && t.includes(bare)))) return "la cita no está en el archivo";
  if (squash(h.escenario).length < 30) return "sin escenario de fallo";
  return null;
}

const cut = (s, n) => (String(s || "").length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ""));

// Every seat's findings in one list with ids, and the ones dropped with why. The seat is kept for the
// report but never shown to the verifier. Pure over the commits: a replay gets the same list.
export function collectFindings(seats, ctx) {
  const hallazgos = [];
  const descartados = [];
  for (const s of seats) {
    for (const h of s.hallazgos || []) {
      const why = h.origen === "heredado" ? "ya estaba en la base y el cambio no depende de ello" : citationProblem(h, ctx);
      const item = {
        ...h,
        id: `H${hallazgos.length + descartados.length + 1}`,
        asiento: s.id,
        titulo: cut(h.titulo, 160),
        cita: cut(h.cita, 240),
        escenario: cut(h.escenario, 700),
        arreglo: cut(h.arreglo, 300),
      };
      if (why) descartados.push({ ...item, motivo: why });
      else hallazgos.push(item);
    }
  }
  return { hallazgos, descartados };
}

// What a seat says it did not read. "ninguna" and the like are an empty answer.
export function unreadParts(list) {
  return (list || []).map((x) => squash(x)).filter((x) => x && !/^(?:ningun[oa]?|nada|none|n\/?a|-)\.?$/i.test(x)).map((x) => cut(x, 200));
}

export function batches(list, size = VERIFY_BATCH) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const RANK = { blocker: 2, major: 1, minor: 0 };

// The verifier's word on each serious finding. No word, or a contradictory one, keeps it open: it closes
// only on an explicit "falso" or when the verifier confirms it as a mere minor (listed as `rebajado`).
// One that touches the design stays open whatever its size. Minors come as they were: nobody checks them.
export function mergeVerdicts(hallazgos, verdicts) {
  const byId = new Map();
  for (const v of verdicts) byId.set(v.id, byId.has(v.id) ? null : v);
  const out = { confirmados: [], sinComprobar: [], menores: [], descartados: [], duplicados: [] };
  for (const h of hallazgos) {
    if (!isSerious(h)) {
      out.menores.push(h);
      continue;
    }
    const v = byId.get(h.id);
    const comprobacion = cut(v?.motivo, 500);
    if (v?.veredicto === "falso") out.descartados.push({ ...h, motivo: comprobacion });
    else if (v?.veredicto === "confirmado") {
      const item = { ...h, severidad: v.severidad, tocaDiseno: v.tocaDiseno === true, comprobacion };
      if (isSerious(item) || item.tocaDiseno) out.confirmados.push(item);
      else out.menores.push({ ...item, rebajado: true });
    } else out.sinComprobar.push({ ...h, comprobacion: comprobacion || "el verificador no se pronunció" });
  }
  // Duplicates join the finding at the end of their chain, among the ones that stay open; a cycle keeps
  // its first id. The survivor takes the highest severity, the design flag and every seat.
  const open = new Map(out.confirmados.map((h) => [h.id, h]));
  const rootOf = (id) => {
    const path = [id];
    for (;;) {
      const next = byId.get(path.at(-1))?.duplicadoDe;
      if (!next || !open.has(next)) return path.at(-1);
      const at = path.indexOf(next);
      if (at >= 0) return path.slice(at).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0];
      path.push(next);
    }
  };
  for (const dup of [...out.confirmados]) {
    const root = rootOf(dup.id);
    if (root === dup.id) continue;
    const into = open.get(root);
    if (RANK[dup.severidad] > RANK[into.severidad]) into.severidad = dup.severidad;
    into.tocaDiseno = into.tocaDiseno || dup.tocaDiseno;
    into.tambien = [...new Set([...(into.tambien || []), dup.asiento])].filter((a) => a !== into.asiento);
    out.duplicados.push({ id: dup.id, de: root });
  }
  const merged = new Set(out.duplicados.map((d) => d.id));
  out.confirmados = out.confirmados.filter((h) => !merged.has(h.id)).sort((a, b) => RANK[b.severidad] - RANK[a.severidad]);
  return out;
}

// limpia: every seat answered and read it all, nobody touched the tree and nothing serious is open.
export function reviewVerdict({ asientos, confirmados, sinComprobar, arbolIntacto }) {
  if (asientos.some((a) => !a.ok || a.sinRevisar.length) || !arbolIntacto) return "incompleta";
  return confirmados.length || sinComprobar.length ? "con_hallazgos" : "limpia";
}
