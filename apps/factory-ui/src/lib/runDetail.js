// Pure helpers for the run view (level 2): stages -> steps, each with a status in words
// and a one-line summary, so the collapsed view already says what happened.
import { findStep, liveElapsedMs, shortModelName, uncachedIn } from "./format.js";
import { STAGE_LABEL, stepLabel } from "./runList.js";

// Paused runs retry on their own: still alive (polled, can be stopped), never shown as failed.
const ACTIVE_RUN = new Set(["running", "waiting", "paused"]);

// Child workflow that runs each stage (children[].parentWait / workflow).
const STAGE_OF_CHILD = { "pre-check": "preflight", preflight: "preflight", implementation: "implementation", validation: "validation", review: "review" };

export const STEP_STATUS_WORD = {
  completed: "hecho",
  running: "en curso",
  paused: "en pausa",
  waiting: "te espera",
  failed: "falló",
  pending: "pendiente",
  skipped: "no se ejecutó",
  cancelled: "cancelado",
};

export const STAGE_STATUS_WORD = {
  done: "terminada",
  running: "en curso",
  paused: "en pausa",
  waiting: "te espera",
  failed: "falló",
  pending: "pendiente",
  skipped: "no llegó",
  notneeded: "no se ejecutó",
  queued: "encolada",
  returned: "devuelta",
  cancelled: "cancelada",
};

// Step results sometimes arrive as JSON strings (e.g. checks).
export function parseResult(result) {
  if (typeof result !== "string") return result ?? null;
  const t = result.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return result;
  try {
    return JSON.parse(t);
  } catch {
    return result;
  }
}

export function isRunActive(run) {
  return Boolean(run?.openWaits?.length) || ACTIVE_RUN.has(run?.status);
}

function asObject(result) {
  return result && typeof result === "object" && !Array.isArray(result) ? result : null;
}

function stepStatus(def, live, result, run, ctx) {
  const cancelled = run?.status === "cancelled";
  if (!live) {
    if ((run?.openWaits || []).some((w) => w.name === def.id)) return "waiting";
    return isRunActive(run) ? "pending" : cancelled ? "cancelled" : "skipped";
  }
  const r = asObject(result);
  if (r?.ok === false) {
    // The first lint did its job when its errors went back to the Tech Lead: the second lint decides.
    if (def.id === "verificar-handoff" && ctx.handoffFixAttempted) return "completed";
    return "failed";
  }
  // The plan cannot pass Pruebas: the run stops right after the policy step.
  if (def.id === "aplicar-politica" && r?.viabilidad?.ok === false) return "failed";
  // The worker reports "bloqueado" and the stage stops, while T3 still marks the step completed.
  // "ampliar" is a question about scope, answered by the steps that follow.
  if (def.id.startsWith("implement") && r?.estado && !["implementado", "ampliar"].includes(r.estado)) return "failed";
  if (live.status === "completed") return "completed";
  if (live.status === "running") {
    if (isRunActive(run)) {
      // The human gate waits on you even if the run is paused around it, as in the list.
      if (def.kind === "human") return "waiting";
      if (run?.status === "paused" || ctx.stagePaused) return "paused";
      return "running";
    }
    if (cancelled) return "cancelled";
    // A queued stop left this step open on purpose; the stage reads "encolada", not failed.
    if (run?.status === "stopped" && QUEUED_RE.test(String(ctx.stageDetail || run?.detail || ""))) return "skipped";
    return "failed";
  }
  // T3 marks the open wait (or the running step) as failed when the run is cancelled.
  if (live.status === "cancelled" || cancelled) return "cancelled";
  // A step that failed to pause its run (a check the machine could not run) waits to be resumed.
  // A stage child opened on its own is paused itself (it has no child for the stage).
  const paused = ctx.stagePaused || (run?.status === "paused" && !ctx.stageHasChild);
  if (live.status === "failed" && paused && isRunActive(run)) return "paused";
  if (["failed", "stopped"].includes(live.status)) return "failed";
  return live.status || "pending";
}

