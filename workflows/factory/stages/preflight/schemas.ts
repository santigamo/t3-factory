// Effect schemas for Stage 01 · Encargo (`preflight` / `pre-check`).
export function makePreflightSchemas(Schema, shared) {
  const VeredictoSchema = Schema.Literals(["implementar", "revisar", "yaResuelto"]);
  const AccionRevisionSchema = Schema.Literals(["implementar", "cerrar", "parar"]);

  const BloqueanteSchema = Schema.Struct({
    id: Schema.String,
    pregunta: Schema.String,
    consecuenciaSiFalla: Schema.String,
    opciones: Schema.Array(Schema.String),
    recomendada: Schema.String,
    contexto: Schema.String,
    optionIds: Schema.optional(Schema.Array(shared.DecisionOptionSchema)),
  });

  const ConfirmableSchema = Schema.Struct({
    id: Schema.String,
    tema: Schema.String,
    defaultElegido: Schema.String,
    motivo: Schema.String,
  });

  const ValidacionSchema = Schema.Struct({
    veredicto: VeredictoSchema,
    riskSuggested: Schema.Literals([1, 2]),
    allowedPaths: Schema.Array(Schema.String),
    stayClearPaths: Schema.Array(Schema.String),
    bloqueantes: Schema.Array(BloqueanteSchema),
    confirmables: Schema.Array(ConfirmableSchema),
    notas: Schema.Array(Schema.String),
    fuentesConsultadas: Schema.Array(Schema.String),
  });

  const HandoffContextSchema = Schema.Struct({
    veredicto: VeredictoSchema,
    bloqueantes: Schema.Array(BloqueanteSchema),
    confirmables: Schema.Array(ConfirmableSchema),
    notas: Schema.Array(Schema.String),
    fuentesConsultadas: Schema.Array(Schema.String),
  });

  const VerifyResultSchema = Schema.Struct({
    ok: Schema.Boolean,
    errores: Schema.Array(Schema.String),
    avisos: Schema.Array(Schema.String),
    stats: Schema.Struct({
      pathsChecked: Schema.Number,
      exportsChecked: Schema.Number,
      commitsChecked: Schema.Number,
      scriptsChecked: Schema.Number,
      bytes: Schema.Number,
    }),
  });

  const PrConflictsSchema = Schema.Struct({
    status: Schema.Literals(["clear", "conflict", "unknown"]),
    error: Schema.NullOr(Schema.String),
    openPrCount: Schema.NullOr(Schema.Number),
    conflicts: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        branch: Schema.String,
        overlappingPaths: Schema.Array(Schema.String),
        otherPaths: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  });

  const BlockerAdviceSchema = Schema.Struct({
    blockerId: Schema.String,
    veredicto: Schema.Literals(["bloqueante_real", "sobrebloqueo"]),
    opcionRecomendada: Schema.String,
    confianza: Schema.Literals(["alta", "media", "baja"]),
    explicacion: Schema.String,
    contextoClave: Schema.String,
    respuestaSugerida: Schema.String,
    evidencias: Schema.Array(Schema.String),
  });

  const BlockerAdviceRecordSchema = Schema.Struct({
    blockerId: Schema.String,
    veredicto: Schema.Literals(["bloqueante_real", "sobrebloqueo"]),
    opcionRecomendada: Schema.String,
    confianza: Schema.Literals(["alta", "media", "baja"]),
    explicacion: Schema.String,
    contextoClave: Schema.String,
    respuestaSugerida: Schema.String,
    evidencias: Schema.Array(Schema.String),
    ok: Schema.Boolean,
  });

  const BlockerAdviceListSchema = Schema.Array(BlockerAdviceRecordSchema);
  const BlockerCalidadSchema = Schema.Literals(["necesario", "resoluble_agente", "incorrecto"]);

  const RevisionSchema = Schema.Struct({
    accion: AccionRevisionSchema,
    decisiones: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        pregunta: Schema.String,
        respuesta: Schema.String,
        optionId: Schema.optional(Schema.String),
        nota: Schema.String,
        calidad: Schema.optional(BlockerCalidadSchema),
      }),
    ),
  });

  const PreflightResultSchema = Schema.Struct({
    model: Schema.String,
    veredicto: VeredictoSchema,
    accionFinal: Schema.String,
    listaParaEjecutar: Schema.Boolean,
    verificacion: VerifyResultSchema,
    politica: shared.PoliticaSchema,
    conflictosPr: PrConflictsSchema,
    asesorias: BlockerAdviceListSchema,
    validacion: HandoffContextSchema,
    revision: Schema.NullOr(RevisionSchema),
  });

  return {
    VeredictoSchema,
    AccionRevisionSchema,
    BloqueanteSchema,
    ConfirmableSchema,
    ValidacionSchema,
    HandoffContextSchema,
    VerifyResultSchema,
    PrConflictsSchema,
    BlockerAdviceSchema,
    BlockerAdviceRecordSchema,
    BlockerAdviceListSchema,
    BlockerCalidadSchema,
    RevisionSchema,
    PreflightResultSchema,
  };
}
