import { describe, expect, test } from "bun:test";
import { StrictSchema, undeclared } from "./schema-double.ts";
import { advisorModels, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { buildAdvisorPrompt, makeBlockerAdvisorNode, normalizeAdvice } from "../workflows/factory/stages/preflight/advise-blockers.ts";
import { conclusionOf, consensusLine, consensusNote, consensusOf, optionTag, realAdvice, reviewSummary, shouldPreselect } from "../apps/factory-ui/src/lib/review.js";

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

describe("when the advisor does not answer", () => {
  const model = (m: string) => ({ instanceId: "p", model: m });
  // The real node with fakes: `alive` answers, the rest are out of quota.
  function ask(alive: string, policy: any = { models: { advisor: model("neon"), advisorFallbacks: [model("astra"), model("opus")] } }, payload: any = {}) {
    const op = (f: any) => ({ *[Symbol.iterator]() { return f(); } }) as any;
    const run = (g: any): any => g[Symbol.iterator]().next().value;
    const Effect = { fn: (g: any) => g, gen: (g: any) => op(() => run(g())), all: (l: any[]) => op(() => l.map(run)), succeed: (v: any) => v };
    const log: string[][] = [];
    const T3 = {
      agent: { try: (name: string, spec: any) => op(() => (log.push([name, spec.model.model]), spec.model.model === alive ? { outcome: "done", value: advice() } : { outcome: "failed", reason: "quota" })) },
      // Read back as T3 does: nothing it says may be lost.
      step: (_n: string, o: any, v: any) => op(() => (expect(undeclared(o.returns, v)).toEqual([]), v)),
    };
    const node = makeBlockerAdvisorNode({ T3, Effect, schemas: makeSchemas(StrictSchema) }) as any;
    return { log, out: run(node({ project: "/p", task: "t", ...payload }, [blocker], { notas: [] }, advisorModels(payload, policy, { advisor: model("default") })))[0] };
  }
  test("the next one of the list does, and the record says whose word it is", () => {
    const first = ask("neon");
    expect(first.log).toHaveLength(1);
    expect(first.out).not.toHaveProperty("sustituye");
    const second = ask("astra");
    expect(second.log.map(([n, m]) => [n.replace(/advise-blocker-.*/, "advise-blocker"), m])).toEqual([["advise-blocker", "neon"], ["reserva-advise-blocker", "astra"]]);
    expect(second.out).toMatchObject({ ok: true, asesor: "astra", sustituye: "neon" });
    expect(ask("opus").out).toMatchObject({ ok: true, asesor: "opus", sustituye: "neon" });
    const none = ask("nobody");
    expect(none.out).toMatchObject({ ok: false, opcionRecomendada: blocker.recomendada });
    expect(none.out.explicacion).toContain("neon: quota; astra: quota; opus: quota");
  });
  test("nobody is asked twice, and without a list it is as always", () => {
    expect(ask("nobody", { models: { advisor: model("neon") } }).log).toHaveLength(1);
    // The run was launched with one of the list as its advisor.
    expect(ask("nobody", undefined, { advisorModel: model("astra") }).log.map(([, m]) => m)).toEqual(["astra", "opus"]);
  });
  test("one that takes its place and proposes something else is no second opinion either", () => {
    const r = normalizeAdvice(blocker, { outcome: "done", value: advice({ opcionRecomendada: "Otra" }), model: model("astra"), sustituye: "neon" });
    expect(r).toMatchObject({ sustituida: true, asesor: "astra", sustituye: "neon", opcionRecomendada: blocker.recomendada });
    expect(realAdvice(blocker, r)).toBeNull();
    const good = normalizeAdvice(blocker, { outcome: "done", value: advice(), model: model("astra"), sustituye: "neon" });
    expect(realAdvice(blocker, good)).toBe(good);
  });
  test("the list is checked with the policy", () => {
    const check = (advisorFallbacks: any, advisor: any = model("neon")) => validatePolicy({ allowNoChecks: true, models: { ...(advisor ? { advisor } : {}), advisorFallbacks } } as any);
    check([model("astra"), model("opus")]);
    check([model("astra")], null);
    for (const bad of [[], [{}], "astra", [model("neon")], [model("a"), model("a")], ["a", "b", "c", "d"].map(model)]) expect(() => check(bad)).toThrow(/advisorFallbacks/);
  });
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
});

describe("list summary and notes", () => {
  test("the list row says when they disagree, before anything else", () => {
    const blockers = [blocker, { ...blocker, id: "B2" }];
    expect(reviewSummary(blockers, [advice(), advice({ blockerId: "B2", opcionRecomendada: "Opción larga A" })])).toEqual({
      tone: "warn",
      label: "1 de 2 con discrepancia",
    });
    expect(reviewSummary([blocker], [advice({ opcionRecomendada: "Opción larga A" })])?.label).toBe("Tech Lead y asesor coinciden");
    expect(reviewSummary([blocker], [advice({ ok: false })])?.label).toBe("Sin segunda opinión");
    expect(reviewSummary([], [])).toBeNull();
  });

  test("the note takes the answer's first paragraph as plain text", () => {
    const answer = "**Elegiría la opción 1**: ver [held.ts:35](/x/held.ts:35) y `SUM(x)`.\n\nEvidencia larga...";
    expect(conclusionOf(answer)).toBe("Elegiría la opción 1: ver held.ts:35 y SUM(x).");
  });
});

describe("open-PR blockers in the list", () => {
  const pr = { id: "pr-conflict", opciones: ["Esperar", "Apilar", "Paralelo"], recomendada: "Esperar" };
  test("a review held only by open PRs says so, not 'Tech Lead and advisor'", () => {
    expect(reviewSummary([pr], [])?.label).toBe("Hay PRs abiertos que tocan el plan");
    expect(reviewSummary([pr], [advice({ blockerId: "pr-conflict", opcionRecomendada: "Apilar" })])?.label).toBe(
      "El asesor no elige la opción por defecto ante un PR abierto",
    );
  });

  test("Tech Lead blockers and an open PR together keep both facts", () => {
    expect(reviewSummary([blocker, pr], [advice({ opcionRecomendada: "Opción larga A" })])?.label).toBe(
      "Tech Lead y asesor coinciden · hay PRs abiertos",
    );
  });
});

describe("simplified card: preselect, one tag, one note", () => {
  const cOf = consensusOf;
  const b = { id: "b1", opciones: ["A", "B"], recomendada: "A" };
  const pr = { id: "pr-conflict", opciones: ["Esperar", "Apilar"], recomendada: "Esperar" };
  const adv = (pick: string, extra: any = {}) => ({ blockerId: "b1", ok: true, opcionRecomendada: pick, confianza: "alta", veredicto: "bloqueante_real", ...extra });

  test("preselects only real agreement on a Tech Lead pick", () => {
    expect(shouldPreselect(b, adv("A"))).toBe(true);
    expect(shouldPreselect(b, adv("B"))).toBe(false);
    expect(shouldPreselect(b, null)).toBe(false);
    expect(shouldPreselect(b, adv("A", { ok: false }))).toBe(false);
    expect(shouldPreselect(b, adv("A", { sustituida: true }))).toBe(false);
    expect(shouldPreselect({ ...pr }, { ...adv("Esperar"), blockerId: "pr-conflict" })).toBe(false);
  });
  test("each option carries one tag: Recomendada, the actor, or Por defecto", () => {
    expect(optionTag(cOf(b, adv("A")), 0)).toBe("Recomendada");
    expect(optionTag(cOf(b, adv("A")), 1)).toBeNull();
    const split = cOf(b, adv("B"));
    expect([optionTag(split, 0), optionTag(split, 1)]).toEqual(["Tech Lead", "Asesor"]);
    expect(optionTag(cOf(b, null), 0)).toBe("Tech Lead");
    const def = cOf(pr, { ...adv("Apilar"), blockerId: "pr-conflict" });
    expect([optionTag(def, 0), optionTag(def, 1)]).toEqual(["Por defecto", "Asesor"]);
    expect(optionTag(cOf(pr, { ...adv("Esperar"), blockerId: "pr-conflict" }), 0)).toBe("Por defecto · asesor");
  });
  test("a line above the options only for disagreement, a missing opinion or an unneeded stop", () => {
    expect(consensusNote(cOf(b, adv("A")), adv("A"))).toBeNull();
    expect(consensusNote(cOf(b, adv("B")), adv("B"))?.tone).toBe("warn");
    expect(consensusNote(cOf(b, adv("A", { ok: false })), adv("A", { ok: false }))?.text).toContain("Sin segunda opinión");
    expect(consensusNote(cOf(b, adv("A", { veredicto: "sobrebloqueo" })), adv("A", { veredicto: "sobrebloqueo" }))?.text).toContain("no hacía falta frenar");
    expect(consensusNote(cOf(b, null), null)).toBeNull();
  });
  test("an open-PR disagreement is about the default option, not the Tech Lead", () => {
    const a = { ...adv("Apilar"), blockerId: "pr-conflict" };
    expect(consensusNote(cOf(pr, a), a)?.text).toBe("El asesor no elige la opción por defecto.");
  });
  test("with no Tech Lead pick, only the advisor is tagged and nothing is preselected", () => {
    const solo = { id: "b2", opciones: ["A", "B"], recomendada: null };
    const a = { ...adv("B"), blockerId: "b2" };
    expect(shouldPreselect(solo, a)).toBe(false);
    const c = cOf(solo, a);
    expect([optionTag(c, 0), optionTag(c, 1)]).toEqual([null, "Asesor"]);
  });
});