export const CI_VERDICT = {
  passing: () => "CI en verde",
  failing: (r) => `CI en rojo: ${(r.failing || []).map((c) => c.name).join(", ")}`,
  pending: () => "esperando a la CI",
  none: () => "el repo no corre CI en este PR",
  timeout: (r) => (r.missing?.length ? `no terminó a tiempo; sin aparecer: ${r.missing.join(", ")}` : "no terminó a tiempo"),
  closed: () => "el PR se cerró mientras esperaba",
  moved: () => "alguien empujó otro commit a la rama",
};

// Same closed list as workflows/factory/shared/out-of-scope.ts (a test keeps them equal).
export const FUERA_DE_ALCANCE_MOTIVOS = {
  ambigua: "petición ambigua",
  epica: "épica sin partir",
  consulta: "solo consulta",
  no_verificable: "no verificable",
  fuera_del_repo: "fuera del repo",
};

const VEREDICTOS = { implementar: "implementar", revisar: "revisar", yaResuelto: "ya resuelto", fueraDeAlcance: "fuera de alcance" };

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// One line that says what the step concluded, shown next to its title.
export function stepSummary(id, result, status, fixedLater = false) {
  const r = result && typeof result === "object" ? result : null;
  if (status === "waiting" && id === "revision-humana") return "decide cómo seguir";
  if (status === "waiting" && id === "decidir-hallazgos") return "decide qué hacer con estos hallazgos";
  if (status === "waiting" && id.startsWith("ampliar-alcance")) return "decide si puede tocar más archivos";
  if (id === "wait-ci" && status === "running") return "esperando a la CI";
  if (id === "leer-plantilla-pr" && status === "completed") {
    return r?.path ? `${r.path} · ${plural(r.headings?.length || 0, "sección", "secciones")}` : "el repo no tiene plantilla con secciones ##: formato propio";
  }
  if (!r) return "";
  if (id === "advise-blockers") return Array.isArray(r) ? plural(r.length, "consejo", "consejos") : "";
  switch (id) {
    case "cargar-politica":
      if (r.error) return r.error;
      return r.source === "inferred" ? "auto-detectada" : "política del repo";
    case "tech-lead":
    case "tech-lead-fix": {
      if (r.veredicto === "fueraDeAlcance") {
        const m = FUERA_DE_ALCANCE_MOTIVOS[r.fueraDeAlcance?.motivo];
        return `fuera de alcance${m ? `: ${m}` : ""}`;
      }
      const n = Array.isArray(r.bloqueantes) ? r.bloqueantes.length : 0;
      return `${VEREDICTOS[r.veredicto] || r.veredicto || "sin veredicto"}${n ? `, ${plural(n, "bloqueante", "bloqueantes")}` : ""}`;
    }
    case "verificar-handoff":
    case "verificar-handoff-2":
      if (r.ok) return "plan coherente";
      if (status !== "completed") return plural(r.errores?.length || 0, "error", "errores");
      return `${plural(r.errores?.length || 0, "error", "errores")}, ${fixedLater ? "corregidos después" : "enviados a corregir"}`;
    case "aplicar-politica": {
      if (r.viabilidad?.ok === false) return "el plan no puede pasar Pruebas";
      const parts = [];
      if (r.riskLevel != null) parts.push(`riesgo ${r.riskLevel}`);
      if (Array.isArray(r.requiredChecks)) parts.push(plural(r.requiredChecks.length, "check", "checks"));
      return parts.join(", ");
    }
    case "detectar-conflictos":
      if (r.status === "clear") return `sin choques (${plural(r.openPrCount ?? 0, "PR abierto", "PRs abiertos")})`;
      if (r.status === "conflict") {
        const parked = (r.conflicts || []).length > 0 && r.conflicts.every((c) => c.parked);
        return `choca con ${plural(r.conflicts?.length || 0, "PR", "PRs")}${parked ? (r.conflicts.length === 1 ? " aparcado" : " aparcados") : ""}`;
      }
      return "sin comprobar";
    case "preparar-limpieza":
      return r.hacer ? `${plural(r.archivos?.length || 0, "archivo", "archivos")}, ${plural(r.lineas || 0, "línea nueva", "líneas nuevas")}` : `no hace falta: ${r.motivo}`;
    case "cleanup":
      return r.cambios?.length ? `${plural(r.cambios.length, "archivo retocado", "archivos retocados")}` : "nada que quitar";
    case "aplicar-limpieza":
      return { aplicada: "se queda", sin_cambios: "sin cambios", descartada: `descartada: ${r.limpieza?.motivo}` }[r.limpieza?.estado] || "";
    case "prepare-worktree":
      return r.branch || "";
    case "implement":
    case "implement-ampliado":
    case "implement-ampliado-2":
      return r.estado === "ampliar" ? `pide ${plural(r.ampliaciones?.length || 0, "archivo más", "archivos más")}` : r.estado || "";
    case "juzgar-ampliacion":
    case "juzgar-ampliacion-2":
    case "juzgar-ampliacion-3": {
      const n = (via) => (r.items || []).filter((i) => i.via === via).length;
      return [n("juez") && `${n("juez")} sin preguntar`, n("asesor") && `${n("asesor")} al asesor`, n("humano") && `${n("humano")} a una persona`].filter(Boolean).join(", ") || "nada que ampliar";
    }
    case "asesorar-ampliacion":
    case "asesorar-ampliacion-2":
    case "asesorar-ampliacion-3": {
      const d = r.decisiones || [];
      return `${d.filter((x) => x.veredicto === "consecuencia_directa").length} de ${d.length} aprobados`;
    }
    case "aplicar-ampliacion":
    case "aplicar-ampliacion-2":
    case "aplicar-ampliacion-3":
      return plural(r.scopeExpansions?.length || 0, "archivo ampliado", "archivos ampliados");
    case "verify-diff":
      if (r.ok) return `${plural(r.changedPaths?.length || 0, "archivo", "archivos")}, dentro del alcance`;
      return r.violations?.length ? plural(r.violations.length, "problema", "problemas") : "fuera del alcance";
    case "checks": {
      if (!Array.isArray(r.results)) return "";
      const bad = r.results.find((c) => !c.ok);
      if (bad) return `falló ${bad.command}`;
      return `${r.results.length}/${r.results.length} OK`;
    }
    case "fingerprint-after":
      return r.ok ? "árbol intacto" : "el árbol cambió tras los checks";
    case "draft-pr":
      if (r.ok === false) return r.error || "no se publicó";
      if (!r.publish) return "";
      return r.publish.prNumber ? `PR #${r.publish.prNumber} en borrador` : "commit local, sin PR";
    case "preparar-inspeccion":
      return `nivel ${r.nivel}, ${plural(r.seats?.length || 0, "revisor", "revisores")}`;
    case "review-panel":
      return `${plural(r.hallazgos || 0, "hallazgo", "hallazgos")}${r.descartados?.length ? `, ${plural(r.descartados.length, "descartado", "descartados")}` : ""}${r.asientos?.some((a) => !a.ok) ? `, sin respuesta de ${r.asientos.filter((a) => !a.ok).map((a) => a.id).join(", ")}` : ""}`;
    case "aplicar-decisiones": {
      const parts = [r.arreglar?.length && `${plural(r.arreglar.length, "vuelve", "vuelven")} al Taller`, r.aceptados?.length && plural(r.aceptados.length, "aceptado", "aceptados")];
      return parts.filter(Boolean).join(", ") || "nada que arreglar";
    }
    case "filter-findings": {
      const open = (r.confirmados?.length || 0) + (r.sinComprobar?.length || 0);
      if (r.veredicto === "limpia") return "nada grave abierto";
      return `${r.veredicto === "incompleta" ? "inspección incompleta, " : ""}${plural(open, "hallazgo grave abierto", "hallazgos graves abiertos")}`;
    }
    case "wait-ci":
      return CI_VERDICT[r.verdict] ? CI_VERDICT[r.verdict](r) : "";
    default:
      return "";
  }
}

