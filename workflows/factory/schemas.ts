// Fábrica de schemas compartidos: recibe `Schema` global inyectado por T3 Code
// para evitar importar una segunda copia de `effect`.
export function makeSchemas(Schema) {
  const ModelChoiceSchema = Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
    ),
  });

  const FactoryPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    techLeadModel: Schema.optional(ModelChoiceSchema),
    advisorModel: Schema.optional(ModelChoiceSchema),
    label: Schema.optional(Schema.String),
    kind: Schema.optional(Schema.Literals(["new", "review-fixes"])),
    prNumber: Schema.optional(Schema.Number),
    baseSha: Schema.optional(Schema.String),
  });

  const VeredictoSchema = Schema.Literals(["implementar", "revisar", "yaResuelto"]);
  const AccionRevisionSchema = Schema.Literals(["implementar", "cerrar", "parar"]);

  const BloqueanteSchema = Schema.Struct({
    id: Schema.String,
    pregunta: Schema.String,
    consecuenciaSiFalla: Schema.String,
    opciones: Schema.Array(Schema.String),
    recomendada: Schema.String,
    contexto: Schema.String,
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

  const StructuredCheckSchema = Schema.Struct({
    label: Schema.String,
    bin: Schema.String,
    args: Schema.Array(Schema.String),
    cwd: Schema.optional(Schema.String),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    copyIfMissing: Schema.optional(Schema.Array(Schema.Array(Schema.String))),
    timeoutMs: Schema.optional(Schema.Number),
  });

  const PoliticaSchema = Schema.Struct({
    policySource: Schema.String,
    kind: Schema.Literals(["new", "review-fixes"]),
    taskId: Schema.optional(Schema.String),
    branch: Schema.String,
    prNumber: Schema.NullOr(Schema.Number),
    baseBranch: Schema.String,
    baseShaOverride: Schema.optional(Schema.NullOr(Schema.String)),
    riskSuggested: Schema.Number,
    riskFloor: Schema.Number,
    riskLevel: Schema.Number,
    riskReasons: Schema.Array(Schema.String),
    requiresNegativeTest: Schema.Boolean,
    requiresFullCheck: Schema.Boolean,
    fullCheck: Schema.optional(Schema.NullOr(Schema.String)),
    requiredChecks: Schema.Array(Schema.String),
    structuredChecks: Schema.optional(Schema.Array(StructuredCheckSchema)),
    allowedPaths: Schema.Array(Schema.String),
    stayClearPaths: Schema.Array(Schema.String),
    worker: ModelChoiceSchema,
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
        nota: Schema.String,
        calidad: Schema.optional(BlockerCalidadSchema),
      }),
    ),
  });

  // Stage 02 · Taller (implementation)
  const CheckoutSchema = Schema.Struct({
    path: Schema.String,
    branch: Schema.String,
    baseBranch: Schema.String,
    baseSha: Schema.String,
    reused: Schema.Boolean,
    depsInstalled: Schema.Boolean,
  });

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
  });

  const ThreadRefSchema = Schema.Struct({
    threadId: Schema.String,
    environment: Schema.optional(Schema.String),
  });

  const ImplementationPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    politica: PoliticaSchema,
    validacion: HandoffContextSchema,
    revision: Schema.NullOr(RevisionSchema),
  });

  const ImplementationResultSchema = Schema.Struct({
    checkout: CheckoutSchema,
    workerThread: ThreadRefSchema,
    worker: WorkerResultSchema,
  });

  // Stage 03 · Pruebas (validation — local pass in Incremento A)
  const DiffResultSchema = Schema.Struct({
    ok: Schema.Boolean,
    changedPaths: Schema.Array(Schema.String),
    untrackedPaths: Schema.Array(Schema.String),
    violations: Schema.Array(Schema.String),
    warnings: Schema.Array(Schema.String),
    negativeTestStatus: Schema.Literals(["not-required", "present", "missing"]),
    fingerprint: Schema.String,
  });

  const CheckItemSchema = Schema.Struct({
    command: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    durationMs: Schema.Number,
    timedOut: Schema.Boolean,
    ok: Schema.Boolean,
    stdoutTail: Schema.String,
    stderrTail: Schema.String,
  });

  const ChecksResultSchema = Schema.Struct({
    ok: Schema.Boolean,
    results: Schema.Array(CheckItemSchema),
  });

  const ValidationPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    politica: PoliticaSchema,
    implementation: ImplementationResultSchema,
  });

  const ValidationResultSchema = Schema.Struct({
    status: Schema.Literals(["local_validation_passed"]),
    diff: DiffResultSchema,
    checks: ChecksResultSchema,
    fingerprintAfter: Schema.String,
  });

  return {
    ModelChoiceSchema,
    FactoryPayloadSchema,
    VeredictoSchema,
    AccionRevisionSchema,
    BloqueanteSchema,
    BlockerAdviceSchema,
    BlockerAdviceRecordSchema,
    BlockerAdviceListSchema,
    ConfirmableSchema,
    ValidacionSchema,
    HandoffContextSchema,
    VerifyResultSchema,
    PoliticaSchema,
    PrConflictsSchema,
    RevisionSchema,
    CheckoutSchema,
    WorkerResultSchema,
    ThreadRefSchema,
    ImplementationPayloadSchema,
    ImplementationResultSchema,
    DiffResultSchema,
    CheckItemSchema,
    ChecksResultSchema,
    ValidationPayloadSchema,
    ValidationResultSchema,
  };
}
