import { describe, expect, test } from "bun:test";
import { detectOpenPrConflicts } from "../workflows/factory/shared/forge.ts";
import { applyConflictDecisions, PR_CONFLICT_OPTIONS, PR_UNKNOWN_OPTIONS, reviewBlockers } from "../workflows/factory/stages/preflight/workflow.ts";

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

describe("reviewBlockers: what the human review asks", () => {
  const tl = [{ id: "b1", pregunta: "¿Qué pasa con los números caídos?", opciones: ["Avisar", "Nada"], recomendada: "Avisar", contexto: "", optionIds: [{ id: "x", label: "Avisar" }] }];
  const clear = { status: "clear", conflicts: [], openPrCount: 0 };

  test("keeps the Tech Lead's blockers and drops the option ids it sent", () => {
    const out = reviewBlockers(tl, clear);
    expect(out.map((b) => b.id)).toEqual(["b1"]);
    expect(out[0].optionIds).toBeUndefined();
    expect(tl[0].optionIds).toEqual([{ id: "x", label: "Avisar" }]);
  });

  test("adds the PR-conflict blocker with its fixed options", () => {
    const out = reviewBlockers(tl, { status: "conflict", openPrCount: 1, conflicts: [{ number: 42, overlappingPaths: ["a.ts"], otherPaths: [] }] });
    expect(out.map((b) => b.id)).toEqual(["b1", "pr-conflict"]);
    expect(out[1].optionIds.map((o) => o.id)).toEqual(["enqueue", "stack", "parallel"]);
    expect(out[1].contexto).toBe("PR #42 (a.ts)");
  });

  test("a PR from a fork cannot be stacked on: its branch is not here", () => {
    const [b] = reviewBlockers([], { status: "conflict", openPrCount: 1, conflicts: [{ number: 42, fork: true, overlappingPaths: ["a.ts"], otherPaths: [] }] });
    expect(b.optionIds.map((o) => o.id)).toEqual(["enqueue", "parallel"]);
    expect([b.opciones, b.efectos.length]).toEqual([b.optionIds.map((o) => o.label), 2]);
    expect(b.efectos[1]).toContain("Las dos avanzan a la vez");
    // Known to be from here, or a run from before the field: offered.
    for (const c of [{ fork: false }, {}]) expect(reviewBlockers([], { status: "conflict", openPrCount: 1, conflicts: [{ number: 42, ...c, overlappingPaths: ["a.ts"] }] })[0].optionIds).toHaveLength(3);
  });

  test("adds the unknown-PR blocker when gh could not check, even with no Tech Lead blockers", () => {
    const out = reviewBlockers([], { status: "unknown", conflicts: [], openPrCount: 0, error: "gh caído" });
    expect(out.map((b) => b.id)).toEqual(["pr-conflict-unknown"]);
    expect(out[0].recomendada).toBe("Reintentar más tarde");
    expect(out[0].contexto).toBe("gh caído");
  });

  test("the workflow writes the full list to blockers.json before the review waits", () => {
    const src = require("node:fs").readFileSync(require("node:path").resolve(import.meta.dir, "../workflows/factory/stages/preflight/workflow.ts"), "utf8");
    const write = src.indexOf('writeArtifact(rootRunId, "blockers.json", bloqueantes)');
    const wait = src.indexOf("yield* humanReview(bloqueantes,");
    expect(write).toBeGreaterThan(0);
    expect(write).toBeLessThan(wait);
  });
});
