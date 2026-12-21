// Effect schemas for Stage 02 · Taller (`implementation`).
export function makeImplementationSchemas(Schema, shared, preflight) {
  const NegativeTestSchema = Schema.Struct({
    path: Schema.String,
    nombre: Schema.String,
    comportamiento: Schema.String,
  });

  const WorkerResultSchema = Schema.Struct({
    estado: Schema.Literals(["implementado", "bloqueado"]),
    resumen: Schema.String,
    pruebasEjecutadas: Schema.Array(Schema.String),
    pruebaNegativa: Schema.NullOr(NegativeTestSchema),
    bloqueos: Schema.Array(Schema.String),
    // On a fix pass: the failed check is not this change's doing (nothing was changed; why is in resumen).
    checkAjeno: Schema.optional(Schema.Boolean),
  });

  const ImplementationPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    iteration: Schema.optional(Schema.Number),
    resumeWorktree: Schema.optional(Schema.Boolean),
    findings: Schema.optional(Schema.Array(Schema.String)),
    attempt: Schema.optional(Schema.Number),
    politica: shared.PoliticaSchema,
    validacion: preflight.HandoffContextSchema,
    revision: Schema.NullOr(preflight.RevisionSchema),
  });

  const ImplementationResultSchema = Schema.Struct({
    checkout: shared.CheckoutSchema,
    workerThread: shared.ThreadRefSchema,
    worker: WorkerResultSchema,
  });

  return {
    NegativeTestSchema,
    WorkerResultSchema,
    ImplementationPayloadSchema,
    ImplementationResultSchema,
  };
}
