// What a run used, read at its close from the metrics it froze, so that T3 has it too: its own data has neither tokens
// nor cost. An extra: whatever goes wrong, there is no number, never a wrong one and never a stopped run.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getRunDir } from "./telemetry.ts";
import { getRunsRoot } from "./paths.ts";

// The page's own sums, from the checkout this module comes from: the same run never shows two costs.
export function costModulePath(moduleUrl = import.meta.url) {
  try {
    return join(dirname(realpathSync(fileURLToPath(moduleUrl))), "..", "..", "..", "apps", "factory-ui", "src", "lib", "cost.js");
  } catch {
    return null;
  }
}

const everyNumber = (v) => (typeof v === "number" ? Number.isFinite(v) : v === null || typeof v !== "object" || Object.values(v).every(everyNumber));

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

export async function runUsage(rootRunId, { runsRoot = getRunsRoot(), costModule = costModulePath() } = {}) {
  try {
    const metrics = readJson(join(getRunDir(rootRunId, runsRoot), "artifacts", "metrics.json"));
    if (!costModule || !existsSync(costModule)) return null;
    const { setPrices, statsOf } = await import(pathToFileURL(costModule).href);
    const { turnsOf } = await import(pathToFileURL(join(dirname(costModule), "format.js")).href);
    // An agent whose turns T3 dropped still ran: it counts as one that told nothing, as in the page.
    const turns = (metrics?.steps || []).flatMap((s) => turnsOf({ ...s, hasThread: Boolean(s?.threadId), durationMs: Date.parse(s?.endedAt) - Date.parse(s?.startedAt) || null }));
    if (!turns.length) return null;
    setPrices(readJson(join(runsRoot, "prices.json"))?.models);
    const s = statsOf(turns);
    if (!s) return null;
    const used = {
      turnos: s.turns,
      modelos: s.models,
      agentesMs: s.durationMs,
      // `entrada` is all of it, with what came out of the cache.
      tokens: s.tokens ? { entrada: s.tokens.fresh + s.tokens.write + s.tokens.read, deCache: s.tokens.read, salida: s.tokens.output } : null,
      // Some turn told nothing of what it used: these are the least.
      incompleto: s.incomplete,
      coste: s.cost?.usd == null ? null : { usd: Math.round(s.cost.usd * 10000) / 10000, minimo: s.cost.floor },
    };
    // A damaged price gives no number, and T3 would refuse it as the result of a step.
    return everyNumber(used) ? used : null;
  } catch {
    return null;
  }
}

export const makeUsageSchema = (Schema) =>
  Schema.NullOr(
    Schema.Struct({
      turnos: Schema.Number,
      modelos: Schema.Array(Schema.String),
      agentesMs: Schema.Number,
      tokens: Schema.NullOr(Schema.Struct({ entrada: Schema.Number, deCache: Schema.Number, salida: Schema.Number })),
      incompleto: Schema.Boolean,
      coste: Schema.NullOr(Schema.Struct({ usd: Schema.Number, minimo: Schema.Boolean })),
    }),
  );
