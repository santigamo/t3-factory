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
    // Why a failed check failed, once retried where it applies: see checks.ts classifyFailure.
    kind: Schema.optional(Schema.Literals(["config", "infra", "failed", "outside"])),
    retried: Schema.optional(Schema.Boolean),
    flaky: Schema.optional(Schema.Boolean),
    wrapped: Schema.optional(Schema.Boolean),
  });

  const ChecksResultSchema = Schema.Struct({
    ok: Schema.Boolean,
    results: Schema.Array(CheckItemSchema),
    // A check failed with the cleanup in: it was undone and the checks ran again on this diff.
    sinLimpieza: Schema.optional(Schema.Struct({ command: Schema.String, diff: DiffResultSchema })),
  });

  // Limpieza: what the agent was given, what it says it did and what the factory let stay.
  const CleanupPlanSchema = Schema.Struct({
    hacer: Schema.Boolean,
    motivo: Schema.NullOr(Schema.String),
    archivos: Schema.Array(Schema.String),
    lineas: Schema.Number,
    foto: Schema.Struct({ arbol: Schema.String, indice: Schema.String, head: Schema.String, rama: Schema.String, ignorados: Schema.Array(Schema.String), repos: Schema.Array(Schema.String) }),
  });
  const CleanupReportSchema = Schema.Struct({ resumen: Schema.String, cambios: Schema.Array(Schema.Struct({ path: Schema.String, que: Schema.String })) });
  const CleanupOutcomeSchema = Schema.Struct({
    // omitida, sin_cambios, aplicada, descartada (it overstepped) or deshecha (a check failed with it).
    estado: Schema.Literals(["omitida", "sin_cambios", "aplicada", "descartada", "deshecha"]),
    motivo: Schema.NullOr(Schema.String),
    archivos: Schema.Array(Schema.String),
    resumen: Schema.NullOr(Schema.String),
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
    // On a fix round after 04: the PR it must land on.
    prPrevio: Schema.optional(Schema.Struct({ number: Schema.NullOr(Schema.Number), url: Schema.optional(Schema.NullOr(Schema.String)), bodySha: Schema.optional(Schema.String) })),
    // Tech Lead's PR title and summary (absent in runs from before draft-pr).
    pr: Schema.optional(shared.PrTextSchema),
    // Where the Taller left the plan and what it ran, for the PR's body.
    entrega: Schema.optional(
      Schema.Struct({
        desvios: Schema.Array(Schema.Struct({ plan: Schema.String, hecho: Schema.String, motivo: Schema.String })),
        pruebas: Schema.Array(Schema.String),
        // The text of the plan, when the Taller corrected it.
        prPlan: Schema.optional(shared.PrTextSchema),
      }),
    ),
    // 2 for the run of Pruebas after the Taller fixed a failed check (artifacts of the first stay).
    attempt: Schema.optional(Schema.Number),
    // The Taller judged this failed check not its change's doing, on this worktree: if the same check
    // fails again on an unchanged worktree the run pauses instead of stopping.
    ajeno: Schema.optional(Schema.Struct({ command: Schema.String, fingerprint: Schema.String })),
  });

  const PublishResultSchema = Schema.Struct({
    commitSha: Schema.String,
    commitReused: Schema.Boolean,
    branch: Schema.String,
    baseBranch: Schema.String,
    pushed: Schema.Boolean,
    prNumber: Schema.NullOr(Schema.Number),
    prUrl: Schema.NullOr(Schema.String),
    draft: Schema.NullOr(Schema.Boolean),
    prReused: Schema.Boolean,
    title: Schema.String,
    // What the description said when published: a fix round replaces it only if nobody edited it.
    bodySha: Schema.optional(Schema.String),
    // Something the Taller wrote was left out of it.
    aviso: Schema.optional(Schema.String),
  });

  const CiCheckSchema = Schema.Struct({
    name: Schema.String,
    workflow: Schema.NullOr(Schema.String),
    state: Schema.Literals(["passing", "failing", "pending"]),
    url: Schema.NullOr(Schema.String),
  });

  const CiResultSchema = Schema.Struct({
    verdict: Schema.Literals(["passing", "failing", "pending", "none", "closed", "moved", "timeout"]),
    commitSha: Schema.String,
    required: Schema.Array(Schema.String),
    missing: Schema.Array(Schema.String),
    checks: Schema.Array(CiCheckSchema),
    failing: Schema.Array(CiCheckSchema),
    rounds: Schema.Number,
    // Checks that were red the first time and ran again.
    repetidos: Schema.optional(Schema.Array(Schema.String)),
  });
  const CiRerunSchema = Schema.Struct({ estado: Schema.Literals(["repetido", "espera", "no"]) });

  const ValidationResultSchema = Schema.Struct({
    // checks_failed: a check failed twice; the factory sends it back to the Taller once to fix or judge it.
    status: Schema.Literals(["local_validation_passed", "committed_local", "pr_ready", "ci_passed", "checks_failed"]),
    arreglar: Schema.optional(Schema.Struct({ command: Schema.String, log: Schema.String })),
    diff: DiffResultSchema,
    checks: ChecksResultSchema,
    fingerprintAfter: Schema.String,
    // Absent in runs from before draft-pr / wait-ci.
    publish: Schema.optional(PublishResultSchema),
    ci: Schema.optional(CiResultSchema),
    avisos: Schema.optional(Schema.Array(Schema.String)),
    limpieza: Schema.optional(CleanupOutcomeSchema),
  });

  return {
    DiffResultSchema,
    CheckItemSchema,
    ChecksResultSchema,
    CleanupPlanSchema,
    CleanupReportSchema,
    CleanupOutcomeSchema,
    ValidationPayloadSchema,
    PublishResultSchema,
    CiCheckSchema,
    CiResultSchema,
    CiRerunSchema,
    ValidationResultSchema,
  };
}
