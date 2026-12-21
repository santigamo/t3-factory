// Global index of factory runs: one line per run in <runsRoot>/index.jsonl, rebuilt whole from each
// run's own files (final.json, metrics.json, outcomes.jsonl, manifest.json), so it never drifts from
// them. Meant for later analysis (pandas, DuckDB, jq); the per-run files keep the detail.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linkedFinals, readOutcomes, runFinals, withFileLock } from "./outcomes.ts";
import { getRunDir } from "./telemetry.ts";
import { getRunsRoot } from "./paths.ts";

export const INDEX_SCHEMA_VERSION = 1;

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function indexRow(rootRunId, runsRoot = getRunsRoot()) {
  const dir = getRunDir(rootRunId, runsRoot);
  if (!dir || !existsSync(dir)) return null;
  const manifest = readJson(join(dir, "manifest.json")) || {};
  const finals = runFinals(rootRunId, runsRoot);
  const final = finals.length ? finals.reduce((a, b) => ((b.iteration ?? 0) >= (a.iteration ?? 0) ? b : a)) : null;
  const metrics = readJson(join(dir, "artifacts", "metrics.json"));
  const outcomes = readOutcomes(rootRunId, runsRoot);
  const forge = outcomes.filter((r) => r.kind === "forge");
  const lastForgeOf = (n) => [...forge].reverse().find((r) => r.prNumber === n) || null;
  const linked = linkedFinals(rootRunId, runsRoot);
  // The row's PR: the one the run delivered. If the run stopped (with a PR of its own or not) and the
  // supervisor finished the work by hand, the last PR linked.
  const byHand = linked.length > 0 && (final?.pr?.number == null || final.estado === "stopped");
  const rowPr = byHand ? linked[linked.length - 1].pr : final?.pr?.number != null ? final.pr : null;
  // The row's forge fields are about the row's PR; every PR is in prs.
  const lastForge = rowPr ? lastForgeOf(rowPr.number) : null;
  const linkedNumbers = new Set(linked.map((f) => f.pr.number));
  const prNumbers = [...new Set([...finals.map((f) => f?.pr?.number).filter((n) => n != null), ...linkedNumbers])];
  const decisions = outcomes.filter((r) => r.kind === "decision");
  const lastDecision = decisions.length ? decisions[decisions.length - 1] : null;
  const t = metrics?.totals || null;
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    rootRunId,
    ticketId: final?.ticketId ?? manifest.taskId ?? null,
    project: final?.project ?? manifest.project ?? null,
    kind: final?.kind ?? manifest.kind ?? null,
    startedAt: final?.startedAt ?? manifest.startedAt ?? null,
    completedAt: final?.completedAt ?? null,
    durationMs: final?.durationMs ?? null,
    iterations: finals.length,
    estado: final?.estado ?? null,
    stopStage: final?.stopStage ?? null,
    stopReason: final?.stopReason ?? null,
    fueraDeAlcance: final?.fueraDeAlcance?.motivo ?? null,
    listoParaMerge: final ? final.listoParaMerge === true : null,
    bloqueosMerge: Array.isArray(final?.bloqueosMerge) ? final.bloqueosMerge.length : null,
    requiereAprobacionHumana: final?.requiereAprobacionHumana ?? null,
    riesgo: final?.riesgo ?? manifest.riskLevel ?? null,
    techLead: final?.techLead ?? null,
    worker: final?.worker ?? null,
    factoryCommit: final?.factory?.commit ?? manifest.factoryCommit ?? null,
    changedFiles: Array.isArray(final?.changedPaths) ? final.changedPaths.length : null,
    prNumber: rowPr?.number ?? null,
    prUrl: rowPr?.url ?? null,
    // "supervisor": the run stopped and its PR was finished and opened by hand (outcomes link).
    finishedBy: rowPr ? (byHand ? "supervisor" : "factory") : null,
    vuelta: final?.vuelta?.estado ?? null,
    inspeccion: final?.inspeccion
      ? { veredicto: final.inspeccion.veredicto, nivel: final.inspeccion.nivel, confirmados: final.inspeccion.confirmados.length, sinComprobar: final.inspeccion.sinComprobar.length, menores: final.inspeccion.menores, resueltos: (final.inspeccion.resueltos || []).length, aceptados: (final.inspeccion.aceptados || []).length }
      : null,
    ampliaciones: Array.isArray(final?.ampliaciones) ? final.ampliaciones.length : null,
    ciVerdict: final?.ci?.verdict ?? null,
    ciRounds: final?.ci?.rounds ?? final?.senales?.ciRondas ?? null,
    senales: final?.senales ?? null,
    metricsFrozenAt: metrics?.frozenAt ?? null,
    usageStatus: t?.usageStatus ?? null,
    agentSteps: t?.agentSteps ?? null,
    turns: t?.turns ?? null,
    turnsWithUsage: t?.turnsWithUsage ?? null,
    inputTokens: t?.inputTokens ?? null,
    cachedInputTokens: t?.cachedInputTokens ?? null,
    outputTokens: t?.outputTokens ?? null,
    reasoningTokens: t?.reasoningTokens ?? null,
    toolCalls: t?.toolCalls ?? null,
    agentErrors: t?.errors ?? null,
    turnDurationMs: t?.turnDurationMs ?? null,
    tokensByModel: t?.byModel ?? null,
    forgeDisposition: lastForge?.disposition ?? null,
    forgePrState: lastForge?.prState ?? null,
    forgeObservedAt: lastForge?.observedAt ?? null,
    extraCommitsAfterFactory: lastForge?.extraCommitsAfterFactory ?? null,
    revertedBy: lastForge?.revertedBy ?? null,
    prs: prNumbers.map((n) => {
      const f = lastForgeOf(n);
      return { number: n, disposition: f?.disposition ?? null, revertedBy: f?.revertedBy ?? null, linked: linkedNumbers.has(n) };
    }),
    decisions: decisions.length,
    lastDecision: lastDecision ? { actor: lastDecision.actor, decision: lastDecision.decision, reasonCode: lastDecision.reasonCode ?? null, observedAt: lastDecision.observedAt ?? null } : null,
  };
}

export function buildRunsIndex(runsRoot = getRunsRoot()) {
  if (!existsSync(runsRoot)) return [];
  const rows = [];
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const row = indexRow(entry.name, runsRoot);
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || "")) || a.rootRunId.localeCompare(b.rootRunId));
}

// Read and written under one lock: two processes rebuilding at once cannot leave the older picture.
export function writeRunsIndex(runsRoot = getRunsRoot(), lockOpts = {}) {
  if (!existsSync(runsRoot)) return { path: null, runs: 0 };
  return withFileLock(
    join(runsRoot, "index.lock"),
    () => {
      const rows = buildRunsIndex(runsRoot);
      const path = join(runsRoot, "index.jsonl");
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { mode: 0o600 });
        renameSync(tmp, path);
      } finally {
        rmSync(tmp, { force: true });
      }
      return { path, runs: rows.length };
    },
    lockOpts,
  );
}