const STARTED = new Set(["completed", "running", "paused", "waiting", "failed"]);

const QUEUED_RE = /encolad/i;
const RETURNED_RE = /^fuera de alcance/i;

function stageStatusOf(steps, child, run, laterStarted, stageId = null) {
  const st = steps.map((s) => s.status);
  if (st.includes("waiting")) return "waiting";
  if (st.includes("paused")) return "paused";
  if (st.includes("running")) return "running";
  if (st.includes("failed")) return "failed";
  const started = steps.some((s) => s.live);
  const cs = child?.status;
  // The Encargo completed by returning the task as out of scope: the run stopped there on purpose.
  if (cs === "completed") return stageId === "preflight" && !laterStarted && run.status === "stopped" && RETURNED_RE.test(String(run.detail || "")) ? "returned" : "done";
  if (cs === "cancelled") return "cancelled";
  // Queued behind an open PR: the stage stopped on purpose, it did not fail.
  if (cs === "stopped" && QUEUED_RE.test(String(child?.detail || run.detail || ""))) return "queued";
  if (cs === "stopped" || cs === "failed") return "failed";
  if (cs === "paused" || cs === "running" || cs === "waiting") {
    // A child still marked live under a run that already ended did not keep going.
    if (!isRunActive(run)) {
      if (run.status === "cancelled") return "cancelled";
      if (run.status === "stopped" && QUEUED_RE.test(String(child?.detail || run.detail || ""))) return "queued";
      return "failed";
    }
    return cs === "paused" || run.status === "paused" ? "paused" : "running";
  }
  if (started) {
    if (laterStarted || run.status === "completed") return "done";
    if (run.status === "stopped" && QUEUED_RE.test(String(run.detail || ""))) return "queued";
    if (isRunActive(run)) return "running";
    return run.status === "cancelled" ? "cancelled" : "failed";
  }
  if (isRunActive(run)) return "pending";
  if (run.status === "completed") return "notneeded";
  return run.status === "cancelled" ? "cancelled" : "skipped";
}

