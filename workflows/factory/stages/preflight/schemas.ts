// Effect schemas for Stage 01 · Encargo (`preflight` / `pre-check`).
import { MOTIVO_IDS } from "../../shared/out-of-scope.ts";

export function makePreflightSchemas(Schema, shared) {
  const VeredictoSchema = Schema.Literals(["implementar", "revisar", "yaResuelto", "fueraDeAlcance"]);
  // Why the factory should not attempt the task as it is (closed list, see shared/out-of-scope.ts).
  const FueraDeAlcanceSchema = Schema.Struct({
    motivo: Schema.Literals(MOTIVO_IDS),
    explicacion: Schema.String,
    siguientePaso: Schema.String,
    // Only for "epica": the tasks it splits into, each one a run of its own.
    partes: Schema.optional(Schema.Array(Schema.String)),
  });
  const AccionRevisionSchema = Schema.Literals(["implementar", "cerrar", "parar"]);

  const BloqueanteSchema = Schema.Struct({
    id: Schema.String,
    pregunta: Schema.String,
    consecuenciaSiFalla: Schema.String,
    opciones: Schema.Array(Schema.String),
    recomendada: Schema.String,
    contexto: Schema.String,
    // Plain-language framing for the reviewer (optional so older journaled runs still decode):
    // `hoy` is the situation as the customer/operator lives it; `efectos[i]` is what option i changes.
    hoy: Schema.optional(Schema.String),
    efectos: Schema.optional(Schema.Array(Schema.String)),
    optionIds: Schema.optional(Schema.Array(shared.DecisionOptionSchema)),
  });

  const ConfirmableSchema = Schema.Struct({
    id: Schema.String,
    tema: Schema.String,
    defaultElegido: Schema.String,
    motivo: Schema.String,
  });

  // Ficha del encargo: what the task is and why, in 5 short fields. `origen` and `porQue`
  // are null unless the task, its epic or a cited source states them (never inferred).
  const FichaSchema = Schema.Struct({
    tipo: Schema.Literals(["fix", "feature", "ui", "ops", "docs", "refactor"]),
    impacto: Schema.Literals(["cliente", "operador", "interno"]),
    objetivo: Schema.String,
    porQue: Schema.NullOr(Schema.String),
    origen: Schema.NullOr(Schema.String),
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
    // Optional so runs journaled before the ficha existed still decode on replay.
    ficha: Schema.optional(FichaSchema),
    // Title and summary of the PR the factory opens (published: the repo may be public).
    pr: Schema.optional(shared.PrTextSchema),
    fueraDeAlcance: Schema.optional(FueraDeAlcanceSchema),
    // How deep 04 should look (only asked when the policy has `review`; the factory may raise it).
    nivelRevision: Schema.optional(Schema.Literals([0, 1, 2])),
  });

  const HandoffContextSchema = Schema.Struct({
    veredicto: VeredictoSchema,
    bloqueantes: Schema.Array(BloqueanteSchema),
    confirmables: Schema.Array(ConfirmableSchema),
    notas: Schema.Array(Schema.String),
    fuentesConsultadas: Schema.Array(Schema.String),
    pr: Schema.optional(shared.PrTextSchema),
    fueraDeAlcance: Schema.optional(FueraDeAlcanceSchema),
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
        draft: Schema.optional(Schema.Boolean),
        updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
        // A draft without activity for the policy's `parkedPrDays`.
        parked: Schema.optional(Schema.Boolean),
        // A live PR whose clash the policy lets the advisor settle.
        asesor: Schema.optional(Schema.Boolean),
        fork: Schema.optional(Schema.Boolean),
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
    // The advisor's pick matched no option and was replaced by the Tech Lead's (not a second opinion).
    sustituida: Schema.optional(Schema.Boolean),
    opcionPropuesta: Schema.optional(Schema.String),
    // Another model answered because the advisor did not.
    asesor: Schema.optional(Schema.String),
    sustituye: Schema.optional(Schema.String),
  });

  const BlockerAdviceListSchema = Schema.Array(BlockerAdviceRecordSchema);
  const BlockerCalidadSchema = Schema.Literals(["necesario", "resoluble_agente", "incorrecto"]);

  const RevisionSchema = Schema.Struct({
    accion: AccionRevisionSchema,
    // Who sent it, for the record: the person themselves or whoever relays their answer.
    enviadaPor: Schema.optional(Schema.String),
    // Nobody was asked: every decision came with the launch.
    alLanzar: Schema.optional(Schema.Boolean),
    decisiones: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        pregunta: Schema.String,
        respuesta: Schema.String,
        optionId: Schema.optional(Schema.String),
        // The reviewer wrote their own answer instead of picking one of `opciones`.
        personalizada: Schema.optional(Schema.Boolean),
        nota: Schema.String,
        calidad: Schema.optional(BlockerCalidadSchema),
        alLanzar: Schema.optional(Schema.Boolean),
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
    // The first plan failed the lint and the Tech Lead fixed it (absent in older runs).
    planCorregido: Schema.optional(Schema.Boolean),
    // What the advisor settled without asking a person (a parked PR on the same files).
    decisionesAsesor: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, respuesta: Schema.String, prs: Schema.Array(Schema.Number), explicacion: Schema.String }))),
    // Set when the Tech Lead returned the task as out of scope (accionFinal "fuera_de_alcance").
    fueraDeAlcance: Schema.optional(FueraDeAlcanceSchema),
  });

  return {
    VeredictoSchema,
    FueraDeAlcanceSchema,
    AccionRevisionSchema,
    BloqueanteSchema,
    ConfirmableSchema,
    FichaSchema,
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
