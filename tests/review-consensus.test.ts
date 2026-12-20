import { describe, expect, test } from "bun:test";
import { buildAdvisorPrompt, normalizeAdvice } from "../workflows/factory/stages/preflight/advise-blockers.ts";
import { consensusLine, consensusOf, realAdvice, recommendedPick } from "../apps/factory-ui/src/lib/review.js";

const blocker = {
  id: "B1",
  pregunta: "¿A o B?",
  consecuenciaSiFalla: "x",
  contexto: "c",
  opciones: ["Opción larga A", "Opción larga B"],
  recomendada: "Opción larga A",
};
const advice = (o = {}) => ({
  blockerId: "B1",
  veredicto: "sobrebloqueo",
  opcionRecomendada: "Opción larga B",
  confianza: "alta",
  explicacion: "e",
  contextoClave: "k",
  respuestaSugerida: "",
  evidencias: [],
  ok: true,
  ...o,
});

describe("normalizeAdvice (workflow)", () => {
  test("a pick that matches no option is replaced by the Tech Lead's and marked as such", () => {
    const r = normalizeAdvice(blocker, { outcome: "done", value: advice({ opcionRecomendada: "Opción larga B." }) });
    expect(r).toMatchObject({ ok: true, sustituida: true, opcionRecomendada: "Opción larga A", opcionPropuesta: "Opción larga B." });
  });

  test("a valid pick passes through untouched and unmarked", () => {
    const r = normalizeAdvice(blocker, { outcome: "done", value: advice() });
    expect(r.opcionRecomendada).toBe("Opción larga B");
    expect(r.sustituida).toBeUndefined();
  });

  test("a failed advisor keeps the Tech Lead's pick with ok:false", () => {
    const r = normalizeAdvice(blocker, { outcome: "timeout", reason: "6 minutes" });
    expect(r).toMatchObject({ ok: false, opcionRecomendada: "Opción larga A" });
  });

  test("the advisor's prompt no longer tells it what the Tech Lead recommends", () => {
    const prompt = buildAdvisorPrompt({ task: "t" }, { ...blocker, recomendada: "SOLO-EN-LA-RECOMENDACION" }, { notas: [] });
    expect(prompt).not.toContain("SOLO-EN-LA-RECOMENDACION");
    expect(prompt).toContain("Opción larga A");
  });
});

describe("consensusOf (UI)", () => {
  test("different picks: disagreement comes first and never claims over-blocking", () => {
    const adv = advice();
    const c = consensusOf(blocker, adv);
    expect(c).toMatchObject({ state: "discrepan", tlIdx: 0, advIdx: 1 });
    expect(consensusLine(c, adv)).toBe("Discrepan: el Tech Lead recomienda la opción 1 y el asesor la 2 (confianza alta).");
  });

  test("the reason for no second opinion is told apart: failed vs named no option", () => {
    expect(consensusLine(consensusOf(blocker, advice({ ok: false })), advice())).toContain("no pudo revisarlo");
    expect(consensusLine(consensusOf(blocker, advice({ opcionRecomendada: "otra cosa" })), advice())).toContain("no es ninguna de las opciones");
  });

  test("open-PR blockers carry a default, not a Tech Lead recommendation", () => {
    const pr = { ...blocker, id: "pr-conflict" };
    expect(consensusLine(consensusOf(pr, null), null)).toBe("La opción por defecto es la opción 1.");
  });

  test("with no Tech Lead pick the state is not called agreement", () => {
    expect(consensusOf({ ...blocker, recomendada: null }, advice()).state).toBe("solo_asesor");
  });

  test("realAdvice hides a substituted advice from notes and feedback", () => {
    expect(realAdvice(blocker, advice({ opcionRecomendada: "Opción larga A", sustituida: true }))).toBeNull();
    expect(realAdvice(blocker, advice())).not.toBeNull();
  });

  test("a substituted or failed advice is no second opinion, never 'same as the Tech Lead'", () => {
    for (const adv of [advice({ opcionRecomendada: "Opción larga A", sustituida: true }), advice({ opcionRecomendada: "Opción larga A", ok: false })]) {
      const c = consensusOf(blocker, adv);
      expect(c.state).toBe("sin_opinion");
      expect(consensusLine(c, adv)).toStartWith("Sin segunda opinión");
      expect(consensusLine(c, adv)).not.toContain("Coinciden");
    }
  });

  test("agreement says so, and only then mentions over-blocking", () => {
    const adv = advice({ opcionRecomendada: "Opción larga A" });
    const c = consensusOf(blocker, adv);
    expect(c.state).toBe("coinciden");
    expect(consensusLine(c, adv)).toBe(
      "Coinciden: el Tech Lead y el asesor recomiendan la opción 1. El asesor cree que no hacía falta frenar (confianza alta).",
    );
  });

  test("the preselected pick is the advisor's only when it is a real opinion", () => {
    expect(recommendedPick(blocker, advice())).toBe("Opción larga B");
    expect(recommendedPick(blocker, advice({ ok: false }))).toBe("Opción larga A");
    expect(recommendedPick(blocker, null)).toBe("Opción larga A");
  });
});