// A fix round after 04 (`…-r2`) that never reached the PR: the run ended on what it had delivered before.
const REWORK_RE = /-r\d+$/;
const isCheckFix = (c) => /-fix(?:-|$)/.test(c?.parentWait || "");
const isRework = (c) => REWORK_RE.test(c?.parentWait || "");

// The round back to the Taller after 04: null (none), "en curso", "hecha", "fallida" or "cancelada".
export function reworkOf(run) {
  const back = (run?.children || []).filter(isRework);
  if (!back.length) return null;
  // Cancelling a run cancels its children too.
  if (run.status === "cancelled") return "cancelada";
  if (back.some((c) => ["stopped", "failed", "cancelled"].includes(c.status))) return "fallida";
  return run.status === "completed" ? "hecha" : "en curso";
}

// Why it never reached the PR, in the words of the stage where it failed. Only a run that finished all the
// same tells that: one that stopped has its own reason.
export function reworkReason(run) {
  return run?.status === "completed" && reworkOf(run) === "fallida" ? (run.children || []).filter(isRework).findLast((c) => c.status !== "completed")?.detail || "" : "";
}

// Written at the root whatever the round: the open question, always the latest.
const ANY_ROUND = new Set(["ampliacion-pendiente.json", "hallazgos-pendientes.json"]);

// The artifacts of the round a step belongs to (`step.round`; without it, all of them).
export function artifactsOfRound(artifacts, round) {
  if (!round) return artifacts;
  return (artifacts || []).filter((a) => {
    const { iteration, rel } = splitArtifact(a.path);
    return iteration === round || ANY_ROUND.has(rel);
  });
}

function countingChildren(run) {
  const children = run?.children || [];
  return run?.status === "completed" && reworkOf(run) === "fallida" ? children.filter((c) => !isRework(c)) : children;
}

