// Parallel Neon blocker advisor (read-only): runs ONLY when pre-check has blockers
// before presenting `revision-humana` to the reviewer. Never crashes the flow if one advisor fails.
function buildAdvisorPrompt(payload, bloqueante, validacion) {
  const notas = (validacion.notas || []).map((n) => `- ${n}`).join("\n") || "- Ninguna.";
  return (
    "Eres el revisor senior (**Gemini Neon**) evaluando EN SOLO LECTURA una duda bloqueante detectada por el Tech Lead antes de interrumpir la revisión humana.\n\n" +
    "REGLAS:\n" +
    "- SOLO LECTURA. No edites, crees ni borres ningún archivo.\n" +
    "- Responde siempre en español claro, directo y accionable.\n" +
    "- Verifica en el repo real (código, git, tests, `bd show`) antes de recomendar. No te fíes a ciegas del resumen del Tech Lead.\n" +
    "- `opcionRecomendada` DEBE coincidir exactamente con una de las cadenas de `opciones`.\n" +
    "- Si la duda es innecesaria / resoluble con evidencia o convención del repo, marca `veredicto: \"sobrebloqueo\"`.\n" +
    "- `explicacion` (2-4 frases): por qué recomiendas esa opción y qué riesgo concreto evita.\n" +
    "- `contextoClave` (2-4 frases): todo el contexto del repo/ticket que la persona responsable necesita leer para decidir en 20 segundos sin abrir el código.\n" +
    "- `respuestaSugerida`: nota breve (1 frase) lista para enviar al implementador si se acepta.\n" +
    "- `evidencias`: lista corta (0-6) de `ruta:línea` o commits verificados.\n\n" +
    `TAREA ORIGINAL:\n${payload.task}\n\n` +
    `BLOQUEANTE (${bloqueante.id}):\n` +
    `- Pregunta: ${bloqueante.pregunta}\n` +
    `- Consecuencia si falla: ${bloqueante.consecuenciaSiFalla}\n` +
    `- Contexto citado: ${bloqueante.contexto}\n` +
    `- Opciones: ${JSON.stringify(bloqueante.opciones)}\n` +
    `- Recomendación inicial del Tech Lead: ${bloqueante.recomendada}\n\n` +
    `NOTAS DEL TECH LEAD:\n${notas}\n\n` +
    "Devuelve únicamente el objeto JSON estructurado solicitado."
  );
}

export function makeBlockerAdvisorNode({ T3, Effect, schemas, defaultModels }) {
  const { agent, step } = T3;
  const { BlockerAdviceSchema, BlockerAdviceListSchema } = schemas;
  const advisorModel = defaultModels.advisor || {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  };

  return Effect.fn(function* (payload, bloqueantes, validacion) {
    if (!Array.isArray(bloqueantes) || bloqueantes.length === 0) return [];
    const modelToUse = payload.advisorModel ?? advisorModel;

    // Fan out in parallel — 1 independent read-only Neon check per blocker
    const results = yield* Effect.all(
      bloqueantes.map((b, idx) =>
        Effect.gen(function* () {
          const safeId = `${idx + 1}-${String(b.id || "b").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 22)}`;
          const res = yield* agent.try(`advise-blocker-${safeId}`, {
            project: payload.project,
            model: modelToUse,
            title: `Asesor Neon · ${b.id}`,
            timeout: "6 minutes",
            brief: buildAdvisorPrompt(payload, b, validacion),
            returns: BlockerAdviceSchema,
          });
          if (res.outcome !== "done") {
            return {
              blockerId: b.id,
              veredicto: "bloqueante_real",
              opcionRecomendada: b.recomendada,
              confianza: "baja",
              explicacion: `Neon no pudo completar la revisión (${res.reason}). Se conserva la recomendación inicial del Tech Lead.`,
              contextoClave: b.contexto || "",
              respuestaSugerida: "",
              evidencias: [],
              ok: false,
            };
          }
          const validChoice = b.opciones.includes(res.value.opcionRecomendada)
            ? res.value.opcionRecomendada
            : b.recomendada;
          return {
            ...res.value,
            blockerId: b.id,
            opcionRecomendada: validChoice,
            ok: true,
          };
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
