// Parallel blocker advisor (read-only): runs ONLY when pre-check has blockers
// before presenting `revision-humana` to the reviewer. Never crashes the flow if one advisor fails.
import { askWithFallbacks } from "../../shared/fallback.ts";
import { advisorFallbacks, resolveModel } from "./apply-policy.ts";

export function buildAdvisorPrompt(payload, bloqueante, validacion) {
  const notas = (validacion.notas || []).map((n) => `- ${n}`).join("\n") || "- Ninguna.";
  return (
    "Eres el revisor senior evaluando EN SOLO LECTURA una duda bloqueante detectada por el Tech Lead antes de interrumpir la revisión humana.\n\n" +
    "REGLAS:\n" +
    "- SOLO LECTURA. No edites, crees ni borres ningún archivo.\n" +
    "- Responde siempre en español claro, directo y accionable.\n" +
    "- Verifica en el repo real (código, git, tests y tracker del repo si existe) antes de recomendar. No te fíes a ciegas del resumen del Tech Lead.\n" +
    "- `opcionRecomendada` DEBE coincidir exactamente con una de las cadenas de `opciones`.\n" +
    "- Si la duda es innecesaria / resoluble con evidencia o convención del repo, marca `veredicto: \"sobrebloqueo\"`.\n" +
    "- `explicacion` (2-4 frases): por qué recomiendas esa opción y qué riesgo concreto evita.\n" +
    "- `contextoClave` (2-4 frases): todo el contexto del repo/ticket que la persona responsable necesita leer para decidir en 20 segundos sin abrir el código, en lenguaje de producto; deja nombres de campos y funciones para `evidencias`.\n" +
    "- `respuestaSugerida`: nota breve (1 frase) lista para enviar al implementador si se acepta.\n" +
    "- `evidencias`: lista corta (0-6) de `ruta:línea` o commits verificados.\n\n" +
    `TAREA ORIGINAL:\n${payload.task}\n\n` +
    `BLOQUEANTE (${bloqueante.id}):\n` +
    `- Pregunta: ${bloqueante.pregunta}\n` +
    (bloqueante.hoy ? `- Hoy: ${bloqueante.hoy}\n` : "") +
    `- Consecuencia si falla: ${bloqueante.consecuenciaSiFalla}\n` +
    `- Contexto citado: ${bloqueante.contexto}\n` +
    `- Opciones: ${JSON.stringify(bloqueante.opciones)}\n` +
    (Array.isArray(bloqueante.efectos) && bloqueante.efectos.length === bloqueante.opciones.length
      ? `- Qué cambia con cada opción: ${JSON.stringify(bloqueante.efectos)}\n`
      : "") +
    "\n" +
    `NOTAS DEL TECH LEAD:\n${notas}\n\n` +
    "Devuelve únicamente el objeto JSON estructurado solicitado."
  );
}

// The advisor's answer as the reviewer will see it. When it failed, or named an option that is not one
// of the blocker's, the Tech Lead's pick stands in and the record says so: that is no second opinion.
export function normalizeAdvice(b, res) {
  if (res.outcome !== "done") {
    return {
      blockerId: b.id,
      veredicto: "bloqueante_real",
      opcionRecomendada: b.recomendada,
      confianza: "baja",
      explicacion: `El asesor no pudo completar la revisión (${res.reason}). Se conserva la recomendación inicial del Tech Lead.`,
      contextoClave: b.contexto || "",
      respuestaSugerida: "",
      evidencias: [],
      ok: false,
    };
  }
  const valid = b.opciones.includes(res.value.opcionRecomendada);
  return {
    ...res.value,
    blockerId: b.id,
    opcionRecomendada: valid ? res.value.opcionRecomendada : b.recomendada,
    ok: true,
    // Who answered, when it was not the advisor of the policy.
    ...(res.sustituye ? { asesor: res.model.model, sustituye: res.sustituye } : {}),
    ...(valid ? {} : { sustituida: true, opcionPropuesta: String(res.value.opcionRecomendada || "") }),
  };
}

export function makeBlockerAdvisorNode({ T3, Effect, schemas, defaultModels }) {
  const { agent, step } = T3;
  const { BlockerAdviceSchema, BlockerAdviceListSchema } = schemas;

  return Effect.fn(function* (payload, bloqueantes, validacion, policy = {}) {
    if (!Array.isArray(bloqueantes) || bloqueantes.length === 0) return [];
    const modelToUse = resolveModel("advisor", 2, payload, policy, defaultModels);

    // Fan out in parallel — 1 independent read-only check per blocker
    const results = yield* Effect.all(
      bloqueantes.map((b, idx) =>
        Effect.gen(function* () {
          const safeId = `${idx + 1}-${String(b.id || "b").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 22)}`;
          const res = yield* askWithFallbacks(agent, `advise-blocker-${safeId}`, {
            project: payload.project,
            model: modelToUse,
            title: `Asesor · ${b.id}`,
            timeout: "6 minutes",
            brief: buildAdvisorPrompt(payload, b, validacion),
            returns: BlockerAdviceSchema,
          }, advisorFallbacks(policy, modelToUse));
          return normalizeAdvice(b, res);
        }),
      ),
      { concurrency: 3 },
    );

    // Record a single consolidated deterministic step so Factory UI / topology read all advice easily
    return yield* step(
      "advise-blockers",
      { returns: BlockerAdviceListSchema },
      Effect.succeed(results),
    );
  });
}