// The child that ran each stage. A stage can run more than once (the Taller's fix of a failed check, the
// round back after 04): the latest counts, and whatever started before the latest implementation is
// superseded (its steps belong to an earlier pass). `__scoped` maps a stage that ran more than once to
// the child whose steps to show (null: none yet); `__pass` says which pass of the checks it was.
export function latestChildByStage(run) {
  const out = {};
  const count = {};
  const ts = (c) => Date.parse(c?.startedAt || "") || 0;
  const children = countingChildren(run);
  for (const c of children) {
    const sid = STAGE_OF_CHILD[c.parentWait] || STAGE_OF_CHILD[c.workflow];
    if (!sid) continue;
    count[sid] = (count[sid] || 0) + 1;
    if (!out[sid] || ts(c) >= ts(out[sid])) out[sid] = c;
  }
  // Left out as a round that did not count: the steps of the others still have to be told apart.
  const partial = children.length !== (run?.children || []).length;
  const scoped = {};
  const pass = {};
  for (const sid of ["implementation", "validation", "review"]) {
    if ((count[sid] || 0) > 1 || (sid !== "implementation" && count[sid] && (count.implementation || 0) > 1) || (partial && out[sid])) {
      scoped[sid] = out[sid]?.runId ?? null;
      pass[sid] = out[sid]?.parentWait ? (isCheckFix(out[sid]) ? 2 : 1) : count[sid] || 1;
    }
  }
  for (const sid of ["validation", "review"]) {
    if (out[sid] && out.implementation && ts(out[sid]) < ts(out.implementation)) {
      delete out[sid];
      scoped[sid] = null;
      pass[sid] = out.implementation.parentWait && !isCheckFix(out.implementation) ? 1 : 2;
    }
  }
  Object.defineProperty(out, "__scoped", { value: scoped, enumerable: false });
  Object.defineProperty(out, "__pass", { value: pass, enumerable: false });
  return out;
}

