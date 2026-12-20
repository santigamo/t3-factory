// Is the advisor's pick a real second opinion, and does it agree with the Tech Lead?
// "sin_opinion" when the advisor failed or its pick was replaced by the Tech Lead's: showing
// "same as the Tech Lead" there would fake an agreement nobody made.
export function consensusOf(b, adv) {
  const opciones = Array.isArray(b?.opciones) ? b.opciones : [];
  const tlIdx = b?.recomendada ? opciones.indexOf(b.recomendada) : -1;
  if (!adv) return { state: "sin_asesor", tlIdx, advIdx: -1 };
  if (adv.ok === false || adv.sustituida) return { state: "sin_opinion", tlIdx, advIdx: -1 };
  const advIdx = opciones.indexOf(adv.opcionRecomendada);
  if (advIdx < 0) return { state: "sin_opinion", tlIdx, advIdx: -1 };
  if (tlIdx >= 0 && tlIdx !== advIdx) return { state: "discrepan", tlIdx, advIdx };
  return { state: "coinciden", tlIdx, advIdx };
}

// One sentence for the decision card.
export function consensusLine(c, adv) {
  const tl = c.tlIdx >= 0 ? `la opción ${c.tlIdx + 1}` : null;
  switch (c.state) {
    case "discrepan":
      return `Discrepan: el Tech Lead recomienda ${tl} y el asesor la ${c.advIdx + 1} (confianza ${adv.confianza}).`;
    case "coinciden": {
      const who = tl ? `Coinciden: el Tech Lead y el asesor recomiendan ${tl}` : `El asesor recomienda la opción ${c.advIdx + 1}`;
      const over = adv.veredicto === "sobrebloqueo" ? ". El asesor cree que no hacía falta frenar" : "";
      return `${who}${over} (confianza ${adv.confianza}).`;
    }
    case "sin_opinion": {
      const why = adv?.sustituida ? "el asesor propuso algo que no es ninguna de las opciones" : "el asesor no pudo revisarlo";
      return `Sin segunda opinión: ${why}.${tl ? ` El Tech Lead recomienda ${tl}.` : ""}`;
    }
    default:
      return tl ? `El Tech Lead recomienda ${tl}.` : "";
  }
}

// The option to preselect: the advisor's when it is a real opinion, else the Tech Lead's.
export function recommendedPick(b, adv) {
  const c = consensusOf(b, adv);
  if (c.advIdx >= 0) return b.opciones[c.advIdx];
  return b.recomendada || null;
}
