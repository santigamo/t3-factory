import { describe, expect, test } from "bun:test";
import { verifyFicha, verifyScope } from "../workflows/factory/stages/preflight/verify-handoff.ts";

describe("verifyScope", () => {
  test("reports exact normalization reason instead of undefined", () => {
    const errs = verifyScope({
      veredicto: "implementar",
      allowedPaths: ["../escape.ts"],
      stayClearPaths: ["/abs/file.ts"],
    });
    expect(errs.length).toBeGreaterThanOrEqual(2);
    expect(errs.join("\n")).not.toContain("(undefined)");
    expect(errs[0]).toMatch(/sin normalizar/);
    expect(errs[1]).toMatch(/debe ser relativa/);
  });
});

describe("verifyFicha", () => {
  const ok = { tipo: "fix", impacto: "cliente", objetivo: "Rechazar URLs sin dominio al guardar", porQue: null, origen: null };

  test("accepts a short ficha with null origin and why", () => {
    expect(verifyFicha({ ficha: ok })).toEqual([]);
  });

  test("requires the ficha and a non-empty objetivo", () => {
    expect(verifyFicha({})[0]).toMatch(/Falta `ficha`/);
    expect(verifyFicha({ ficha: { ...ok, objetivo: " " } })[0]).toMatch(/objetivo vacío/);
  });

  test("asks for null instead of empty strings, and rejects overlong fields", () => {
    expect(verifyFicha({ ficha: { ...ok, origen: "" } })[0]).toMatch(/usa null/);
    expect(verifyFicha({ ficha: { ...ok, porQue: "x".repeat(221) } })[0]).toMatch(/demasiado largo/);
  });
});

test("another casing of a closed path is still closed", () => {
  expect(verifyScope({ veredicto: "implementar", allowedPaths: ["INFRA/a.ts"], stayClearPaths: ["infra/"] })).toHaveLength(1);
});
