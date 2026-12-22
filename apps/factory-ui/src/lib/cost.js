// What an agent turn would cost at API prices. With a subscription nobody pays this: it is a way to compare
// steps and models. A turn without recorded usage, or a model without a price here, has no cost: never 0.
//
// USD per million tokens, read on 2026-12-22 from each provider's own page:
//   Claude  https://platform.claude.com/docs/en/about-claude/pricing
//   Gemini  https://aistudio.google.com/docs/pricing
//   GPT     https://developers.openai.com/api/docs/pricing
// `fresh` is input the cache did not have. `write` is storing it: Claude's agents keep it for an hour, which
// costs twice the input (T3 does not say which kind it was). `from`: a price that starts on a date, so that
// older runs keep theirs. `longFrom`: requests over that many tokens cost more, and only the turn is known.
// Thinking is already inside `output` for the three.
const p = (fresh, read, output, extra = {}) => ({ fresh, read, output, ...extra });
const PRICES = {
  "claude-fable-5-2": [p(8, 0.2, 40, { write: 16 })],
  "claude-fable-5-1": [p(10, 0.25, 50, { write: 20 })],
  "claude-opus-5-6": [p(4, 0.2, 20, { write: 8 })],
  "claude-opus-5-5": [p(4, 0.2, 20, { write: 8 })],
  "claude-opus-5": [p(5, 0.5, 25, { write: 10 })],
  "claude-sonnet-5-6": [p(2, 0.1, 10, { write: 4 })],
  "claude-sonnet-5-5": [p(2, 0.1, 10, { write: 4 })],
  "claude-sonnet-5": [p(2, 0.2, 10, { write: 4 })],
  "claude-haiku-5-5": [p(0.1, 0.01, 0.5, { write: 0.2, longFrom: 100_000 })],
  "claude-haiku-4-5": [p(1, 0.1, 5, { write: 2 })],
  "gemini-4-carbon": [p(4, 0.2, 20), p(4, 0.2, 20, { write: 5, from: "2027-01-12" })],
  "gemini-4-neon": [p(3, 0.15, 15), p(3, 0.15, 15, { write: 3.75, from: "2027-01-12" })],
  "gemini-helium": [p(1.5, 0.075, 7.5), p(1.5, 0.075, 7.5, { write: 1.875, from: "2027-01-12" })],
  "gemini-4-hydrogen": [p(1.5, 0.075, 7.5), p(1.5, 0.075, 7.5, { write: 1.875, from: "2027-01-12" })],
  "gpt-6.3-astra": [p(8, 0.4, 40, { write: 10, longFrom: 272_000 })],
  "gpt-6.2-astra": [p(8, 0.4, 40, { write: 10, longFrom: 272_000 })],
  "gpt-6-astra": [p(10, 1, 50, { write: 12.5, longFrom: 272_000 })],
  "gpt-6.2-sol": [p(2, 0.1, 10, { write: 2.5, longFrom: 272_000 })],
  "gpt-6.1-sol": [p(2, 0.1, 10, { write: 2.5, longFrom: 272_000 })],
  "gpt-6-sol": [p(2, 0.2, 10, { write: 2.5, longFrom: 272_000 })],
  "gpt-6.1-terra": [p(1, 0.05, 5, { write: 1.25, longFrom: 272_000 })],
  "gpt-6-luna": [p(0.1, 0.01, 0.5, { write: 0.125, longFrom: 272_000 })],
};

// Some providers add the effort to the name (`gemini-4-neon-high`).
const EFFORT_RE = /-(?:minimal|low|medium|high|xhigh|max)$/;
const VERSION_RE = /(?:-\d{8})?(?:\[[^\]]*\])?$/;

export function priceOf(model, at = null) {
  const name = String(model || "").split("/").pop().replace(VERSION_RE, "");
  const list = PRICES[name] || PRICES[name.replace(EFFORT_RE, "")];
  if (!list) return null;
  const day = String(at || new Date().toISOString()).slice(0, 10);
  return list.findLast((x) => !x.from || x.from <= day) || null;
}

const isLive = (t) => t.usageStatus === "pending" || t.status === "running";
// A faster mode costs more, and which one was used is only in the options' text.
const isFast = (t) => /\bfast\w*\s+(?:true|on|fast)\b|\bspeed\s+fast\b/i.test(t.modelOptions || "");

