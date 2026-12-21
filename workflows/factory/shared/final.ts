// The run's report for whoever supervises it (an agent that merges and deploys): what was opened,
// on which commit, what CI said, what was decided and why it stopped. Written on every way out of
// the factory, so a stopped run still says which PR and which checks.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRunDir, scopedArtifactPath, writeArtifact } from "./telemetry.ts";

export const FINAL_SCHEMA_VERSION = 1;

function readArtifactJson(rootRunId, relPath) {
  try {
    const dir = getRunDir(rootRunId);
    const p = dir ? join(dir, "artifacts", relPath) : null;
    return p && existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  } catch {
    return null;
  }
}

export function buildFinalReport({ rootRunId, iteration = 1, estado, stopStage = null, stopReason = null, preflight = null, checkout = null, validation = null, pr = null, ci = null, diff = null }) {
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
  return {
    schemaVersion: FINAL_SCHEMA_VERSION,
    rootRunId,
    iteration,
    estado,
    listoParaMerge: estado === "ci_passed",
    stopStage,
    stopReason,
    riesgo: politica?.riskLevel ?? null,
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
    decisiones,
    avisos: validation?.avisos || [],
  };
}

// On a stop the child's result is gone: read what draft-pr and wait-ci left on disk.
export function writeFinalReport(args) {
  const iteration = args.iteration ?? 1;
  const read = (name) => readArtifactJson(args.rootRunId, scopedArtifactPath(name, { iteration }));
  const report = buildFinalReport({
    ...args,
    pr: args.pr ?? read("pr.json"),
    ci: args.ci ?? read("ci.json"),
    diff: args.diff ?? read("diff.json"),
    checkout: args.checkout ?? read("checkout.json"),
  });
  writeArtifact(args.rootRunId, scopedArtifactPath("final.json", { iteration }), report);
  return report;
}
