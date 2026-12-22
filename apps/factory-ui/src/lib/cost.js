// What an agent turn would cost at API prices. With a subscription nobody pays this: it is a way to compare
// steps and models. A turn without recorded usage, or a model without a price, has no cost: never 0.
//
// The prices are OpenRouter's, in USD per million tokens, with the day each one starts (server: prices.py).
// `fresh` is input the cache did not have, `write` storing it. Claude's agents keep it for an hour, which costs
// more than the five minutes of `write` (T3 does not say which it was). Thinking is already inside `output`.
let prices = new Map();
const key = (name) => name.toLowerCase().replaceAll(".", "-");

// By its own name, and also with dashes for dots, as providers write it, unless two models would share that one.
export function setPrices(models) {
  const good = Object.entries(models || {}).filter(([, list]) => Array.isArray(list) && list.length);
  prices = new Map();
  for (const [name, list] of good) prices.set(key(name), prices.has(key(name)) ? null : list);
  for (const [name, list] of good) prices.set(name.toLowerCase(), list);
}

// Some providers add the effort to the name (`gemini-4-neon-high`), a date or a mode.
const EFFORT_RE = /-(?:minimal|low|medium|high|xhigh|max)$/;
const VERSION_RE = /(?:-\d{8})?(?:\[[^\]]*\])?$/;

export function priceOf(model, at = null) {
  const name = String(model || "").split("/").pop().replace(VERSION_RE, "");
  if (!name) return null;
  const list = [name, name.replace(EFFORT_RE, "")].flatMap((n) => [prices.get(n.toLowerCase()), prices.get(key(n))]).find(Boolean);
  if (!list) return null;
  const day = String(at || new Date().toISOString()).slice(0, 10);
  const p = list.findLast((x) => !x.from || x.from <= day);
  // Cache reads without a price of their own are charged as any other input.
  return p ? { fresh: p.fresh, read: p.read ?? p.fresh, output: p.output, write: p.write1h ?? p.write, longFrom: p.longFrom, varies: p.varies } : null;
}

const isLive = (t) => t.usageStatus === "pending" || t.status === "running";
// A faster mode costs more, and which one was used is only in the options' text.
const isFast = (t) => /\bfast\w*\s+(?:true|on|fast)\b|\bspeed\s+fast\b/i.test(t.modelOptions || "");

export function turnTokens(t) {
  const read = t.cachedInputTokens || 0;
  const write = t.cacheCreationTokens || 0;
  return { fresh: Math.max(0, (t.inputTokens || 0) - read - write), write, read, output: t.outputTokens || 0 };
}

// Zeros under "unavailable" are not a count.
const hasUsage = (t) => t.inputTokens != null && t.usageStatus !== "unavailable";

const KINDS = ["fresh", "write", "read", "output"];

// null: no cost to give. `floor`: it cost at least that.
export function turnCost(t) {
  if (!hasUsage(t) || isFast(t)) return null;
  const price = priceOf(t.model, t.startedAt);
  if (!price) return null;
  const tokens = turnTokens(t);
  // A kind of token without a price is not free: it is not known.
  const unpriced = KINDS.filter((k) => tokens[k] > 0 && price[k] == null);
  if (unpriced.length && KINDS.every((k) => !tokens[k] || price[k] == null)) return null;
  const parts = Object.fromEntries(KINDS.map((k) => [k, (tokens[k] * (price[k] || 0)) / 1e6]));
  const floor =
    t.usageStatus === "partial" ||
    t.hasSubagents === true ||
    unpriced.length > 0 ||
    // It charges for filling the cache and the provider does not say how much it filled.
    (Boolean(price.write) && !tokens.write && tokens.fresh > 0) ||
    // Long requests, or some hours, cost more: only the turn is known.
    Boolean(price.varies) ||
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
    // One price for the table only when it explains all of it.
    price: prices.size === 1 && known.length === done.length ? known[0].price : null,
  };
}

export function fmtUsd(usd) {
  if (usd > 0 && usd < 0.005) return "< 0,01 $";
  return `${usd.toFixed(2).replace(".", ",")} $`;
}

export function fmtCost(cost) {
  if (!cost) return "";
  if (cost.usd == null) return "sin dato";
  if (cost.floor) {
    // Down, never up: it is the least it cost.
    const digits = cost.usd < 0.01 ? 1000 : 100;
    const least = Math.floor(cost.usd * digits + 1e-6) / digits;
    return least > 0 ? `≥ ${least.toFixed(digits === 1000 ? 3 : 2).replace(".", ",")} $` : "> 0 $";
  }
  return fmtUsd(cost.usd).startsWith("<") ? fmtUsd(cost.usd) : `≈ ${fmtUsd(cost.usd)}`;
}

// The numbers of one or more finished turns. Speed is output over the model's own time (the turn without
// its tools), waits included: the same sum for every provider, so steps can be compared.
export function statsOf(turns) {
  const done = (turns || []).filter((t) => !isLive(t));
  if (!done.length) return null;
  const used = done.filter(hasUsage);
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
