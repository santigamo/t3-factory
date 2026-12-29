// The run's report for whoever supervises it (an agent that merges and deploys): what was opened,
// on which commit, what CI said, what was decided, whether it may merge and why it stopped.
// Written by the factory only, on every way out, and never rewritten afterwards: what happens to
// the PR later goes to outcomes.jsonl (shared/outcomes.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { changedSince } from "./git.ts";
import { matchGuard, normalizeRelPath } from "./glob.ts";
import { getRunDir, scopedArtifactPath, writeArtifact } from "./telemetry.ts";

export const FINAL_SCHEMA_VERSION = 2;

export function readRunJson(rootRunId, relPath) {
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
    const paths = (changedPaths || []).filter((p) => (r.match || []).some((pat) => matchGuard(pat, p)));
    if (paths.length) out.push({ motivo: r.reason || "regla de la política", rutas: paths });
  }
  return out;
}

// Why the supervisor may not merge yet. Empty means it may. Fail-closed: anything the report cannot
// vouch for (no PR, no green reading, a policy from before approval rules existed) blocks.
// "2 nuevos, 1 que la vuelta no arregló": after a round back, a new failure is not one it could not fix.
function deVuelta(list) {
  const n = (k) => list.filter((h) => h.enVuelta === k).length;
  const parts = [
    n("nuevo") && `${n("nuevo")} de la segunda pasada`,
    n("sin_arreglar") && `${n("sin_arreglar")} que la vuelta no arregló`,
    n("sin_enviar") && `${n("sin_enviar")} sin enviar a arreglar`,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

export function mergeBlockers({ estado, approvals, politica = null, pr = null, ci = null, changedPaths = null, diffOk = null, inspeccion = null }) {
  const out = [];
  // The repo asked for a review (policy `review`): without a complete one of the published commit, no merge.
  if (politica?.inspeccion && (estado === "ci_passed" || estado === "pr_ready")) {
    if (!inspeccion) out.push("la inspección no llegó a hacerse");
    else {
      const before = out.length;
      if (!inspeccion.commitSha || inspeccion.commitSha !== pr?.commitSha) out.push("la inspección no es del commit publicado");
      if (inspeccion.veredicto === "incompleta") {
        // One on trial never leaves it incomplete.
        const cuentan = inspeccion.asientos.filter((a) => !a.aPrueba);
        const fallidos = cuentan.filter((a) => !a.ok).map((a) => a.id);
        out.push(`inspección incompleta (${[fallidos.length ? `sin respuesta: ${fallidos.join(", ")}` : "", ...cuentan.filter((a) => a.sinRevisar?.length).map((a) => `${a.id} no leyó ${a.sinRevisar.slice(0, 3).join(", ")}`), inspeccion.arbolIntacto ? "" : "el worktree cambió mientras se revisaba"].filter(Boolean).join("; ")})`);
      }
      if (inspeccion.confirmados.length) out.push(`inspección: ${inspeccion.confirmados.length} hallazgos graves confirmados${deVuelta(inspeccion.confirmados)}`);
      if (inspeccion.sinComprobar.length) out.push(`inspección: ${inspeccion.sinComprobar.length} hallazgos graves sin comprobar${deVuelta(inspeccion.sinComprobar)}`);
      // Fail-closed: only an explicit clean verdict passes.
      if (out.length === before && inspeccion.veredicto !== "limpia") out.push(`la inspección no salió limpia (${inspeccion.veredicto || "sin veredicto"})`);
    }
  }
  if (estado === "pr_ready") out.push("el repo no corre CI en este PR: revisarlo a mano");
  else if (estado !== "ci_passed") out.push(`la factory no terminó en CI verde (${estado})`);
  else {
    if (!pr?.number || !pr?.commitSha) out.push("sin PR ni commit publicados en el informe");
    if (ci?.verdict !== "passing") out.push(`sin lectura de CI en verde (${ci?.verdict ?? "ninguna"})`);
    else if (!ci?.commitSha || ci.commitSha !== pr?.commitSha) out.push("la lectura de CI no es del commit publicado");
    // Approval rules can only be checked against a verified diff of clean relative paths.
    if (!Array.isArray(changedPaths) || changedPaths.length === 0 || diffOk !== true) {
      out.push("sin diff verificado: no se pueden comprobar las aprobaciones");
    } else if (!changedPaths.every((p) => normalizeRelPath(p).ok && normalizeRelPath(p).path === p)) {
      out.push("el diff trae rutas no normalizadas: no se pueden comprobar las aprobaciones");
    }
    if (!Array.isArray(politica?.approvalRules)) out.push("la política de este run no evaluó las aprobaciones humanas (run anterior al contrato)");
  }
  for (const a of approvals) out.push(`requiere aprobación humana: ${a.motivo} (${a.rutas.slice(0, 5).join(", ")}${a.rutas.length > 5 ? ", …" : ""})`);
  return out;
}

export function buildFinalReport({ rootRunId, iteration = 1, estado, stopStage = null, stopReason = null, preflight = null, checkout = null, validation = null, pr = null, ci = null, diff = null, checks = null, manifest = null, completedAt = null, arregloChecks = null, inspeccion = null, vuelta = null, limpieza = null, proteccion = null, entrega = null, sinSubir = null }) {
  const politica = preflight?.politica || null;
  const sinPlan = Boolean(preflight?.fueraDeAlcance);
  const decisiones = (preflight?.revision?.decisiones || []).map((d) => ({
    id: d.id,
    pregunta: d.pregunta || null,
    respuesta: d.respuesta,
    propia: Boolean(d.personalizada),
    nota: d.nota || null,
    ...(d.alLanzar ? { alLanzar: true } : {}),
  }));
  const publish = validation?.publish || pr;
  const ciResult = validation?.ci || ci;
  const diffResult = validation?.diff || diff;
  const changedPaths = Array.isArray(diffResult?.changedPaths) ? diffResult.changedPaths : [];
  const approvals = approvalsFor(politica?.approvalRules, changedPaths);
  const blockers = mergeBlockers({
    estado,
    approvals,
    politica,
    pr: publish ? { number: publish.prNumber, commitSha: publish.commitSha } : null,
    ci: ciResult,
    changedPaths: Array.isArray(diffResult?.changedPaths) ? diffResult.changedPaths : null,
    diffOk: typeof diffResult?.ok === "boolean" ? diffResult.ok : null,
    inspeccion,
  });
  if (sinSubir) blockers.push(sinSubirTexto(sinSubir));
  const noAbiertas = vuelta?.noAbre || [];
  const checksOk = (validation?.checks || checks)?.ok ?? null;
  const startedAt = manifest?.startedAt || null;
  const durationMs = startedAt && completedAt ? Date.parse(completedAt) - Date.parse(startedAt) : null;
  return {
    schemaVersion: FINAL_SCHEMA_VERSION,
    rootRunId,
    iteration,
    ticketId: politica?.taskId || null,
    project: manifest?.project || null,
    kind: politica?.kind || manifest?.kind || null,
    startedAt,
    completedAt,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    estado,
    listoParaMerge: blockers.length === 0,
    bloqueosMerge: blockers,
    requiereAprobacionHumana: approvals.length > 0,
    motivosAprobacion: approvals,
    stopStage,
    stopReason,
    // The Tech Lead returned the task (closed reason, what would make it doable, an epic's parts).
    fueraDeAlcance: preflight?.fueraDeAlcance ?? null,
    // A task returned as out of scope has no plan: no risk and no worker to report.
    riesgo: sinPlan ? null : politica?.riskLevel ?? null,
    riesgoSugerido: sinPlan ? null : politica?.riskSuggested ?? null,
    riesgoSuelo: sinPlan ? null : politica?.riskFloor ?? null,
    techLead: preflight?.model || null,
    worker: !sinPlan && politica?.worker ? { instanceId: politica.worker.instanceId, model: politica.worker.model } : null,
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
      // null, not false, for runs from before the field existed.
      planCorregido: typeof preflight?.planCorregido === "boolean" ? preflight.planCorregido : null,
      // Somebody was interrupted: a decision that came with the launch interrupts nobody.
      revisionHumana: preflight ? Boolean(preflight.revision && !preflight.revision.alLanzar) : null,
      bloqueantes: preflight ? (preflight.validacion?.bloqueantes || []).length : null,
      respuestasPropias: decisiones.filter((d) => d.propia).length,
      checksLocalesOk: checksOk,
      // The Taller went back once to fix a check that failed on the change (null: run before this existed).
      arregloChecks: preflight ? Boolean(arregloChecks) : null,
      ampliaciones: preflight ? (politica?.scopeExpansions || []).length : null,
      checksInestables: ((validation?.checks || checks)?.results || []).filter((r) => r.flaky).map((r) => r.command),
      pruebaNegativa: diffResult?.negativeTestStatus ?? null,
      ciVeredicto: ciResult?.verdict ?? null,
      ciRondas: ciResult?.rounds ?? null,
      ciVerdeALaPrimera: ciResult && ciResult.verdict !== "none" ? // A review only sends back what CI had passed.
          (iteration === 1 || Boolean(vuelta)) && ciResult.verdict === "passing" : null,
    },
    decisiones,
    // Files added to the plan during the run: why, and who approved each (juez, asesor or humano).
    ampliaciones: (politica?.scopeExpansions || []).map((e) => ({ path: e.path, motivo: e.motivo, por: e.por, razon: e.razon, nota: e.nota || null })),
    // What 04 found on the published commit (review.json has it whole). null: the repo has no `review`.
    inspeccion: inspeccion
      ? {
          veredicto: inspeccion.veredicto,
          nivel: inspeccion.nivel,
          motivos: inspeccion.motivos,
          commitSha: inspeccion.commitSha,
          asientos: inspeccion.asientos,
          confirmados: inspeccion.confirmados,
          sinComprobar: inspeccion.sinComprobar,
          aceptados: inspeccion.aceptados || [],
          resueltos: inspeccion.resueltos || [],
          rebajados: inspeccion.rebajados,
          menores: inspeccion.menores,
          descartados: inspeccion.descartados,
        }
      : null,
    // The round back to the Taller after 04: "hecha" (this report is about the fixed commit) or "fallida"
    // (it never reached the PR: this report is about the commit that was reviewed). null: there was none.
    vuelta: vuelta ? { estado: vuelta.estado, hallazgos: vuelta.hallazgos, ...(vuelta.opcionales ? { opcionales: vuelta.opcionales } : {}), commitAnterior: vuelta.commitAnterior, motivo: vuelta.motivo || null, ...(vuelta.abre?.length ? { abre: vuelta.abre } : {}) } : null,
    // Work that is only in the worktree: { worktree, archivos, total }. null: everything is on the PR, or there is none.
    sinSubir,
    arregloChecks: arregloChecks
      ? { command: arregloChecks.command, ajeno: arregloChecks.ajeno === true, ...(arregloChecks.tocoWorktree ? { tocoWorktree: true } : {}) }
      : null,
    // Where the work left the plan, as the Taller tells it (null: it stopped before, or an older run).
    desvios: entrega?.desvios ?? null,
    // What the Taller says it ran, all its passes together (the checks of Pruebas are the factory's own).
    pruebasEjecutadas: entrega?.pruebas ?? null,
    // What the advisor settled without asking anyone: another PR on the same files.
    decisionesAsesor: preflight?.decisionesAsesor || [],
    // The cleanup before the checks (null: the policy has none or the run stopped before it).
    limpieza: limpieza ? { estado: limpieza.estado, motivo: limpieza.motivo ?? null, archivos: limpieza.archivos || [], resumen: limpieza.resumen ?? null } : null,
    // What the tests of the change protect of it, undone part by part (null: the policy or the plan did not ask).
    proteccion: proteccion ?? null,
    avisos: [...(validation?.avisos || []), ...(entrega?.avisos || []), ...(publish?.aviso ? [publish.aviso] : []), ...(noAbiertas.length ? [`No se abrieron estas rutas de la respuesta, porque no nombran nada del repo: ${noAbiertas.join(", ")}`] : [])],
  };
}

// What is in the worktree and not in `ref` (the commit on the PR, or where the branch started). Not being able to
// look is said, never taken for nothing left.
const LISTED = 30;
export function unpublishedWork(worktree, ref) {
  if (!worktree || !ref) return null;
  try {
    const todos = changedSince(worktree, ref);
    return todos.length ? { worktree, archivos: todos.slice(0, LISTED), total: todos.length } : null;
  } catch {
    return { worktree, archivos: [], total: null };
  }
}
export function sinSubirTexto({ worktree, archivos, total }) {
  if (total === null) return `no se pudo mirar si queda trabajo sin subir en ${worktree}`;
  return `${total === 1 ? "queda 1 archivo" : `quedan ${total} archivos`} sin subir al PR en ${worktree}: ${archivos.slice(0, 5).join(", ")}${total > 5 ? "…" : ""}`;
}

// Did this round get as far as a commit on the PR?
export function wasPublished(rootRunId, iteration) {
  return Boolean(readArtifactJson(rootRunId, scopedArtifactPath("pr.json", { iteration }))?.commitSha);
}

// On a stop the child's result is gone: read what checks, draft-pr and wait-ci left on disk. A replay
// that reaches the same exit keeps the first completedAt, so the report does not drift; a different
// exit is a different report.
export function writeFinalReport(args) {
  const iteration = args.iteration ?? 1;
  const read = (name) => readArtifactJson(args.rootRunId, scopedArtifactPath(name, { iteration }));
  const previous = read("final.json");
  const sameExit = previous && previous.estado === args.estado && (previous.stopStage ?? null) === (args.stopStage ?? null);
  // The plan may have been widened after the pre-check returned it.
  const widened = args.preflight ? read("policy-ampliada.json") : null;
  const report = buildFinalReport({
    ...args,
    preflight: widened && !args.preflight.politica?.scopeExpansions ? { ...args.preflight, politica: widened } : args.preflight ?? null,
    pr: args.pr ?? read("pr.json"),
    ci: args.ci ?? read("ci.json"),
    diff: args.diff ?? read("diff.json"),
    checks: args.checks ?? read("checks.json"),
    checkout: args.checkout ?? read("checkout.json"),
    limpieza: args.validation?.limpieza ?? read("limpieza.json") ?? readArtifactJson(args.rootRunId, "limpieza.json"),
    proteccion: args.validation?.proteccion ?? read("proteccion.json"),
    manifest: args.manifest ?? readRunJson(args.rootRunId, "manifest.json"),
    completedAt: (sameExit && previous.completedAt) || new Date().toISOString(),
  });
  writeArtifact(args.rootRunId, scopedArtifactPath("final.json", { iteration }), report);
  // A fix round inside the run: the same report also where everyone looks first, unless another is there.
  if (iteration > 1 && !readArtifactJson(args.rootRunId, "final.json")) writeArtifact(args.rootRunId, "final.json", report);
  return report;
}