// Run -> visible stages and steps. Planned stages/steps and conditionals that never ran are left out;
// a stage that never started is a single line, and a finished stage hides steps that did not run.
export function buildRunTrace(run, topology) {
  if (!run || !topology?.stages) return { stages: [], focusStepId: null };
  const childByStage = latestChildByStage(run);
  const fix2 = asObject(parseResult(findStep(run, "verificar-handoff-2")?.result));
  const ctx = { handoffFixed: fix2?.ok === true, handoffFixAttempted: Boolean(findStep(run, "tech-lead-fix")) };

  const drafts = [];
  for (const stage of topology.stages) {
    if (stage.status === "planned" || stage.status === "manual") continue;
    const steps = [];
    for (const def of stage.steps || []) {
      if (def.status === "planned") continue;
      // A stage that ran twice (the Taller's fix of a failed check) shows its latest pass.
      const scope = childByStage.__scoped?.[stage.id];
      const live = scope === undefined ? findStep(run, def.id) : scope ? findStep(run, def.id, scope) : null;
      const isWaitingHere = (run.openWaits || []).some((w) => w.name === def.id);
      if (def.conditional && !live && !isWaitingHere) continue;
      const result = parseResult(live?.result);
      const status = stepStatus(def, live, result, run, { ...ctx, stagePaused: childByStage[stage.id]?.status === "paused", stageHasChild: Boolean(childByStage[stage.id]), stageDetail: childByStage[stage.id]?.detail });
      steps.push({
        id: def.id,
        label: stepLabel(def.id),
        kind: def.kind,
        status,
        summary: stepSummary(def.id, result, status, ctx.handoffFixed),
        result,
        live,
        startedAt: live?.startedAt || null,
        endedAt: live?.endedAt || null,
        durationMs: live?.durationMs ?? null,
        model: shortModelName(live?.metrics?.models?.[0]),
        tokensIn: live?.metrics ? uncachedIn(live.metrics) : 0,
        tokensOut: live?.metrics?.outputTokens || 0,
        threadId: live?.threadId || null,
        attempts: live?.attempts || 1,
        pass: childByStage.__pass?.[stage.id] || 1,
        // Which round its files are from, in a run that went back to the Taller.
        round: reworkOf(run) && childByStage[stage.id] && stage.id !== "preflight" ? (run.input?.iteration || 1) + (isRework(childByStage[stage.id]) ? 1 : 0) : null,
      });
    }
    if (steps.length) drafts.push({ stage, steps });
  }

  const stages = drafts.map(({ stage, steps }, i) => {
    const laterStarted = drafts.slice(i + 1).some((d) => d.steps.some((s) => s.live || STARTED.has(s.status)));
    const child = childByStage[stage.id];
    const status = stageStatusOf(steps, child, run, laterStarted, stage.id);
    const started = steps.some((s) => s.live || s.status === "waiting");
    let visible = started ? steps : [];
    if (status === "done" || status === "returned") visible = visible.filter((s) => s.live);
    // Steps that never ran but sit before steps that did belong to another workflow version: hide them.
    const lastRan = visible.findLastIndex((s) => s.live || s.status === "waiting");
    visible = visible.filter((s, i) => s.live || s.status === "waiting" || i > lastRan);
    return {
      id: stage.id,
      label: STAGE_LABEL[stage.id] || stage.label,
      status,
      steps: visible,
      totalSteps: steps.length,
      startedAt: child?.startedAt || null,
      endedAt: child?.endedAt || null,
      durationMs: child?.durationMs ?? null,
    };
  });

  const all = stages.flatMap((s) => s.steps);
  const failedStage = stages.find((s) => s.status === "failed");
  const returnedStage = stages.find((s) => s.status === "returned");
  const live = all.find((s) => s.status === "running" || s.status === "paused");
  const focus =
    all.find((s) => s.status === "waiting") ||
    // While the run is alive, what it is doing now matters more than an earlier recoverable failure.
    (isRunActive(run) ? live : null) ||
    all.findLast((s) => s.status === "failed") ||
    // Returned as out of scope: the Tech Lead's step says why and what would make it doable.
    (returnedStage ? returnedStage.steps.findLast((s) => s.id.startsWith("tech-lead")) : null) ||
    live ||
    // Stopped inside a stage without a step that says why: point at the last step that ran there.
    (failedStage ? failedStage.steps.findLast((s) => s.live) : null) ||
    null;
  return { stages, focusStepId: focus?.id || null };
}

export function stageElapsedMs(stage, nowMs) {
  return liveElapsedMs(stage.startedAt, stage.endedAt, stage.durationMs, nowMs);
}

// Which run artifacts (under factory-runs/<root>/) belong to which step. Later iterations
// live under artifacts/iter-N/; the newest one wins.
const STEP_ARTIFACTS = {
  "tech-lead": ["handoff.json"],
  "tech-lead-fix": ["handoff.json"],
  "verificar-handoff": ["handoff.json"],
  "advise-blockers": ["advice.json"],
  "aplicar-politica": ["policy.json"],
  "prepare-worktree": ["checkout.json"],
  implement: ["worker.json", "worker-2.json"],
  "verify-diff": ["changes.patch", "diff.json"],
  "revision-humana": ["revision.json"],
  "aplicar-limpieza": ["limpieza.json"],
  "aplicar-ampliacion": ["policy-ampliada.json"],
  "draft-pr": ["pr.json"],
  "wait-ci": ["ci.json"],
  "preparar-inspeccion": ["review/hechos.md"],
  "preguntar-hallazgos": ["hallazgos-pendientes.json"],
  "filter-findings": ["review.json"],
};

