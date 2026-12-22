// T3's `ask`, as its engine does it: it refuses what T3 refuses, and the answer goes through the choices and the
// reason. The tests say what a person decided for a whole group; here it becomes the answer to each question.
import { expect } from "bun:test";
import { FINDING_CHOICES, OWN, SCOPE_CHOICES, STOP, VERDICT_CHOICES } from "../workflows/factory/shared/questions.ts";

const OPTIONS = ["title", "choices", "kind", "data", "links", "timeout"];
const CHOICE = ["value", "description", "requireReason"];

// Also what a question is made of, for the tests to look at.
export function checkAsk(name: string, spec: any) {
  expect(name).toMatch(/^[a-z]+(?:-[a-z]+)+(?:-\d)?\.[A-Za-z0-9_-]+$/);
  expect(Object.keys(spec).filter((k) => !OPTIONS.includes(k))).toEqual([]);
  expect(typeof spec.title === "string" && spec.title.trim() !== "").toBe(true);
  const values = spec.choices.map((c: any) => {
    if (typeof c === "string") return c;
    expect(Object.keys(c).filter((k) => !CHOICE.includes(k))).toEqual([]);
    expect([typeof c.value, ["undefined", "string"].includes(typeof c.description), ["undefined", "boolean"].includes(typeof c.requireReason)]).toEqual(["string", true, true]);
    return c.value;
  });
  expect(new Set(values).size).toBe(values.length);
  // It travels as JSON: whatever is lost there is lost for whoever answers.
  expect(JSON.parse(JSON.stringify(spec.data))).toEqual(spec.data);
  return values as string[];
}

// `said`: what the person decided, as the step of the group keeps it. null: nobody answered.
export function answerTo(name: string, spec: any, said: any): any {
  const values = checkAsk(name, spec);
  if (said === null) return null;
  const { grupo, id } = spec.data.factory;
  const v = said.value;
  // Exactly as a person or a program would send it.
  if (v.choice) return reply(spec, values, v);
  if (grupo.startsWith("ampliar-alcance")) return reply(spec, values, { choice: v.accion === "ampliar" ? SCOPE_CHOICES.ampliar : SCOPE_CHOICES.parar, reason: v.nota });
  const d = v.decisiones.find((x: any) => x.id === id);
  if (grupo === "decidir-hallazgos") return d ? reply(spec, values, { choice: (FINDING_CHOICES as any)[d.accion], reason: d.abre ? JSON.stringify({ nota: d.nota || "", abre: d.abre }) : d.nota }) : null;
  if (v.accion === "parar") return reply(spec, values, { choice: STOP });
  if (id === "veredicto") return reply(spec, values, { choice: (VERDICT_CHOICES as any)[v.accion] });
  if (!d) return null;
  return reply(spec, values, d.personalizada ? { choice: OWN, reason: JSON.stringify({ respuesta: d.respuesta, nota: d.nota }) } : { choice: d.respuesta, reason: d.nota });
}

function reply(spec: any, values: string[], { choice, reason }: any) {
  if (!values.includes(choice)) throw new Error(`T3 no acepta «${choice}»: ${values.join(" | ")}`);
  if (spec.choices.find((c: any) => c.value === choice)?.requireReason && !String(reason || "").trim()) throw new Error(`T3 pide un motivo para «${choice}»`);
  return { value: { choice, ...(reason ? { reason } : {}), answeredBy: "Phone", answeredAt: "2026-01-01T00:00:00Z" } };
}
