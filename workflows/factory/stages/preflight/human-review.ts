import { askGroup, blockerQuestion, OWN, STOP, VERDICT_CHOICES, verdictQuestion } from "../../shared/questions.ts";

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

export const CALIDADES = ["necesario", "resoluble_agente", "incorrecto"];

// What a person answered to a blocker, as the decision the rest of the run reads.
export function decisionOf(b, a) {
  const own = a.choice === OWN;
  const optionId = hasFixedOptions(b) ? b.optionIds.find((o) => o.label === a.choice)?.id : undefined;
  return {
    id: b.id,
    pregunta: b.pregunta,
    // Plain words are the answer itself; with both, the note is a note.
    respuesta: own ? a.respuesta || a.nota : a.choice,
    ...(optionId ? { optionId } : {}),
    ...(own ? { personalizada: true } : {}),
    nota: own && !a.respuesta ? "" : a.nota,
    ...(CALIDADES.includes(a.calidad) ? { calidad: a.calidad } : {}),
  };
}

// Human review gate: pauses only on real blockers, yaResuelto, or PR conflicts/unknowns.
export function makeHumanReviewNode({ T3, Effect, Option, schemas }) {
  const { step, stop } = T3;
  const PARADO = "parado por revisión humana";

  return Effect.fn(function* (bloqueantes, { rootRunId, veredicto, notas, allowedPaths, asesorias = [] }) {
    // Whether to go on is a question of its own only when the blockers do not already ask it.
    const conVeredicto = veredicto === "yaResuelto" || bloqueantes.length === 0;
    const preguntas = [
      ...(conVeredicto ? [verdictQuestion({ veredicto, notas, allowedPaths })] : []),
      ...bloqueantes.map((b) => blockerQuestion(b, asesorias.find((x) => x.blockerId === b.id))),
    ];
    const respuestas = yield* askGroup({ T3, Effect, Option }, {
      grupo: "revision-humana",
      rootRunId,
      kind: "plan",
      preguntas,
      // A blocker can have an option that reads like closing the task: there it is just its answer.
      parar: (choice, p) => (choice === STOP ? PARADO : choice === VERDICT_CHOICES.cerrar && p.data.veredicto ? "ticket cerrado como ya resuelto" : null),
    });
    if (respuestas.some((r) => !r)) return yield* stop(PARADO);
    const quien = [...new Set(respuestas.map((r) => r.quien).filter(Boolean))].join(", ");
    const deDudas = respuestas.slice(conVeredicto ? 1 : 0);
    const revision = yield* step(
      "revision-humana",
      { returns: schemas.RevisionSchema },
      Effect.sync(() => ({ accion: "implementar", ...(quien ? { enviadaPor: quien } : {}), decisiones: bloqueantes.map((b, i) => decisionOf(b, deDudas[i])) })),
    );
    for (const b of bloqueantes) {
      if (!isValidDecision(b, revision.decisiones.find((d) => d.id === b.id))) return yield* stop(`Revisión humana incompleta o inválida para bloqueante "${b.id}".`);
    }
    return revision;
  });
}
