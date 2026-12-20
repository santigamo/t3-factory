import { describe, expect, test } from "bun:test";
import { detectOpenPrConflicts } from "../workflows/factory/shared/forge.ts";
import { applyConflictDecisions, PR_CONFLICT_OPTIONS, PR_UNKNOWN_OPTIONS } from "../workflows/factory/stages/preflight/workflow.ts";

describe("forge & conflict decisions", () => {
  test("forge: none bypasses gh cleanly", () => {
    const res = detectOpenPrConflicts({ projectDir: "/nonexistent", allowedPaths: ["a.ts"], forge: "none" });
    expect(res).toEqual({ status: "clear", error: null, openPrCount: 0, conflicts: [] });
  });

  test("applyConflictDecisions routes on stable optionId regardless of label wording", () => {
    const base = { baseBranch: "main", baseShaOverride: "abc1234", allowedPaths: ["a.ts"], stayClearPaths: [] };
    const conflicts = {
      status: "conflict",
      conflicts: [{ number: 12, title: "x", branch: "feat/other", overlappingPaths: ["a.ts"], otherPaths: ["b.ts", "a.ts"] }],
    };

    const stacked = applyConflictDecisions(
      base,
      { accion: "implementar", decisiones: [{ id: "pr-conflict", optionId: "stack", pregunta: "q", respuesta: "custom label", nota: "" }] },
      conflicts,
    );
    expect(stacked.accionFinal).toBe("implementar");
    expect(stacked.politica.baseBranch).toBe("feat/other");
    expect(stacked.politica.baseShaOverride).toBeNull();

    const parallel = applyConflictDecisions(
      base,
      { accion: "implementar", decisiones: [{ id: "pr-conflict", optionId: "parallel", pregunta: "q", respuesta: "custom", nota: "" }] },
      conflicts,
    );
    expect(parallel.politica.stayClearPaths).toEqual(["b.ts"]);

    const enqueued = applyConflictDecisions(
      base,
      { accion: "implementar", decisiones: [{ id: "pr-conflict", pregunta: "q", respuesta: PR_CONFLICT_OPTIONS[0].label, nota: "" }] },
      conflicts,
    );
    expect(enqueued.accionFinal).toBe("encolar");

    const retry = applyConflictDecisions(
      base,
      { accion: "implementar", decisiones: [{ id: "pr-conflict-unknown", pregunta: "q", respuesta: PR_UNKNOWN_OPTIONS[1].label, nota: "" }] },
      { status: "unknown", conflicts: [] },
    );
    expect(retry.accionFinal).toBe("encolar");

    const badOptId = applyConflictDecisions(
      base,
      { accion: "implementar", decisiones: [{ id: "pr-conflict", optionId: "bogus", pregunta: "q", respuesta: PR_CONFLICT_OPTIONS[0].label, nota: "" }] },
      conflicts,
    );
    expect(badOptId.politica.baseBranch).toBe("main");
  });
});
