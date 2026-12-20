// Effect schemas for Stage 03 · Pruebas (`validation`).
export function makeValidationSchemas(Schema, shared, implementation) {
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
    iteration: Schema.optional(Schema.Number),
    diffBase: Schema.optional(Schema.String),
    expectedHead: Schema.optional(Schema.NullOr(Schema.String)),
    politica: shared.PoliticaSchema,
    implementation: implementation.ImplementationResultSchema,
  });

  const ValidationResultSchema = Schema.Struct({
    status: Schema.Literals(["local_validation_passed", "pr_ready", "ci_passed"]),
    diff: DiffResultSchema,
    checks: ChecksResultSchema,
    fingerprintAfter: Schema.String,
  });

  return {
    DiffResultSchema,
    CheckItemSchema,
    ChecksResultSchema,
    ValidationPayloadSchema,
    ValidationResultSchema,
  };
}
