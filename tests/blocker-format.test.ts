import { describe, expect, test } from "bun:test";
import { verifyBloqueantes } from "../workflows/factory/stages/preflight/verify-handoff.ts";
import { isValidDecision } from "../workflows/factory/stages/preflight/human-review.ts";
import { OWN, SCOPE_CHOICES, STOP, VERDICT_CHOICES } from "../workflows/factory/shared/questions.ts";
import { askedOf, normalizeBloqueantes } from "../apps/factory-ui/src/lib/format.js";
import { buildAdvisorPrompt } from "../workflows/factory/stages/preflight/advise-blockers.ts";

const good = {
  id: "auto-recuperacion",
  pregunta: "Cuando un número caído vuelve a funcionar, ¿Eccos lo reactiva solo?",
  hoy: "Ninguna cuenta desconectada se vuelve a comprobar; solo vuelve si el cliente pulsa Re-check o Reconnect.",
  opciones: ["Sí, sigue comprobándolo y lo reactiva", "No, el cliente lo reconecta a mano"],
  efectos: ["El cliente no hace nada si se arregla solo; el cron consulta cuentas caídas.", "Igual que hoy; si el cliente no se entera, sigue caído."],
  recomendada: "Sí, sigue comprobándolo y lo reactiva",
  consecuenciaSiFalla: "Clientes con el número caído sin saberlo, o un cron que crece sin fin.",
  contexto: "claimMetaChecks solo lee status=active (apps/gateway/src/meta-check.ts).",
};
const check = (b: any) => verifyBloqueantes({ bloqueantes: [b] });

describe("blocker format (plain language for the reviewer)", () => {
  test("a well-formed blocker passes with no warnings, and technical names in contexto are fine", () => {
    expect(check(good)).toEqual({ errores: [], avisos: [] });
    // Product names and ordinary punctuation are not code.
    expect(check({ ...good, pregunta: "¿Avisamos por WhatsApp o por GitHub? Sí. Luego, el resto." }).avisos).toEqual([]);
  });
  test("a question or an option left blank, or in the words the factory keeps for itself, is an error", () => {
    expect(check({ ...good, pregunta: " " }).errores.join()).toContain("vacía");
    expect(check({ ...good, opciones: [good.opciones[0], " "] }).errores.join()).toContain("vacía");
    for (const o of [OWN, `${STOP} `, VERDICT_CHOICES.cerrar, VERDICT_CHOICES.implementar, SCOPE_CHOICES.parar]) expect(check({ ...good, opciones: [good.opciones[0], o] }).errores.join()).toContain("con otras palabras");
    expect(check({ ...good, id: "veredicto" }).errores.join()).toContain("usa otro id");
  });
  test("missing hoy is an error", () => {
    expect(check({ ...good, hoy: undefined }).errores.join()).toContain("falta `hoy`");
    expect(check({ ...good, hoy: "  " }).errores.join()).toContain("falta `hoy`");
  });
  test("efectos must have one sentence per option, in order", () => {
    expect(check({ ...good, efectos: undefined }).errores.join()).toContain("`efectos`");
    expect(check({ ...good, efectos: [good.efectos[0]] }).errores.join()).toContain("`efectos`");
    expect(check({ ...good, efectos: [good.efectos[0], ""] }).errores.join()).toContain("`efectos`");
  });
  test("over-long fields are errors", () => {
    expect(check({ ...good, pregunta: "x".repeat(181) }).errores.join()).toContain("`pregunta` demasiado largo");
    expect(check({ ...good, hoy: "x".repeat(261) }).errores.join()).toContain("`hoy` demasiado largo");
    expect(check({ ...good, efectos: ["x".repeat(211), good.efectos[1]] }).errores.join()).toContain("`efectos` demasiado largo");
  });
  test("code names in the plain part only warn (a second failed lint would stop the run)", () => {
    for (const pregunta of ["¿Cambiamos wabas.status?", "¿Usamos `status`?", "¿Tocamos WabaDisconnectReason?", "¿Marcamos phone_status?"]) {
      const r = check({ ...good, pregunta });
      expect(r.errores).toEqual([]);
      expect(r.avisos.length).toBe(1);
    }
  });
  test("each jargon pattern warns on its own, in any plain field", () => {
    expect(check({ ...good, hoy: "Se guarda en apps/gateway/src/meta-check.ts y nada más" }).avisos.length).toBe(1);
    expect(check({ ...good, efectos: ["Toca claimMetaChecks a diario", good.efectos[1]] }).avisos.length).toBe(1);
    expect(check({ ...good, opciones: ["Usar phone_status", good.opciones[1]], recomendada: "Usar phone_status" }).avisos.length).toBe(1);
  });
  test("an over-long option title is an error", () => {
    const long = "x".repeat(111);
    expect(check({ ...good, opciones: [long, good.opciones[1]], recomendada: long }).errores.join()).toContain("`opciones` demasiado largo");
  });
  test("the existing rules still hold", () => {
    expect(check({ ...good, recomendada: "otra" }).errores.join()).toContain("no está dentro de opciones");
    expect(check({ ...good, consecuenciaSiFalla: " " }).errores.join()).toContain("falta consecuenciaSiFalla");
    expect(verifyBloqueantes({ bloqueantes: [good, good] }).errores.join()).toContain("ID duplicado");
  });
});

