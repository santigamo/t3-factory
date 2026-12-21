// Effect schemas for Stage 04 · Inspección (`review`).
export function makeReviewSchemas(Schema, shared, implementation, validation) {
  const SeveridadSchema = Schema.Literals(["blocker", "major", "minor"]);
  const finding = {
    severidad: SeveridadSchema,
    titulo: Schema.String,
    archivo: Schema.String,
    linea: Schema.Number,
    // Literal code at that place: a finding that cites what is not there is dropped.
    cita: Schema.String,
    escenario: Schema.String,
    origen: Schema.Literals(["introducido", "empeorado", "heredado"]),
    arreglo: Schema.String,
  };
  const SeatReportSchema = Schema.Struct({
    hallazgos: Schema.Array(Schema.Struct(finding)),
    sinRevisar: Schema.Array(Schema.String),
  });
  const known = { ...finding, id: Schema.String, asiento: Schema.String };
  const FindingSchema = Schema.Struct({
    ...known,
    tocaDiseno: Schema.optional(Schema.Boolean),
    comprobacion: Schema.optional(Schema.String),
    tambien: Schema.optional(Schema.Array(Schema.String)),
    // Reported as serious, confirmed as a minor.
    rebajado: Schema.optional(Schema.Boolean),
  });
  const SeatSchema = Schema.Struct({ id: Schema.String, model: shared.ModelChoiceSchema, lenses: Schema.Array(Schema.String) });

  const ReviewPlanSchema = Schema.Struct({
    nivel: Schema.Number,
    motivos: Schema.Array(Schema.String),
    seats: Schema.Array(SeatSchema),
    verifier: shared.ModelChoiceSchema,
    timeout: Schema.String,
    // Where the reviewers read the facts and their lenses.
    factsPath: Schema.String,
    lensPaths: Schema.Record(Schema.String, Schema.String),
  });
  const SeatResultSchema = Schema.Struct({ id: Schema.String, model: Schema.String, ok: Schema.Boolean, error: Schema.NullOr(Schema.String), sinRevisar: Schema.Array(Schema.String) });
  // The findings are in each seat's answer: here, how many and which ones were dropped.
  const PanelSchema = Schema.Struct({
    asientos: Schema.Array(Schema.Struct({ id: Schema.String, model: Schema.String, ok: Schema.Boolean, error: Schema.NullOr(Schema.String), sinRevisar: Schema.Array(Schema.String), hallazgos: Schema.Number })),
    hallazgos: Schema.Number,
    descartados: Schema.Array(Schema.Struct({ id: Schema.String, motivo: Schema.String })),
  });
  const VerdictsSchema = Schema.Struct({
    veredictos: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        veredicto: Schema.Literals(["confirmado", "falso", "no_comprobable"]),
        severidad: SeveridadSchema,
        tocaDiseno: Schema.Boolean,
        duplicadoDe: Schema.NullOr(Schema.String),
        motivo: Schema.String,
      }),
    ),
  });
  const ReviewResultSchema = Schema.Struct({
    veredicto: Schema.Literals(["limpia", "con_hallazgos", "incompleta"]),
    nivel: Schema.Number,
    motivos: Schema.Array(Schema.String),
    commitSha: Schema.String,
    asientos: Schema.Array(SeatResultSchema),
    confirmados: Schema.Array(FindingSchema),
    sinComprobar: Schema.Array(FindingSchema),
    // Serious ones the verifier brought down to minor. The rest is counted here and whole in review.json.
    rebajados: Schema.Array(FindingSchema),
    menores: Schema.Number,
    descartados: Schema.Number,
    arbolIntacto: Schema.Boolean,
  });
  const ReviewPayloadSchema = Schema.Struct({
    project: Schema.String,
    task: Schema.String,
    rootRunId: Schema.optional(Schema.String),
    iteration: Schema.optional(Schema.Number),
    politica: shared.PoliticaSchema,
    checkout: shared.CheckoutSchema,
    publish: validation.PublishResultSchema,
    changedPaths: Schema.Array(Schema.String),
    decisiones: Schema.Array(Schema.Struct({ pregunta: Schema.String, respuesta: Schema.String, nota: Schema.String })),
  });
  return { SeatReportSchema, ReviewPlanSchema, PanelSchema, VerdictsSchema, ReviewResultSchema, ReviewPayloadSchema };
}