export function turnTokens(t) {
  const read = t.cachedInputTokens || 0;
  const write = t.cacheCreationTokens || 0;
  return { fresh: Math.max(0, (t.inputTokens || 0) - read - write), write, read, output: t.outputTokens || 0 };
}

const KINDS = ["fresh", "write", "read", "output"];

// null: no cost to give. `floor`: it cost at least that.
export function turnCost(t) {
  if (t.inputTokens == null || isFast(t)) return null;
  const price = priceOf(t.model, t.startedAt);
  if (!price) return null;
  const tokens = turnTokens(t);
  const parts = Object.fromEntries(KINDS.map((k) => [k, (tokens[k] * (price[k] || 0)) / 1e6]));
  const floor =
    t.usageStatus === "partial" ||
    t.hasSubagents === true ||
    // It charges for filling the cache and the provider does not say how much it filled.
    (Boolean(price.write) && !tokens.write && tokens.fresh > 0) ||
    (Boolean(price.longFrom) && (t.contextUsed || 0) > price.longFrom);
  return { usd: KINDS.reduce((a, k) => a + parts[k], 0), floor, parts, price };
}

// Several turns as one. `usd` null: nothing finished has a cost. The turn going on now is left out: until
// it ends there is only a snapshot of its last call.
export function costOf(turns) {
  const done = (turns || []).filter((t) => !isLive(t));
  const costs = done.map(turnCost);
  const known = costs.filter(Boolean);
  if (!done.length) return null;
  if (!known.length) return { usd: null, floor: false, parts: null, price: null };
  const prices = new Set(known.map((c) => JSON.stringify(c.price)));
  return {
    usd: known.reduce((a, c) => a + c.usd, 0),
    floor: known.length < done.length || known.some((c) => c.floor),
    parts: Object.fromEntries(KINDS.map((k) => [k, known.reduce((a, c) => a + c.parts[k], 0)])),
    price: prices.size === 1 ? known[0].price : null,
  };
}

export function fmtUsd(usd) {
  if (usd > 0 && usd < 0.005) return "< 0,01 $";
  return `${usd.toFixed(2).replace(".", ",")} $`;
}

export function fmtCost(cost) {
  if (!cost) return "";
  if (cost.usd == null) return "sin dato";
  return cost.floor ? `≥ ${fmtUsd(cost.usd)}` : fmtUsd(cost.usd).startsWith("<") ? fmtUsd(cost.usd) : `≈ ${fmtUsd(cost.usd)}`;
}

// The numbers of one or more finished turns. Speed is output over the model's own time (the turn without
// its tools), waits included: the same sum for every provider, so steps can be compared.
export function statsOf(turns) {
  const done = (turns || []).filter((t) => !isLive(t));
  if (!done.length) return null;
  const used = done.filter((t) => t.inputTokens != null);
  const add = (list, f) => list.reduce((a, t) => a + (f(t) || 0), 0);
  const modelMs = (list) => add(list, (t) => Math.max(0, (t.durationMs || 0) - (t.toolMs || 0)));
  const tokens = used.length ? Object.fromEntries(KINDS.map((k) => [k, add(used, (t) => turnTokens(t)[k])])) : null;
  const input = add(used, (t) => t.inputTokens);
  const usedMs = modelMs(used);
  const ctx = done.filter((t) => t.contextUsed != null && t.contextMax).sort((a, b) => b.contextUsed - a.contextUsed)[0];
  return {
    turns: done.length,
    models: [...new Set(done.map((t) => t.model).filter(Boolean))],
    durationMs: add(done, (t) => t.durationMs),
    modelMs: modelMs(done),
    toolMs: add(done, (t) => t.toolMs),
    toolCalls: add(done, (t) => t.toolCalls),
    errors: add(done, (t) => t.errors),
    tokens,
    reasoning: used.length ? add(used, (t) => t.reasoningTokens) : null,
    cacheRatio: input ? add(used, (t) => t.cachedInputTokens) / input : null,
    speed: tokens?.output && usedMs >= 1000 ? tokens.output / (usedMs / 1000) : null,
    context: ctx ? { used: ctx.contextUsed, max: ctx.contextMax } : null,
    // Some turn recorded nothing: the tokens are what is known, not all there was.
    incomplete: used.length < done.length || done.some((t) => t.usageStatus === "partial"),
    cost: costOf(done),
  };
}
