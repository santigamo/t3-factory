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
    requiresFullCheck: Schema.Boolean,
    fullCheck: Schema.optional(Schema.NullOr(Schema.String)),
    requiredChecks: Schema.Array(Schema.String),
    structuredChecks: Schema.optional(Schema.Array(StructuredCheckSchema)),
    allowedPaths: Schema.Array(Schema.String),
    stayClearPaths: Schema.Array(Schema.String),
    worker: ModelChoiceSchema,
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

  return {
    ModelChoiceSchema,
    StructuredCheckSchema,
    FactoryPayloadSchema,
    DecisionOptionSchema,
    PoliticaSchema,
    CheckoutSchema,
    ThreadRefSchema,
    AttemptContextSchema,
  };
}
