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
    "claude-sonnet-5-5": { inputTokens: 300_000, cacheHitRatio: 0.5, outputTokens: 9_000, speedTps: 80, turns: 1 },
    "claude-opus-5-5": { inputTokens: 4_007_510, cacheHitRatio: 0.95, outputTokens: 49_798, speedTps: null, turns: 3 },
  },
};

describe("usageLine: a run's tokens in the task list", () => {
  test("input with its cache share, output and speed", () => {
    expect(usageLine(u).text).toBe("entrada 4.31M (91 % caché) · salida 58.8k · 62 tok/s");
  });

  test("the tooltip splits by model, biggest first, then reasoning and tools", () => {
    const lines = usageLine(u).title.split("\n");
    expect(lines[0]).toBe("claude-opus-5-5: entrada 4.01M (95 % caché) · salida 49.8k · 3 turnos");
    expect(lines[1]).toBe("claude-sonnet-5-5: entrada 300.0k (50 % caché) · salida 9.0k · 80 tok/s · 1 turno");
    expect(lines).toContain("razonamiento 12.0k");
    expect(lines).toContain("35 llamadas a herramientas");
  });

  test("incomplete usage is a floor; frozen data says it has no speed", () => {
    const r = usageLine({ ...u, speedTps: null, usageIncomplete: true, source: "frozen" });
    expect(r.text).toBe("≥ entrada 4.31M (91 % caché) · salida 58.8k");
    expect(r.title).toContain("los totales son un mínimo");
    expect(r.title).toContain("sin velocidad");
  });

  test("no usage, no line", () => {
    expect(usageLine(null)).toBeNull();
    expect(usageLine({ inputTokens: null, byModel: {} })).toBeNull();
  });

  test("both list rows show it", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dir, "../apps/factory-ui/src/components/RunList.jsx"), "utf8");
    expect(src).toContain("<UsageLine usage={run.usage} />");
    expect(src).toContain("<UsageLine usage={head.usage} />");
  });
});