describe("human review: own answer", () => {
  const pr = { id: "pr-conflict", opciones: ["Esperar / encolar tras merge"], optionIds: [{ id: "enqueue", label: "Esperar / encolar tras merge" }] };
  test("an option, or a non-empty own answer, is valid", () => {
    expect(isValidDecision(good, { respuesta: good.opciones[1] })).toBe(true);
    expect(isValidDecision(good, { respuesta: "Sí, pero solo 7 días", personalizada: true })).toBe(true);
  });
  test("an empty own answer, a made-up option or a missing decision is invalid", () => {
    expect(isValidDecision(good, { respuesta: "  ", personalizada: true })).toBe(false);
    expect(isValidDecision(good, { respuesta: "Sí, pero solo 7 días" })).toBe(false);
    expect(isValidDecision(good, undefined)).toBe(false);
  });
  test("an empty optionIds list does not block an own answer; a wrong option id is invalid", () => {
    expect(isValidDecision({ ...good, optionIds: [] }, { respuesta: "Mi respuesta", personalizada: true })).toBe(true);
    expect(isValidDecision(pr, { respuesta: "Esperar / encolar tras merge", optionId: "stack" })).toBe(false);
  });
  test("the PR-conflict blockers only take their fixed options", () => {
    expect(isValidDecision(pr, { respuesta: "Otra cosa", personalizada: true })).toBe(false);
    expect(isValidDecision(pr, { respuesta: "Esperar / encolar tras merge", optionId: "enqueue" })).toBe(true);
  });
});

describe("advisor sees the plain framing", () => {
  test("hoy and the per-option effects reach the advisor prompt, without the Tech Lead's pick", () => {
    const p = buildAdvisorPrompt({ task: "t" }, good, { notas: [] });
    expect(p).toContain(`- Hoy: ${good.hoy}`);
    expect(p).toContain(JSON.stringify(good.efectos));
    expect(p).not.toMatch(/recomendada:|recomienda el Tech Lead/i);
  });
});

describe("what the review form asks", () => {
  const conflict = { status: "conflict", conflicts: [{ number: 7, overlappingPaths: ["a.ts"] }] };
  const run = (asked?: any) => ({ openWaits: [{ name: "revision-humana", ...(asked === undefined ? {} : { asked }) }] });
  const ids = (asked?: any) => normalizeBloqueantes({ bloqueantes: [good] }, conflict, askedOf(run(asked))).map((b: any) => b.id);
  test("only what the run wrote down; everything for a run that did not", () => {
    expect(ids([{ id: good.id }])).toEqual([good.id]);
    expect(ids()).toEqual([good.id, "pr-conflict"]);
    expect(ids(null)).toEqual([good.id, "pr-conflict"]);
  });
  test("a question is not lost when T3 cut the step it came from", () => {
    const asked = [{ ...good, id: "b9" }, { id: "pr-conflict", pregunta: "P?", opciones: ["E"], efectos: ["1"], optionIds: [{ id: "enqueue", label: "E" }], recomendada: "E" }];
    const list = normalizeBloqueantes(null, null, asked);
    expect(list.map((b: any) => [b.id, b.pregunta, b.opciones])).toEqual([["b9", good.pregunta, good.opciones], ["pr-conflict", "P?", ["E"]]]);
    expect(list[0].optionIds).toBeUndefined();
  });
  test("the options about another PR are the ones the run takes", () => {
    const optionIds = [{ id: "enqueue", label: "E" }, { id: "parallel", label: "P" }];
    const [b] = normalizeBloqueantes({ bloqueantes: [] }, conflict, [{ id: "pr-conflict", optionIds, opciones: ["E", "P"], efectos: ["1", "2"], contexto: "C" }]);
    expect(b).toMatchObject({ optionIds, opciones: ["E", "P"], efectos: ["1", "2"], contexto: "C" });
  });
});

describe("normalizeBloqueantes (UI)", () => {
  test("keeps hoy and aligned efectos, and never trusts option ids from the Tech Lead", () => {
    const [b] = normalizeBloqueantes({ bloqueantes: [{ ...good, optionIds: [{ id: "x", label: "y" }] }] }, null);
    expect(b.hoy).toBe(good.hoy);
    expect(b.efectos).toEqual(good.efectos);
    expect(b.optionIds).toBeUndefined();
  });
  test("old runs without hoy/efectos, or misaligned efectos, fall back cleanly", () => {
    const { hoy, efectos, ...old } = good;
    expect(normalizeBloqueantes({ bloqueantes: [old] }, null)[0]).toMatchObject({ hoy: "", efectos: null });
    expect(normalizeBloqueantes({ bloqueantes: [{ ...good, efectos: ["solo una"] }] }, null)[0].efectos).toBeNull();
  });
  test("PR-conflict blockers carry fixed options and the same plain framing as the workflow", () => {
    const list = normalizeBloqueantes({ bloqueantes: [] }, { status: "conflict", conflicts: [{ number: 7, overlappingPaths: ["a.ts"] }] });
    expect(list[0].id).toBe("pr-conflict");
    expect(list[0].optionIds.length).toBe(3);
    expect(list[0].efectos.length).toBe(3);
    expect(list[0].hoy).toContain("Otro PR abierto");
  });
});