const ARTIFACT_LABEL = {
  "handoff.json": "Plan entregado (JSON)",
  "advice.json": "Consejos del asesor (JSON)",
  "policy.json": "Política aplicada (JSON)",
  "policy-ampliada.json": "Plan ampliado (JSON)",
  "ampliacion-pendiente.json": "Ampliación pedida (JSON)",
  "checkout.json": "Worktree (JSON)",
  "worker.json": "Informe del implementador (JSON)",
  "worker-2.json": "Informe del arreglo de checks (JSON)",
  "changes.patch": "Ver diff",
  "diff.json": "Revisión del diff (JSON)",
  "limpieza.json": "Limpieza (JSON)",
  "revision.json": "Tu revisión (JSON)",
  "pr.json": "PR publicado (JSON)",
  "ci.json": "Lectura de la CI (JSON)",
  "review/hechos.md": "Lo que reciben los revisores",
  "hallazgos-pendientes.json": "Hallazgos por decidir (JSON)",
  "review.json": "Inspección completa (JSON)",
  "final.json": "Informe final (JSON)",
  "events.jsonl": "Eventos del run",
  "manifest.json": "Manifiesto del run",
};

const ARTIFACT_RE = /^artifacts\/(?:iter-(\d+)\/)?(.+)$/;

function splitArtifact(path) {
  const m = ARTIFACT_RE.exec(path || "");
  return m ? { iteration: Number(m[1] || 1), rel: m[2] } : { iteration: 1, rel: path };
}

export function artifactLabel(path) {
  const { iteration, rel } = splitArtifact(path);
  const suffix = iteration > 1 ? ` · intento ${iteration}` : "";
  if (ARTIFACT_LABEL[rel]) return ARTIFACT_LABEL[rel] + suffix;
  const m = /^checks\/(a\d+-)?\d+-(.+?)(-retry)?\.log$/.exec(rel);
  if (m) return `Log de ${m[2]}${m[3] ? " (reintento)" : ""}${m[1] ? " · tras el arreglo" : ""}${suffix}`;
  return path;
}

function newestIteration(artifacts, test) {
  let best = 0;
  for (const a of artifacts || []) {
    const { iteration, rel } = splitArtifact(a.path);
    if (test(rel)) best = Math.max(best, iteration);
  }
  return best;
}

export function artifactsForStep(stepId, artifacts) {
  const paths = (artifacts || []).map((a) => a.path);
  if (stepId === "checks") {
    const it = newestIteration(artifacts, (rel) => rel.startsWith("checks/"));
    return paths.filter((p) => {
      const { iteration, rel } = splitArtifact(p);
      return iteration === it && rel.startsWith("checks/");
    });
  }
  const out = [];
  // Every round of a scope widening shares its files.
  for (const name of STEP_ARTIFACTS[stepId] || STEP_ARTIFACTS[stepId.replace(/-\d$/, "")] || []) {
    const it = newestIteration(artifacts, (rel) => rel === name);
    const hit = paths.find((p) => {
      const { iteration, rel } = splitArtifact(p);
      return rel === name && iteration === it;
    });
    if (hit) out.push(hit);
  }
  return out;
}

// Log file of the i-th check (0-based) in the newest iteration, named "<i+1>-<slug>.log".
// The log of the index-th check of a pass (logs of the second pass are `a2-…`), the retry's if it was retried.
export function checkLogPath(index, artifacts, pass = 1, retried = false) {
  const want = `${pass > 1 ? `a${pass}-` : ""}${index + 1}-`;
  const logs = artifactsForStep("checks", artifacts).filter((p) => {
    const file = splitArtifact(p).rel.slice("checks/".length);
    return file.startsWith(want) && file.endsWith(".log");
  });
  return logs.find((p) => p.endsWith("-retry.log") === Boolean(retried)) || logs[0] || null;
}

export function runLevelArtifacts(artifacts) {
  const paths = (artifacts || []).map((a) => a.path);
  // The newest iteration's final report, for whoever supervises the run.
  const finals = paths.filter((p) => /^artifacts\/(?:iter-\d+\/)?final\.json$/.test(p)).sort((a, b) => splitArtifact(b).iteration - splitArtifact(a).iteration);
  return [...finals.slice(0, 1), ...paths.filter((p) => p === "events.jsonl" || p === "manifest.json")];
}
