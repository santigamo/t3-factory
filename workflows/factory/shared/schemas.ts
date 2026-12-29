// Common Effect schemas shared across all Factory stages.
export function makeSharedSchemas(Schema) {
  const ModelChoiceSchema = Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.optional(
      Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
    ),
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

  // Deterministic task metadata read from the tracker (bd) at launch time. Optional: tasks
  // that don't come from a bead simply have no beadMeta.
  const BeadMetaSchema = Schema.Struct({
    id: Schema.String,
    issueType: Schema.String,
    priority: Schema.NullOr(Schema.Number),
    labels: Schema.Array(Schema.String),
    parent: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })),
    hasAcceptanceCriteria: Schema.Boolean,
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
    iteration: Schema.optional(Schema.Number),
    beadMeta: Schema.optional(BeadMetaSchema),
    // Who launched the run (shown next to the brief in the UI): "UI de la factory", an agent's name…
    launchedBy: Schema.optional(Schema.String),
    // Paths or globs whoever launches the run closes: only a person can open one during the run.
    stayClearPaths: Schema.optional(Schema.Array(Schema.String)),
    // What a person already decided about open PRs that touch the same files: asked only if another one does.
    decisionesPrevias: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.Literals(["pr-conflict"]),
          prs: Schema.Array(Schema.Number),
          opcion: Schema.Literals(["enqueue", "stack", "parallel"]),
          nota: Schema.optional(Schema.String),
        }),
      ),
    ),
  });

  const DecisionOptionSchema = Schema.Struct({
    id: Schema.String,
    label: Schema.String,
  });

  const PoliticaSchema = Schema.Struct({
    policySource: Schema.String,
    kind: Schema.Literals(["new", "review-fixes"]),
    taskId: Schema.optional(Schema.String),
    branch: Schema.String,
    prNumber: Schema.NullOr(Schema.Number),
    baseBranch: Schema.String,
    baseShaOverride: Schema.optional(Schema.NullOr(Schema.String)),
    forge: Schema.optional(Schema.Literals(["github", "none"])),
    allowNoChecks: Schema.optional(Schema.Boolean),
    contextHints: Schema.optional(Schema.Array(Schema.String)),
    riskSuggested: Schema.Number,
    riskFloor: Schema.Number,
    riskLevel: Schema.Number,
    riskReasons: Schema.Array(Schema.String),
    requiresNegativeTest: Schema.Boolean,
    // It would ask for one, but the plan only has dependency files: the diff must prove that is all it changes.
    soloDependencias: Schema.optional(Schema.Boolean),
    requiresFullCheck: Schema.Boolean,
    fullCheck: Schema.optional(Schema.NullOr(Schema.String)),
    requiredChecks: Schema.Array(Schema.String),
    structuredChecks: Schema.optional(Schema.Array(StructuredCheckSchema)),
    allowedPaths: Schema.Array(Schema.String),
    stayClearPaths: Schema.Array(Schema.String),
    // The part of stayClearPaths closed by whoever launched the run or by a PR decision, not by the Tech Lead.
    hardStayClearPaths: Schema.optional(Schema.Array(Schema.String)),
    // 04 Inspección runs for this repo (policy `review`), and the level the Tech Lead proposed for it.
    inspeccion: Schema.optional(Schema.Boolean),
    nivelRevision: Schema.optional(Schema.Number),
    // An agent trims the change before the checks (absent: nobody does).
    cleanup: Schema.optional(Schema.Struct({ model: ModelChoiceSchema, minLines: Schema.Number, timeout: Schema.String })),
    // How to run some test files, to see what they protect of the change (absent: nobody looks).
    protection: Schema.optional(
      Schema.Struct({
        runners: Schema.Array(Schema.Struct({ match: Schema.Array(Schema.String), cwd: Schema.optional(Schema.String), argv: Schema.Array(Schema.String) })),
        minutes: Schema.Number,
        parallel: Schema.Number,
      }),
    ),
    // How the worker may widen allowedPaths during the run (absent: it may not), and what was widened.
    scopeExpansion: Schema.optional(
      Schema.Struct({ autoMatch: Schema.Array(Schema.String), maxLinesPerFile: Schema.Number, maxFiles: Schema.Number, advisor: Schema.Boolean }),
    ),
    // What a person opened when answering about a finding: whatever the fix edits there is approved.
    zonasAbiertas: Schema.optional(Schema.Array(Schema.Struct({ patron: Schema.String, por: Schema.String }))),
    scopeExpansions: Schema.optional(
      Schema.Array(
        Schema.Struct({
          path: Schema.String,
          motivo: Schema.String,
          por: Schema.Literals(["juez", "asesor", "humano"]),
          razon: Schema.String,
          // What was approved: its size and, if it was already edited, the hash of its diff.
          lineas: Schema.optional(Schema.Number),
          huella: Schema.optional(Schema.String),
          nota: Schema.optional(Schema.String),
        }),
      ),
    ),
    worker: ModelChoiceSchema,
    // Can this plan pass Pruebas at all? Absent in runs older than the check.
    viabilidad: Schema.optional(Schema.Struct({ ok: Schema.Boolean, errores: Schema.Array(Schema.String) })),
    // How long wait-ci waits for CI, and checks it requires besides the base branch's required ones.
    ciTimeout: Schema.optional(Schema.String),
    // The PR's CI runs everything in `fullCheck`, drafts included (absent: not declared).
    ciRunsFullCheck: Schema.optional(Schema.Boolean),
    ciRequiredChecks: Schema.optional(Schema.Array(Schema.String)),
    // Command that wraps the heavy checks (a machine-wide lock); its exit codes that mean infrastructure.
    checkWrapper: Schema.optional(
      Schema.Struct({
        argv: Schema.Array(Schema.String),
        commands: Schema.optional(Schema.Array(Schema.String)),
        infraExitCodes: Schema.optional(Schema.Array(Schema.Number)),
        timeoutMs: Schema.optional(Schema.Number),
      }),
    ),
    // Rules that ask for a human approval before merge, matched later on the real diff.
    approvalRules: Schema.optional(Schema.Array(Schema.Struct({ match: Schema.Array(Schema.String), reason: Schema.NullOr(Schema.String) }))),
  });

  const CheckoutSchema = Schema.Struct({
    path: Schema.String,
    branch: Schema.String,
    baseBranch: Schema.String,
    baseSha: Schema.String,
    reused: Schema.Boolean,
    depsInstalled: Schema.Boolean,
  });

  const ThreadRefSchema = Schema.Struct({
    threadId: Schema.String,
    environment: Schema.optional(Schema.String),
  });

  const AttemptContextSchema = Schema.Struct({
    rootRunId: Schema.String,
    iteration: Schema.Number,
    diffBase: Schema.String,
    expectedHead: Schema.NullOr(Schema.String),
  });

  // The PR texts the Tech Lead writes. `secciones` and `seccionChecks` only when the repo's policy
  // asks for its PR template (`prTemplate: true`): one section per `##` heading, in order.
  const PrTextSchema = Schema.Struct({
    titulo: Schema.String,
    resumen: Schema.String,
    secciones: Schema.optional(Schema.Array(Schema.Struct({ titulo: Schema.String, texto: Schema.String }))),
    seccionChecks: Schema.optional(Schema.String),
  });

  // What the tests of the change protect of it, as Pruebas saw by undoing it part by part.
  const ProtectionResultSchema = Schema.Struct({
    estado: Schema.Literals(["comprobada", "no_comprobada"]),
    motivo: Schema.NullOr(Schema.String),
    partes: Schema.Number,
    detectadas: Schema.Number,
    sinDetectar: Schema.Array(Schema.Struct({ tipo: Schema.Literals(["trozo", "guarda"]), archivo: Schema.String, linea: Schema.Number, codigo: Schema.String })),
    sinDetectarTotal: Schema.Number,
    // Files the tests of the change do not even load, with how many parts each has.
    sinCargar: Schema.Array(Schema.Struct({ archivo: Schema.String, partes: Schema.Number })),
    sinProbar: Schema.Number,
    archivosNuevos: Schema.Number,
    // The declared negative test: did it ever turn red, and undoing what. null: none was declared.
    negativa: Schema.NullOr(Schema.Struct({ vistaFallar: Schema.Boolean, donde: Schema.NullOr(Schema.String) })),
  });

  return {
    ProtectionResultSchema,
    PrTextSchema,
    ModelChoiceSchema,
    StructuredCheckSchema,
    BeadMetaSchema,
    FactoryPayloadSchema,
    DecisionOptionSchema,
    PoliticaSchema,
    CheckoutSchema,
    ThreadRefSchema,
    AttemptContextSchema,
  };
}
