import { describe, expect, test } from "bun:test";
import { turnRows, fmtPct, fmtContext, providerLabel, findStep, mergeStepMetrics, stepUsageStatus } from "../apps/factory-ui/src/lib/format.js";

const turn = (over: any = {}) => ({
  ordinal: 1, provider: "antigravity", model: "gemini-helium-high", modelOptions: "thought_level high", status: "completed",
  startedAt: "2026-12-20T19:00:00Z", durationMs: 107406, usageStatus: "complete",
  inputTokens: 1239073, cachedInputTokens: 1121121, outputTokens: 18033, cacheHitRatio: 1121121 / 1239073,
  contextUsed: 114775, contextMax: 1048576, toolCalls: 60, toolMs: 5588, speedTps: null, speedMethod: null, ...over,
});

describe("turn metrics in the UI", () => {
  test("turn rows show dashes where the provider recorded nothing", () => {
    const [ag] = turnRows({ turnsDetail: [turn({ usageStatus: "unavailable", inputTokens: null, cachedInputTokens: null, outputTokens: null, cacheHitRatio: null })] });
    expect([ag.input, ag.output, ag.cache, ag.cost]).toEqual(["—", "—", "—", "sin dato"]);
    expect(ag.noUsage).toBe(true);
    expect(ag.who).toBe("Antigravity · gemini-helium-high");
    const [oc] = turnRows({ turnsDetail: [turn({ provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" })] });
    expect(oc.who).toBe("OpenCode · deepseek-v4.1-flash");
  });
  test("small formatters", () => {
    expect(fmtPct(null)).toBeNull();
    expect(fmtPct(0.905)).toBe("91 %");
    expect(fmtContext(null, 10)).toBeNull();
    expect(fmtContext(5, 0)).toBeNull();
    expect(providerLabel("claudeAgent")).toBe("Claude");
  });
});

describe("advisor metrics (one step per blocker, shown as one)", () => {
  const stepOf = (name: string, turns: any[]) => ({
    name, kind: "agent", status: "completed", startedAt: "2026-12-20T19:00:00Z", endedAt: "2026-12-20T19:01:00Z",
    metrics: mergeStepMetrics([{ label: null, metrics: { turnsDetail: turns } }]),
  });
  const noUsage = { usageStatus: "unavailable", inputTokens: null, cachedInputTokens: null, outputTokens: null, cacheHitRatio: null };

  test("an advisor without recorded usage is not shown as 0 tokens", () => {
    const run = { steps: [stepOf("advise-blocker-1-B1", [turn({ ...noUsage, providerTurnId: "t1" })]), { name: "advise-blockers", kind: "agent", status: "completed" }] };
    const m = findStep(run, "advise-blockers").metrics;
    expect(m.inputTokens).toBeNull();
    expect(m.usageStatus).toBe("unavailable");
  });
  test("two advisors keep provider, cache, context and every turn, each labelled with its blocker", () => {
    const run = { steps: [
      stepOf("advise-blocker-1-B1", [turn({ providerTurnId: "t1", contextUsed: 50000 })]),
      stepOf("advise-blocker-2-B2", [turn({ ...noUsage, providerTurnId: "t2", contextUsed: 90000 })]),
    ] };
    const m = findStep(run, "advise-blockers").metrics;
    expect(m.providers).toEqual(["antigravity"]);
    expect(m.usageStatus).toBe("partial");
    expect(m.inputTokens).toBe(1239073);
    expect(m.cacheHitRatio).toBeCloseTo(1121121 / 1239073);
    expect(m.usedTokens).toBe(90000);
    const rows = turnRows(m);
    expect(rows.map((r) => r.part)).toEqual(["duda 1", "duda 2"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
  test("row keys stay unique when two turns share ordinal and start", () => {
    const rows = turnRows({ turnsDetail: [turn(), turn()] });
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });
  test("a running turn is pending, not unregistered", () => {
    expect(stepUsageStatus([{ usageStatus: "pending", inputTokens: null }])).toBe("pending");
    expect(stepUsageStatus([{ usageStatus: "complete", inputTokens: 5 }, { usageStatus: "pending", inputTokens: null }])).toBe("complete");
    expect(stepUsageStatus([{ usageStatus: "unavailable", inputTokens: null }])).toBe("unavailable");
    expect(stepUsageStatus([{ usageStatus: "complete", inputTokens: 5 }, { usageStatus: "unavailable", inputTokens: null }])).toBe("partial");
  });
});
