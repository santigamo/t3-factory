// Human review gate: pauses only on real blockers, yaResuelto, or PR conflicts/unknowns.
export function makeHumanReviewNode({ T3, Effect, Option, schemas }) {
  const { wait, stop } = T3;
  const { RevisionSchema } = schemas;

  return Effect.fn(function* (bloqueantes) {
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
      if (!dec) {
        return yield* stop(`Revisión humana incompleta o inválida para bloqueante "${b.id}".`);
      }
      if (dec.optionId) {
        const hit = Array.isArray(b.optionIds) ? b.optionIds.find((o) => o.id === dec.optionId) : null;
        if (!hit || (dec.respuesta && dec.respuesta !== hit.label)) {
          return yield* stop(`Revisión humana incompleta o inválida para bloqueante "${b.id}".`);
        }
      } else if (!b.opciones.includes(dec.respuesta)) {
        return yield* stop(`Revisión humana incompleta o inválida para bloqueante "${b.id}".`);
      }
    }
    return revision;
  });
}
