// "Fuera de alcance": the Tech Lead's verdict for a task the factory should not attempt as it is.
// The run stops in Encargo without asking anyone and hands the reason to whoever supervises it
// (final.json -> fueraDeAlcance), who decides: ask, split, answer or drop it. Closed list of reasons
// so runs can be counted later; the UI keeps its own copy of the labels (apps/factory-ui/src/lib).
export const FUERA_DE_ALCANCE_MOTIVOS = {
  ambigua: "petición ambigua",
  epica: "épica sin partir",
  consulta: "solo consulta",
  no_verificable: "no verificable",
  fuera_del_repo: "fuera del repo",
};

export const MOTIVO_IDS = Object.keys(FUERA_DE_ALCANCE_MOTIVOS);
export const MAX_PARTES = 6;

// One line for the run's stop reason (what the UI and T3 show).
export function formatFueraDeAlcance(f) {
  const label = FUERA_DE_ALCANCE_MOTIVOS[f?.motivo] || String(f?.motivo || "sin motivo");
  const why = typeof f?.explicacion === "string" && f.explicacion.trim() ? `: ${f.explicacion.trim()}` : "";
  return `fuera de alcance (${label})${why}`;
}
