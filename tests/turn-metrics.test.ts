import { describe, expect, test } from "bun:test";
import { stepMetricFacts, turnRows, fmtPct, fmtContext, providerLabel } from "../apps/factory-ui/src/lib/format.js";

const turn = (over: any = {}) => ({
  ordinal: 1, provider: "antigravity", model: "gemini-helium-high", modelOptions: "thought_level high", status: "completed",
  startedAt: "2026-12-20T19:00:00Z", durationMs: 107406, usageStatus: "complete",
  inputTokens: 1239073, cachedInputTokens: 1121121, outputTokens: 18033, cacheHitRatio: 1121121 / 1239073,
  contextUsed: 114775, contextMax: 1048576, toolCalls: 60, toolMs: 5588, speedTps: null, speedMethod: null, ...over,
});

describe("turn metrics in the UI", () => {
  test("a step line names provider and model, new input, output, cache and context", () => {
    const m = { providers: ["antigravity"], models: ["gemini-helium-high"], usageStatus: "complete", inputTokens: 1239073, cachedInputTokens: 1121121, outputTokens: 18033, cacheHitRatio: 0.905, usedTokens: 114775, maxTokens: 1048576 };
    expect(stepMetricFacts(m)).toEqual(["Antigravity · gemini-helium-high", "118.0k tokens nuevos de entrada, 18.0k de salida", "caché 91 %", "contexto 114.8k de 1.05M"]);
  });
  test("missing usage is said, never shown as zero tokens", () => {
    const m = { providers: ["antigravity"], models: ["gemini-helium-high"], usageStatus: "unavailable", inputTokens: null, outputTokens: null, cacheHitRatio: null, usedTokens: 229174, maxTokens: 1048576 };
    const facts = stepMetricFacts(m).join(" | ");
    expect(facts).toContain("uso de tokens no registrado por el proveedor");
    expect(facts).not.toContain("0 tokens");
    expect(facts).toContain("contexto 229.2k de 1.05M");
  });
  test("partial usage is flagged", () => {
    expect(stepMetricFacts({ usageStatus: "partial", inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, cacheHitRatio: 0 })).toContain("algún turno sin uso registrado");
  });
  test("turn rows show dashes where the provider recorded nothing, and label final-reply speed", () => {
    const [ag] = turnRows({ turnsDetail: [turn({ usageStatus: "unavailable", inputTokens: null, cachedInputTokens: null, outputTokens: null, cacheHitRatio: null })] });
    expect([ag.input, ag.output, ag.cache, ag.speed]).toEqual(["—", "—", "—", "—"]);
    expect(ag.noUsage).toBe(true);
    expect(ag.who).toBe("Antigravity · gemini-helium-high");
    const [oc] = turnRows({ turnsDetail: [turn({ provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", speedTps: 108.2, speedMethod: "final" })] });
    expect(oc.who).toBe("OpenCode · deepseek-v4.1-flash");
    expect(oc.speed).toBe("108 tok/s (última respuesta)");
    const [cl] = turnRows({ turnsDetail: [turn({ provider: "claudeAgent", speedTps: 125.8, speedMethod: "decode" })] });
    expect(cl.speed).toBe("126 tok/s");
  });
  test("small formatters", () => {
    expect(fmtPct(null)).toBeNull();
    expect(fmtPct(0.905)).toBe("91 %");
    expect(fmtContext(null, 10)).toBeNull();
    expect(fmtContext(5, 0)).toBeNull();
    expect(providerLabel("claudeAgent")).toBe("Claude");
  });
});
