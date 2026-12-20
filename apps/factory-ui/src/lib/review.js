// Is the advisor's pick a real second opinion, and does it agree with the Tech Lead?
// States: coinciden | discrepan | sin_opinion (advisor failed or named no option) |
// solo_asesor (no Tech Lead pick to compare) | sin_asesor (no advice at all).
// Never "same as the Tech Lead" when the advisor's pick was really the Tech Lead's stand-in.
export function consensusOf(b, adv) {
  const opciones = Array.isArray(b?.opciones) ? b.opciones : [];
  const tlIdx = b?.recomendada ? opciones.indexOf(b.recomendada) : -1;
  // Synthetic blockers (open PRs) come with a default, not a Tech Lead recommendation.
  const byDefault = String(b?.id || "").startsWith("pr-conflict");
  const base = { tlIdx, advIdx: -1, byDefault };
  if (!adv) return { ...base, state: "sin_asesor" };
  if (adv.ok === false) return { ...base, state: "sin_opinion", reason: "fallo" };
  const advIdx = adv.sustituida ? -1 : opciones.indexOf(adv.opcionRecomendada);
  if (advIdx < 0) return { ...base, state: "sin_opinion", reason: "invalida" };
  if (tlIdx < 0) return { ...base, advIdx, state: "solo_asesor" };
  return { ...base, advIdx, state: tlIdx === advIdx ? "coinciden" : "discrepan" };
}

// One sentence for the decision card.
export function consensusLine(c, adv) {
  const n = (i) => `la opción ${i + 1}`;
  const first = c.byDefault ? "La opción por defecto es" : "El Tech Lead recomienda";
  switch (c.state) {
    case "discrepan":
      return `Discrepan: ${c.byDefault ? "la opción por defecto es" : "el Tech Lead recomienda"} ${n(c.tlIdx)} y el asesor la ${c.advIdx + 1} (confianza ${adv.confianza}).`;
    case "coinciden": {
      const over = adv.veredicto === "sobrebloqueo" ? ". El asesor cree que no hacía falta frenar" : "";
      const who = c.byDefault ? `El asesor recomienda ${n(c.advIdx)}, la opción por defecto` : `Coinciden: el Tech Lead y el asesor recomiendan ${n(c.advIdx)}`;
      return `${who}${over} (confianza ${adv.confianza}).`;
    }
    case "solo_asesor":
      return `El asesor recomienda ${n(c.advIdx)} (confianza ${adv.confianza}).`;
    case "sin_opinion": {
      const why = c.reason === "fallo" ? "el asesor no pudo revisarlo" : "el asesor propuso algo que no es ninguna de las opciones";
      return `Sin segunda opinión: ${why}.${c.tlIdx >= 0 ? ` ${first} ${n(c.tlIdx)}.` : ""}`;
    }
    default:
      return c.tlIdx >= 0 ? `${first} ${n(c.tlIdx)}.` : "";
  }
}

// The option to preselect: the advisor's when it is a real opinion, else the Tech Lead's.
export function recommendedPick(b, adv) {
  const c = consensusOf(b, adv);
  if (c.advIdx >= 0) return b.opciones[c.advIdx];
  return b.recomendada || null;
}

// The advice only when it is a real opinion (for notes, feedback and anything quoting it).
export function realAdvice(b, adv) {
  return consensusOf(b, adv).advIdx >= 0 ? adv : null;
}

// Short label for a whole review (list rows): the most decision-relevant state wins.
// Open-PR blockers have a default option, not a Tech Lead pick: they are named apart.
export function reviewSummary(blockers, advice) {
  const list = Array.isArray(blockers) ? blockers : [];
  const byId = Object.fromEntries((Array.isArray(advice) ? advice : []).map((a) => [a.blockerId, a]));
  const all = list.map((b) => consensusOf(b, byId[b.id]));
  const own = all.filter((c) => !c.byDefault);
  const count = (st) => own.filter((c) => c.state === st).length;
  if (count("discrepan")) return { tone: "warn", label: own.length > 1 ? `${count("discrepan")} de ${own.length} con discrepancia` : "Tech Lead y asesor discrepan" };
  if (all.some((c) => c.byDefault && c.state === "discrepan")) return { tone: "warn", label: "El asesor no elige la opción por defecto ante un PR abierto" };
  if (count("sin_opinion")) return { tone: "muted", label: "Sin segunda opinión" };
  if (own.length && count("coinciden") === own.length) {
    return { tone: "ok", label: all.length > own.length ? "Tech Lead y asesor coinciden · hay PRs abiertos" : "Tech Lead y asesor coinciden" };
  }
  if (all.length > own.length) return { tone: "muted", label: "Hay PRs abiertos que tocan el plan" };
  return null;
}

// The answer's opening paragraph as plain text: the conclusion the side agent is asked to lead with.
export function conclusionOf(answer) {
  const first =
    String(answer || "")
      .trim()
      .split(/\n\s*\n/)[0] || "";
  return first
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|`/g, "")
    .trim()
    .slice(0, 800);
}
