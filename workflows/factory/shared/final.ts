// The run's report for whoever supervises it (an agent that merges and deploys): what was opened,
// on which commit, what CI said, what was decided, whether it may merge and why it stopped.
// Written by the factory only, on every way out, and never rewritten afterwards: what happens to
// the PR later goes to outcomes.jsonl (shared/outcomes.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { matchGlob } from "./glob.ts";
import { getRunDir, scopedArtifactPath, writeArtifact } from "./telemetry.ts";

export const FINAL_SCHEMA_VERSION = 2;

function readRunJson(rootRunId, relPath) {
  try {
    const dir = getRunDir(rootRunId);
    const p = dir ? join(dir, relPath) : null;
    return p && existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

const readArtifactJson = (rootRunId, relPath) => readRunJson(rootRunId, join("artifacts", relPath));

// Which approval rules the real diff hits, with the paths that hit each one.
export function approvalsFor(rules, changedPaths) {
  const out = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    const paths = (changedPaths || []).filter((p) => (r.match || []).some((pat) => matchGlob(pat, p)));
    if (paths.length) out.push({ motivo: r.reason || "regla de la política", rutas: paths });
  }
  return out;
}

// Why the supervisor may not merge yet. Empty means it may.
export function mergeBlockers({ estado, approvals }) {
  const out = [];
  if (estado === "pr_ready") out.push("el repo no corre CI en este PR: revisarlo a mano");
  else if (estado !== "ci_passed") out.push(`la factory no terminó en CI verde (${estado})`);
  for (const a of approvals) out.push(`requiere aprobación humana: ${a.motivo} (${a.rutas.slice(0, 5).join(", ")}${a.rutas.length > 5 ? ", …" : ""})`);
  return out;
}

export function buildFinalReport({ rootRunId, iteration = 1, estado, stopStage = null, stopReason = null, preflight = null, checkout = null, validation = null, pr = null, ci = null, diff = null, manifest = null, completedAt = null }) {
  const politica = preflight?.politica || null;
  const decisiones = (preflight?.revision?.decisiones || []).map((d) => ({
    id: d.id,
    pregunta: d.pregunta || null,
    respuesta: d.respuesta,
    propia: Boolean(d.personalizada),
    nota: d.nota || null,
  }));
  const publish = validation?.publish || pr;
  const ciResult = validation?.ci || ci;
  const changedPaths = validation?.diff?.changedPaths || diff?.changedPaths || [];
  const approvals = approvalsFor(politica?.approvalRules, changedPaths);
  const blockers = mergeBlockers({ estado, approvals });
  const checksOk = validation?.checks?.ok ?? null;
  return {
    schemaVersion: FINAL_SCHEMA_VERSION,
    rootRunId,
    iteration,
    ticketId: politica?.taskId || null,
    completedAt,
    estado,
    listoParaMerge: blockers.length === 0,
    bloqueosMerge: blockers,
    requiereAprobacionHumana: approvals.length > 0,
    motivosAprobacion: approvals,
    stopStage,
    stopReason,
    riesgo: politica?.riskLevel ?? null,
    worker: politica?.worker ? { instanceId: politica.worker.instanceId, model: politica.worker.model } : null,
    factory: manifest
      ? { commit: manifest.factoryCommit || null, workflowHash: manifest.workflowHash || null, policyHash: manifest.policyHash || null }
      : null,
    baseBranch: checkout?.baseBranch || politica?.baseBranch || null,
    baseSha: checkout?.baseSha || null,
    worktreePath: checkout?.path || null,
    changedPaths,
    pr: publish
      ? { number: publish.prNumber, url: publish.prUrl, draft: publish.draft, branch: publish.branch, commitSha: publish.commitSha, title: publish.title }
      : null,
    ci: ciResult
      ? { verdict: ciResult.verdict, commitSha: ciResult.commitSha, failing: ciResult.failing, missing: ciResult.missing, required: ciResult.required }
      : null,
    // Deterministic signals for measuring the factory later (no judge needed).
    senales: {
      planCorregido: preflight ? Boolean(preflight.planCorregido) : null,
      revisionHumana: preflight ? Boolean(preflight.revision) : null,
      bloqueantes: preflight ? (preflight.validacion?.bloqueantes || []).length : null,
      respuestasPropias: decisiones.filter((d) => d.propia).length,
      checksLocalesOk: checksOk,
      ciVeredicto: ciResult?.verdict ?? null,
      ciRondas: ciResult?.rounds ?? null,
      ciVerdeALaPrimera: ciResult ? iteration === 1 && ciResult.verdict === "passing" : null,
    },
    decisiones,
    avisos: validation?.avisos || [],
  };
}

// On a stop the child's result is gone: read what draft-pr and wait-ci left on disk. A replay that
// reaches the same exit keeps the first completedAt, so the report does not drift.
export function writeFinalReport(args) {
  const iteration = args.iteration ?? 1;
  const read = (name) => readArtifactJson(args.rootRunId, scopedArtifactPath(name, { iteration }));
  const previous = read("final.json");
  const report = buildFinalReport({
    ...args,
    pr: args.pr ?? read("pr.json"),
    ci: args.ci ?? read("ci.json"),
    diff: args.diff ?? read("diff.json"),
    checkout: args.checkout ?? read("checkout.json"),
    manifest: args.manifest ?? readRunJson(args.rootRunId, "manifest.json"),
    completedAt: previous?.completedAt || new Date().toISOString(),
  });
  writeArtifact(args.rootRunId, scopedArtifactPath("final.json", { iteration }), report);
  return report;
}
