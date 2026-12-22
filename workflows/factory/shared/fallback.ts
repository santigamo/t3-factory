// A model that does not answer (out of quota, down, too slow) and the ones the policy names to take its place.
// T3 journals agents by name, so each one has its own: `reserva-<name>`, `reserva2-<name>`…

export const MAX_FALLBACKS = 3;

// A list of models to try after the first. Empty when it says nothing; throws with `bad` when it is wrong.
export function checkFallbacks(list, model, where, { isValidModelChoice, bad }) {
  if (list === undefined) return;
  if (!Array.isArray(list) || !list.length || list.length > MAX_FALLBACKS || !list.every(isValidModelChoice)) throw bad(`${where} necesita entre 1 y ${MAX_FALLBACKS} modelos (instanceId y model)`);
  const names = [model, ...list].filter(Boolean).map((m) => m.model);
  if (new Set(names).size !== names.length) throw bad(`${where} repite un modelo: uno que no responde no se arregla pidiéndoselo otra vez`);
}

// Asks one after another until somebody answers: { outcome, value | reason, model, sustituye }. `model` is who
// answered (the first one when nobody did) and `sustituye`, the one it stood in for.
// A plain generator: `yield*` it inside the body of a workflow.
export function* askWithFallbacks(agent, name, spec, fallbacks = []) {
  const models = [spec.model, ...fallbacks];
  const reasons = [];
  for (const [i, model] of models.entries()) {
    const res = yield* agent.try(i === 0 ? name : `reserva${i > 1 ? i : ""}-${name}`, { ...spec, model });
    if (res.outcome === "done") return { ...res, model, sustituye: i ? spec.model.model : null };
    reasons.push(fallbacks.length ? `${model.model}: ${res.reason || "sin respuesta"}` : res.reason);
  }
  return { outcome: "failed", reason: fallbacks.length ? reasons.join("; ") : reasons[0], model: spec.model, sustituye: null };
}
