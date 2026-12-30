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
    // The severity the reviewer gave, when the verifier gave another.
    llegoComo: Schema.optional(SeveridadSchema),
    // What kind of failure it is (PROBLEM_TYPES), said by the verifier.
    tipo: Schema.optional(Schema.String),
    // What the person said when deciding on it.
    nota: Schema.optional(Schema.String),
    // A minor several reviewers saw, fixed along with the rest; `juntos`: the other ids that are the same.
    opcional: Schema.optional(Schema.Boolean),
    juntos: Schema.optional(Schema.Array(Schema.String)),
    // After a round back: found on the fix, sent and not fixed, or never sent.
    enVuelta: Schema.optional(Schema.Literals(["nuevo", "sin_arreglar", "sin_enviar"])),
  });
  const SeatSchema = Schema.Struct({ id: Schema.String, model: shared.ModelChoiceSchema, lenses: Schema.Array(Schema.String), trial: Schema.optional(Schema.Boolean), fallbacks: Schema.optional(Schema.Array(shared.ModelChoiceSchema)) });

  const ReviewPlanSchema = Schema.Struct({
    nivel: Schema.Number,
    motivos: Schema.Array(Schema.String),
    seats: Schema.Array(SeatSchema),
    verifier: shared.ModelChoiceSchema,
    timeout: Schema.String,
    // From here to `rutas`, absent in runs planned before the round back existed.
    // Rounds back to the Taller the policy allows (0: only report).
    fixRounds: Schema.optional(Schema.Number),
    // How many reviewers must agree on a minor for it to join the round (0: none does).
    agreedMinors: Schema.optional(Schema.Number),
    // The verifier also looks at the minors.
    checkMinors: Schema.optional(Schema.Boolean),
    // Who judges some of the findings again, for the record only.
    secondOpinion: Schema.optional(Schema.NullOr(Schema.Struct({ models: Schema.Array(shared.ModelChoiceSchema), max: Schema.Number }))),
    // Second pass on the fix alone: the commit it starts from. null: the whole change.
    desde: Schema.optional(Schema.NullOr(Schema.String)),
    // Files the reviewers look at: the whole change's, or the fix's.
    rutas: Schema.optional(Schema.Array(Schema.String)),
    // The level asks for a negative test on these files.
    exigePrueba: Schema.optional(Schema.Boolean),
    // Where the reviewers read the facts and their lenses.
    factsPath: Schema.String,
    lensPaths: Schema.Record(Schema.String, Schema.String),
    // Absent in runs prepared before they were kept.
    lensHashes: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  });
  const SeatResultSchema = Schema.Struct({ id: Schema.String, model: Schema.String, ok: Schema.Boolean, error: Schema.NullOr(Schema.String), sinRevisar: Schema.Array(Schema.String), aPrueba: Schema.optional(Schema.Boolean), sustituye: Schema.optional(Schema.String) });
  // The findings are in each seat's answer: here, how many and which ones were dropped.
  const PanelSchema = Schema.Struct({
    asientos: Schema.Array(Schema.Struct({ id: Schema.String, model: Schema.String, ok: Schema.Boolean, error: Schema.NullOr(Schema.String), sinRevisar: Schema.Array(Schema.String), aPrueba: Schema.optional(Schema.Boolean), sustituye: Schema.optional(Schema.String), hallazgos: Schema.Number })),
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
        // Free text here: a word out of the list must not cost the whole answer.
        tipo: Schema.optional(Schema.String),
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
    // The rest is absent in runs from before the round back existed.
    iteration: Schema.optional(Schema.Number),
    // Findings a person left as they are, with the reason, and the ones a fix round closed.
    aceptados: Schema.optional(Schema.Array(FindingSchema)),
    resueltos: Schema.optional(Schema.Array(FindingSchema)),
    // What goes back to the Taller now.
    arreglar: Schema.optional(
      Schema.Array(
        // `abre`: what the person opened for this fix. `noAbre`: what they wrote that opens nothing.
        Schema.Struct({ id: Schema.String, nota: Schema.String, abre: Schema.optional(Schema.Array(Schema.String)), noAbre: Schema.optional(Schema.Array(Schema.String)) }),
      ),
    ),
    // And the minors that go with it, whole: the rest of them is only counted here.
    menoresArreglar: Schema.optional(Schema.Array(FindingSchema)),
  });
  const MinorGroupsSchema = Schema.Struct({
    grupos: Schema.Array(Schema.Struct({ ids: Schema.Array(Schema.String), cierto: Schema.Boolean, tocaDiseno: Schema.Boolean, igualQue: Schema.NullOr(Schema.String), motivo: Schema.String })),
  });
  const FixCheckSchema = Schema.Struct({
    arreglos: Schema.Array(Schema.Struct({ id: Schema.String, estado: Schema.Literals(["resuelto", "no_resuelto", "no_comprobable"]), motivo: Schema.String })),
  });
  const FindingDecisionsSchema = Schema.Struct({
    decisiones: Schema.Array(Schema.Struct({ id: Schema.String, accion: Schema.Literals(["arreglar", "aceptar", "dejar"]), nota: Schema.optional(Schema.String), abre: Schema.optional(Schema.Array(Schema.String)) })),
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
    // The negative test the worker declared, as Pruebas saw it. Absent in older runs: nothing is asked.
    pruebaNegativa: Schema.optional(Schema.Struct({ status: Schema.String, path: Schema.String, nombre: Schema.String })),
    // Set on the pass after a fix round.
    segunda: Schema.optional(
      Schema.Struct({
        commitAnterior: Schema.String,
        nivel: Schema.Number,
        // The first pass ended `incompleta`: this one reads the whole change again.
        huecos: Schema.optional(Schema.Boolean),
        arreglados: Schema.Array(FindingSchema),
        confirmados: Schema.Array(FindingSchema),
        sinComprobar: Schema.Array(FindingSchema),
        aceptados: Schema.Array(FindingSchema),
        // Brought down to minor in the first pass and not sent: the final report still lists them.
        rebajados: Schema.optional(Schema.Array(FindingSchema)),
      }),
    ),
  });
  return { FixCheckSchema, MinorGroupsSchema, FindingDecisionsSchema, SeatReportSchema, ReviewPlanSchema, PanelSchema, VerdictsSchema, ReviewResultSchema, ReviewPayloadSchema };
}
