// Pure helpers for the run view (level 2): stages -> steps, each with a status in words
// and a one-line summary, so the collapsed view already says what happened.
import { findStep, liveElapsedMs, shortModelName, uncachedIn } from "./format.js";
import { STAGE_LABEL, stepLabel } from "./runList.js";

const ACTIVE_RUN = new Set(["running", "waiting"]);

// Child workflow that runs each stage (children[].parentWait / workflow).
const STAGE_OF_CHILD = { "pre-check": "preflight", preflight: "preflight", implementation: "implementation", validation: "validation" };

export const STEP_STATUS_WORD = {
  completed: "hecho",
  running: "en curso",
  waiting: "te espera",
  failed: "falló",
  pending: "pendiente",
  skipped: "no se ejecutó",
  cancelled: "cancelado",
};

export const STAGE_STATUS_WORD = {
  done: "terminada",
  running: "en curso",
  waiting: "te espera",
  failed: "falló",
  pending: "pendiente",
  skipped: "no llegó",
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

function stepStatus(def, live, result, run) {
  if (!live) {
    if ((run?.openWaits || []).some((w) => w.name === def.id)) return "waiting";
    return isRunActive(run) ? "pending" : run?.status === "cancelled" ? "cancelled" : "skipped";
  }
  if (result && typeof result === "object" && !Array.isArray(result) && result.ok === false) return "failed";
  if (live.status === "completed") return "completed";
  if (live.status === "running") {
    if (def.kind === "human") return "waiting";
    return isRunActive(run) ? "running" : run?.status === "cancelled" ? "cancelled" : "failed";
  }
  if (live.status === "cancelled") return "cancelled";
  if (["failed", "stopped"].includes(live.status)) return "failed";
  return live.status || "pending";
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// One line that says what the step concluded, shown next to its title.
export function stepSummary(id, result, status) {
  const r = result && typeof result === "object" ? result : null;
  if (status === "waiting" && id === "revision-humana") return "decide cómo seguir";
  if (!r) return "";
  if (id === "advise-blockers") return Array.isArray(r) ? plural(r.length, "consejo", "consejos") : "";
  switch (id) {
    case "cargar-politica":
      if (r.error) return r.error;
      return r.source === "inferred" ? "auto-detectada" : "política del repo";
    case "tech-lead":
    case "tech-lead-fix": {
      const n = Array.isArray(r.bloqueantes) ? r.bloqueantes.length : 0;
      return `${r.veredicto || "sin veredicto"}${n ? `, ${plural(n, "bloqueante", "bloqueantes")}` : ""}`;
    }
    case "verificar-handoff":
    case "verificar-handoff-2":
      return r.ok ? "plan coherente" : plural(r.errores?.length || 0, "error", "errores");
    case "aplicar-politica": {
      const parts = [];
      if (r.riskLevel != null) parts.push(`riesgo ${r.riskLevel}`);
      if (Array.isArray(r.requiredChecks)) parts.push(plural(r.requiredChecks.length, "check", "checks"));
      return parts.join(", ");
    }
    case "detectar-conflictos":
      if (r.status === "clear") return `sin choques (${plural(r.openPrCount ?? 0, "PR abierto", "PRs abiertos")})`;
      if (r.status === "conflict") return `choca con ${plural(r.conflicts?.length || 0, "PR", "PRs")}`;
      return "sin comprobar";
    case "prepare-worktree":
      return r.branch || "";
    case "implement":
      return r.estado || "";
    case "verify-diff":
      if (r.ok) return `${plural(r.changedPaths?.length || 0, "archivo", "archivos")}, dentro del alcance`;
      return r.violations?.length ? plural(r.violations.length, "problema", "problemas") : "fuera del alcance";
    case "checks": {
      const list = Array.isArray(r.results) ? r.results : [];
      const bad = list.find((c) => !c.ok);
      if (bad) return `falló ${bad.command}`;
      return `${list.length}/${list.length} OK`;
    }
    case "fingerprint-after":
      return r.ok ? "árbol intacto" : "el árbol cambió tras los checks";
    default:
      return "";
  }
}

// Run -> visible stages and steps. Planned stages/steps and conditionals that never ran are left out.
export function buildRunTrace(run, topology) {
  const stages = [];
  if (!run || !topology?.stages) return { stages, focusStepId: null };
  const childByStage = {};
  for (const c of run.children || []) {
    const sid = STAGE_OF_CHILD[c.parentWait] || STAGE_OF_CHILD[c.workflow];
    if (sid) childByStage[sid] = c;
  }
  for (const stage of topology.stages) {
    if (stage.status === "planned" || stage.status === "manual") continue;
    const steps = [];
    for (const def of stage.steps || []) {
      if (def.status === "planned") continue;
      const live = findStep(run, def.id);
      const isWaitingHere = (run.openWaits || []).some((w) => w.name === def.id);
      if (def.conditional && !live && !isWaitingHere) continue;
      const result = parseResult(live?.result);
      const status = stepStatus(def, live, result, run);
      steps.push({
        id: def.id,
        label: stepLabel(def.id),
        kind: def.kind,
        status,
        summary: stepSummary(def.id, result, status),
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
      });
    }
    if (steps.length === 0) continue;
    const st = steps.map((s) => s.status);
    let status;
    if (st.includes("failed")) status = "failed";
    else if (st.includes("waiting")) status = "waiting";
    else if (st.includes("running")) status = "running";
    else if (st.every((s) => s === "completed")) status = "done";
    else if (st.includes("cancelled")) status = "cancelled";
    else if (st.includes("pending")) status = st.includes("completed") ? "running" : "pending";
    else status = "skipped";
    const child = childByStage[stage.id];
    stages.push({
      id: stage.id,
      label: STAGE_LABEL[stage.id] || stage.label,
      status,
      steps,
      startedAt: child?.startedAt || null,
      endedAt: child?.endedAt || null,
      durationMs: child?.durationMs ?? null,
    });
  }
  const all = stages.flatMap((s) => s.steps);
  const focus =
    all.find((s) => s.status === "waiting") ||
    all.find((s) => s.status === "failed") ||
    all.find((s) => s.status === "running") ||
    null;
  return { stages, focusStepId: focus?.id || null };
}

export function stageElapsedMs(stage, nowMs) {
  return liveElapsedMs(stage.startedAt, stage.endedAt, stage.durationMs, nowMs);
}

// Which run artifacts (under factory-runs/<root>/) belong to which step.
const STEP_ARTIFACTS = {
  "tech-lead": ["artifacts/handoff.json"],
  "tech-lead-fix": ["artifacts/handoff.json"],
  "verificar-handoff": ["artifacts/handoff.json"],
  "aplicar-politica": ["artifacts/policy.json"],
  "prepare-worktree": ["artifacts/checkout.json"],
  implement: ["artifacts/worker.json"],
  "verify-diff": ["artifacts/changes.patch", "artifacts/diff.json"],
};

const ARTIFACT_LABEL = {
  "artifacts/handoff.json": "Plan entregado (JSON)",
  "artifacts/policy.json": "Política aplicada (JSON)",
  "artifacts/checkout.json": "Worktree (JSON)",
  "artifacts/worker.json": "Informe del implementador (JSON)",
  "artifacts/changes.patch": "Ver diff",
  "artifacts/diff.json": "Revisión del diff (JSON)",
  "events.jsonl": "Eventos del run",
  "manifest.json": "Manifiesto del run",
};

export function artifactLabel(path) {
  if (ARTIFACT_LABEL[path]) return ARTIFACT_LABEL[path];
  const m = /^artifacts\/checks\/\d+-(.+)\.log$/.exec(path);
  if (m) return `Log de ${m[1]}`;
  return path;
}

export function artifactsForStep(stepId, artifacts) {
  const have = new Set((artifacts || []).map((a) => a.path));
  if (stepId === "checks") return [...have].filter((p) => p.startsWith("artifacts/checks/")).sort();
  return (STEP_ARTIFACTS[stepId] || []).filter((p) => have.has(p));
}

// Log file of the i-th check (0-based), named "<i+1>-<slug>.log" by the validation stage.
export function checkLogPath(index, artifacts) {
  const prefix = `artifacts/checks/${index + 1}-`;
  return (artifacts || []).map((a) => a.path).find((p) => p.startsWith(prefix) && p.endsWith(".log")) || null;
}

export function runLevelArtifacts(artifacts) {
  return (artifacts || []).map((a) => a.path).filter((p) => p === "events.jsonl" || p === "manifest.json");
}
