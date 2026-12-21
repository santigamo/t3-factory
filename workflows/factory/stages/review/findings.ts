// What the panel's findings must survive before anyone acts on them (0 tokens).
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { normalizeRelPath } from "../../shared/glob.ts";

export const VERIFY_BATCH = 6;
const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
export const isSerious = (h) => h.severidad === "blocker" || h.severidad === "major";

// A finding that cites code that is not there is dropped: the reviewer did not read what it says it read.
export function citationProblem(cwd, h) {
  const n = normalizeRelPath(h.archivo);
  if (!n.ok || n.path.endsWith("/")) return "ruta inválida";
  const abs = join(cwd, n.path);
  if (!existsSync(abs) || !lstatSync(abs).isFile() || !realpathSync(abs).startsWith(`${realpathSync(cwd)}/`)) return "el archivo no existe";
  const cita = squash(h.cita);
  if (cita.length < 8) return "sin cita del código";
  if (!squash(readFileSync(abs, "utf8")).includes(cita)) return "la cita no está en el archivo";
  if (squash(h.escenario).length < 30) return "sin escenario de fallo";
  return null;
}

// Every seat's findings in one list with ids, and the ones dropped with why. The seat is kept for the
// report but never shown to the verifier.
export function collectFindings(cwd, seats) {
  const hallazgos = [];
  const descartados = [];
  for (const s of seats) {
    for (const h of s.hallazgos || []) {
      const item = { ...h, id: `H${hallazgos.length + descartados.length + 1}`, asiento: s.id };
      const why = h.origen === "heredado" ? "ya estaba en la base y el cambio no depende de ello" : citationProblem(cwd, h);
      if (why) descartados.push({ ...item, motivo: why });
      else hallazgos.push(item);
    }
  }
  return { hallazgos, descartados };
}

export function batches(list, size = VERIFY_BATCH) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const RANK = { blocker: 2, major: 1, minor: 0 };

// The verifier's word on each serious finding. No word, or a contradictory one, keeps it open: only an
// explicit "falso" drops it. Minors are listed as they came (nobody checked them).
export function mergeVerdicts(hallazgos, verdicts) {
  const byId = new Map();
  for (const v of verdicts) byId.set(v.id, byId.has(v.id) ? null : v);
  const out = { confirmados: [], sinComprobar: [], menores: [], descartados: [], duplicados: [] };
  const serious = new Set(hallazgos.filter(isSerious).map((h) => h.id));
  const resolved = hallazgos.map((h) => ({ h, v: serious.has(h.id) ? byId.get(h.id) : undefined }));
  for (const { h, v } of resolved) {
    if (!serious.has(h.id)) out.menores.push(h);
    else if (v?.veredicto === "falso") out.descartados.push({ ...h, motivo: v.motivo });
    else if (v?.veredicto === "confirmado") {
      const item = { ...h, severidad: v.severidad, tocaDiseno: v.tocaDiseno === true, comprobacion: v.motivo };
      if (isSerious(item)) out.confirmados.push(item);
      else out.menores.push(item);
    } else out.sinComprobar.push({ ...h, comprobacion: v?.motivo || "el verificador no se pronunció" });
  }
  // A duplicate goes away only into a finding that stays open; it lends its severity, seat and design flag.
  for (const { h, v } of resolved) {
    if (!v?.duplicadoDe || v.duplicadoDe === h.id) continue;
    const at = out.confirmados.findIndex((x) => x.id === h.id);
    const into = out.confirmados.find((x) => x.id === v.duplicadoDe);
    if (at < 0 || !into) continue;
    const [dup] = out.confirmados.splice(at, 1);
    if (RANK[dup.severidad] > RANK[into.severidad]) into.severidad = dup.severidad;
    into.tocaDiseno = into.tocaDiseno || dup.tocaDiseno;
    into.tambien = [...(into.tambien || []), dup.asiento];
    out.duplicados.push({ id: dup.id, de: into.id });
  }
  out.confirmados.sort((a, b) => RANK[b.severidad] - RANK[a.severidad]);
  return out;
}

// limpio: every seat answered and nothing serious is open.
export function reviewVerdict({ asientos, confirmados, sinComprobar, arbolIntacto }) {
  if (asientos.some((a) => !a.ok) || !arbolIntacto) return "incompleta";
  return confirmados.length || sinComprobar.length ? "con_hallazgos" : "limpia";
}
