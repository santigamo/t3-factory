// A decision answers its blocker with one of its options, or (except for the PR-conflict blockers,
// whose options drive code) with the reviewer's own non-empty answer.
export function hasFixedOptions(b) {
  return Array.isArray(b?.optionIds) && b.optionIds.length > 0;
}

export function isValidDecision(b, dec) {
  if (!dec) return false;
  if (dec.personalizada === true) return !hasFixedOptions(b) && typeof dec.respuesta === "string" && dec.respuesta.trim() !== "";
  if (dec.optionId !== undefined) {
    const hit = Array.isArray(b.optionIds) ? b.optionIds.find((o) => o.id === dec.optionId) : null;
    return Boolean(hit) && dec.respuesta === hit.label;
  }
  return b.opciones.includes(dec.respuesta);
}

// Human review gate: pauses only on real blockers, yaResuelto, or PR conflicts/unknowns.
export function makeHumanReviewNode({ T3, Effect, Option, schemas }) {
  const { wait, stop } = T3;
  const { RevisionSchema } = schemas;

  // `resueltos`: settled before asking. Answering one again is allowed, but with a real answer.
  return Effect.fn(function* (bloqueantes, resueltos = []) {
    const espera = yield* wait("revision-humana", {
      returns: RevisionSchema,
      timeout: "2 days",
    });
    if (Option.isNone(espera) || espera.value.accion === "parar") {
      return yield* stop("parado por revisión humana");
    }
    const revision = espera.value;
    if (revision.accion === "cerrar") {
      return yield* stop("ticket cerrado como ya resuelto");
    }
    for (const b of bloqueantes) {
      const dec = revision.decisiones.find((d) => d.id === b.id);
      if (!isValidDecision(b, dec)) {
        return yield* stop(`Revisión humana incompleta o inválida para bloqueante "${b.id}".`);
      }
    }
    for (const b of resueltos) {
      const dec = revision.decisiones.find((d) => d.id === b.id);
      if (dec && !isValidDecision(b, dec)) return yield* stop(`Revisión humana inválida para "${b.id}", que ya estaba decidido.`);
    }
    return revision;
  });
}
