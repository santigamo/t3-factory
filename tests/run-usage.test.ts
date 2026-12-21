import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { usageLine } from "../apps/factory-ui/src/lib/runList.js";

const u = {
  inputTokens: 4_307_510,
  cachedInputTokens: 3_938_216,
  outputTokens: 58_798,
  reasoningTokens: 12_000,
  toolCalls: 35,
  cacheHitRatio: 0.9143,
  speedTps: 61.6,
  usageIncomplete: false,
  byModel: {
    "opencode-go/deepseek-v4.1-flash": { inputTokens: 300_000, cacheHitRatio: 0.5, outputTokens: 9_000, speedTps: 80, turns: 1 },
    "gemini-4-neon-high": { inputTokens: null, cacheHitRatio: null, outputTokens: null, speedTps: null, turns: 2 },
    "claude-opus-5-5": { inputTokens: 4_007_510, cacheHitRatio: 0.95, outputTokens: 49_798, speedTps: null, turns: 3 },
  },
};

describe("usageLine: a run's tokens in the task list", () => {
  test("input with its cache share, output and speed", () => {
    expect(usageLine(u).text).toBe("entrada 4.31M · 91 % caché · salida 58.8k · 62 tok/s");
  });

  test("the tooltip splits by model, biggest first, then reasoning and tools", () => {
    const lines = usageLine(u).title.split("\n");
    expect(lines[0]).toBe("claude-opus-5-5: entrada 4.01M · 95 % caché · salida 49.8k · 3 turnos");
    expect(lines[1]).toBe("deepseek-v4.1-flash: entrada 300.0k · 50 % caché · salida 9.0k · 80 tok/s · 1 turno");
    expect(lines[2]).toBe("gemini-4-neon-high: sin uso registrado · 2 turnos");
    expect(lines).toContain("tokens nuevos de entrada (sin caché) 369.3k");
    expect(lines).toContain("razonamiento 12.0k");
    expect(lines).toContain("35 llamadas a herramientas");
    expect(usageLine({ ...u, toolCalls: 1 }).title.split("\n")).toContain("1 llamada a herramientas");
  });

  test("incomplete usage is a floor; frozen data says it has no speed", () => {
    const r = usageLine({ ...u, speedTps: null, usageIncomplete: true, source: "frozen" });
    // Only the token counts are a floor; the cache share and the speed are not.
    expect(r.text).toBe("entrada ≥ 4.31M · 91 % caché · salida ≥ 58.8k");
    expect(r.title).toContain("los tokens son un mínimo");
    expect(r.title).toContain("sin velocidad");
  });

  test("no turns, no line; turns without any usage say so", () => {
    expect(usageLine(null)).toBeNull();
    expect(usageLine({ inputTokens: null, turns: 0, byModel: {} })).toBeNull();
    expect(usageLine({ inputTokens: null, turns: 3, byModel: {} }).text).toBe("uso de tokens no registrado por el proveedor");
  });

  test("both list rows show it", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dir, "../apps/factory-ui/src/components/RunList.jsx"), "utf8");
    expect(src).toContain("<UsageLine usage={run.usage} />");
    expect(src).toContain("<UsageLine usage={head.usage} />");
    // The row's link covers it with an ::after overlay: the line must sit above it to show its tooltip.
    const line = src.slice(src.indexOf("function UsageLine("), src.indexOf("function Chips("));
    expect(line).toContain("relative z-10");
  });
});
