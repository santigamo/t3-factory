// Effect schemas for Stage 02 · Taller (`implementation`).
export function makeImplementationSchemas(Schema, shared, preflight) {
  const NegativeTestSchema = Schema.Struct({
    path: Schema.String,
    nombre: Schema.String,
    comportamiento: Schema.String,
  });

  const WorkerResultSchema = Schema.Struct({
    // "ampliar": it needs files outside the plan (policy `scopeExpansion`) and says which in `ampliaciones`.
    estado: Schema.Literals(["implementado", "bloqueado", "ampliar"]),
    resumen: Schema.String,
    pruebasEjecutadas: Schema.Array(Schema.String),
    pruebaNegativa: Schema.NullOr(NegativeTestSchema),
    bloqueos: Schema.Array(Schema.String),
    // On a fix pass: the failed check is not this change's doing (nothing was changed; why is in resumen).
    checkAjeno: Schema.optional(Schema.Boolean),
    ampliaciones: Schema.optional(Schema.Array(Schema.Struct({ path: Schema.String, motivo: Schema.String, diff: Schema.String }))),
  });

  const ViaSchema = Schema.Literals(["juez", "asesor", "humano"]);
  const ExpansionJudgementSchema = Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        motivo: Schema.String,
        diff: Schema.String,
        via: ViaSchema,
        razon: Schema.String,
        // An automatic approval already edited that outgrew its limits (not a new request).
        medida: Schema.Boolean,
      }),
    ),
    invalidas: Schema.Array(Schema.String),
    asesor: shared.ModelChoiceSchema,
  });
  const ExpansionAdviceSchema = Schema.Struct({
    decisiones: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        veredicto: Schema.Literals(["consecuencia_directa", "cambio_de_diseno", "dudoso"]),
        explicacion: Schema.String,
      }),
    ),
  });
  const ExpansionReviewSchema = Schema.Struct({ accion: Schema.Literals(["ampliar", "parar"]), nota: Schema.optional(Schema.String) });

  const ImplementationPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    iteration: Schema.optional(Schema.Number),
    resumeWorktree: Schema.optional(Schema.Boolean),
    findings: Schema.optional(Schema.Array(Schema.String)),
    attempt: Schema.optional(Schema.Number),
    advisorModel: Schema.optional(shared.ModelChoiceSchema),
    politica: shared.PoliticaSchema,
    validacion: preflight.HandoffContextSchema,
    revision: Schema.NullOr(preflight.RevisionSchema),
  });

  const ImplementationResultSchema = Schema.Struct({
    checkout: shared.CheckoutSchema,
    workerThread: shared.ThreadRefSchema,
    worker: WorkerResultSchema,
    // The plan as this stage left it, when its scope was widened.
    politica: Schema.optional(shared.PoliticaSchema),
  });

  return {
    ExpansionJudgementSchema,
    ExpansionAdviceSchema,
    ExpansionReviewSchema,
    NegativeTestSchema,
    WorkerResultSchema,
    ImplementationPayloadSchema,
    ImplementationResultSchema,
  };
}
