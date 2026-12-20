import { describe, expect, test } from "bun:test";
import { verifyScope } from "../workflows/factory/stages/preflight/verify-handoff.ts";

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
