import { costOf, fmtCost } from "./cost.js";

export function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return "—";
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  const s = safe / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1).replace(".", ",") : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  const remS = Math.round(s % 60);
  if (m < 60) return `${m}m ${String(remS).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtNum(n) {
  if (!n) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(".", ",")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(".", ",")}k`;
  return String(n);
}

export function fmtDate(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("es-ES", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function extractTaskId(run) {
  const raw = run?.title || "";
  const m = raw.match(/\b([a-z][a-z0-9]{1,12}-[a-z0-9]+(?:\.[a-z0-9]+)*)\b/i);
  if (m) return m[1];
  const key = run?.key || "";
  const mk = key.match(/^([a-z][a-z0-9]{1,12}-[a-z0-9]+(?:-[a-z0-9]+)?)/i);
  return mk ? mk[1] : null;
}

export function extractRepoName(run) {
  const proj = run?.input?.project;
  if (!proj || typeof proj !== "string") return null;
  const parts = proj.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || null;
}

export function cleanTitle(run) {
  const taskId = extractTaskId(run);
  let t = (run?.title || run?.key || "")
    .replace(/^factory(\s*\[[^\]]+\])?:\s*/i, "")
    .replace(/[○●]\s*/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\[[^\]]*$/, "")
    .trim();
  if (taskId) {
    t = t.replace(new RegExp(`^${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[·:\\-]?\\s*`, "i"), "");
  }
  return t.replace(/^[·:\-\s]+/, "").trim() || run?.key || "Sin título";
}

export function allStepsOf(run) {
  if (!run) return [];
  return Array.isArray(run.childSteps) ? run.childSteps : run.steps || [];
}

// The CI wait runs in rounds: wait-ci, ci-result, ci-repetir (a red one runs again), ci-pausa, then wait-ci-2…
export const CI_STEP_RE = /^(wait-ci|ci-result|ci-repetir|ci-pausa)(-\d+)?$/;
const CI_BAD_VERDICTS = new Set(["failing", "closed", "moved", "timeout"]);

function asParsed(result) {
  if (typeof result !== "string") return result ?? null;
  try {
    return JSON.parse(result);
  } catch {
    return null;
  }
}

// All rounds of the CI wait as one step: running while any round is open, then the last reading.
function ciStep(steps) {
  const subs = steps.filter((s) => CI_STEP_RE.test(s.name));
  if (subs.length === 0) return null;
  const readings = subs.filter((s) => s.name.startsWith("ci-result") && s.status === "completed");
  const last = readings[readings.length - 1] || null;
  const verdict = asParsed(last?.result)?.verdict;
  const running = subs.some((s) => s.status === "running");
  const lastSub = subs[subs.length - 1];
  // Green only with a final good reading; a wait that ended without one (cancelled, failed) is not done.
  const status = running
    ? "running"
    : CI_BAD_VERDICTS.has(verdict)
      ? "failed"
      : verdict === "passing" || verdict === "none"
        ? "completed"
        : ["failed", "cancelled"].includes(lastSub.status)
          ? lastSub.status
          : "stopped";
  const starts = subs.map((s) => Date.parse(s.startedAt)).filter((n) => !Number.isNaN(n));
  const ends = subs.map((s) => Date.parse(s.endedAt)).filter((n) => !Number.isNaN(n));
  const startMs = starts.length ? Math.min(...starts) : NaN;
  const endMs = !running && ends.length ? Math.max(...ends) : NaN;
  return {
    name: "wait-ci",
    kind: "wait",
    status,
    attempts: 1,
    startedAt: Number.isNaN(startMs) ? null : new Date(startMs).toISOString(),
    endedAt: Number.isNaN(endMs) ? null : new Date(endMs).toISOString(),
    durationMs: !Number.isNaN(startMs) && !Number.isNaN(endMs) ? endMs - startMs : null,
    result: last?.result ?? null,
    metrics: null,
  };
}

// "reserva-revisor-neon": another model in the place of one that did not answer.
export const RESERVE_RE = /^reserva(\d*)-/;
export const withoutReserve = (name) => String(name || "").replace(RESERVE_RE, "");
// " (reserva)", " (reserva 2)"… or nothing.
export const reserveTag = (name) => {
  const m = RESERVE_RE.exec(name || "");
  return m ? ` (reserva${m[1] ? ` ${m[1]}` : ""})` : "";
};

// Steps that close a group of agents: they show the group's state, times and turns. The run goes on without an
// answer to an `optional` one, but only the step that comes `after` tells that it did.
const FAN_OUT = {
  // One advisor per blocker: each turn is marked with its blocker.
  "advise-blockers": { re: /^advise-blocker-/, label: (n) => advisorLabel(n), empty: [] },
  "review-panel": { re: /^(?:revisor|reintento)-/, label: (n) => n.replace(/^revisor-/, "").replace(/^reintento-(.*)$/, "$1 (reintento)"), empty: null },
  "filter-findings": { re: /^(?:(?:re)?verificar-(?:hallazgos|arreglos)|segunda-opinion)-/, label: (n) => `${n.startsWith("segunda") ? "segunda opinión" : n.includes("arreglos") ? "arreglos" : "verificador"} ${n.replace(/^\D+/, "")}${n.startsWith("re") ? " (reintento)" : ""}`, empty: null },
  // It and its second try. The run goes on without its answer: that is not a failure of the run.
  "agrupar-menores": { re: /^(?:re)?agrupar-menores$/, label: (n) => `menores${n.startsWith("re") ? " (reintento)" : ""}`, empty: null, optional: true, after: /^aplicar-decisiones$/ },
  // The advisor or whoever took its place. When nobody answers a person decides, and the run goes on.
  ...Object.fromEntries(["", "-2", "-3"].map((n) => [`asesorar-ampliacion${n}`, { re: new RegExp(`^asesorar-ampliacion${n}$`), label: () => "asesor", empty: null, optional: true, after: new RegExp(`^(?:preguntar|aplicar)-ampliacion${n}$`) }])),
};

// The turns of a step with an agent. One whose turns nobody kept (T3 drops them, the provider thread is gone)
// still ran and cost something: it counts as a turn without data, never as nothing.
export function turnsOf(step) {
  const turns = step?.metrics?.turnsDetail || [];
  if (turns.length || !step?.hasThread) return turns;
  return [{ status: step.status === "running" ? "running" : "completed", usageStatus: "unavailable", inputTokens: null, startedAt: step.startedAt, durationMs: step.durationMs }];
}

function fanOutStep(steps, stepId, { re, label, empty, optional, after }, over) {
  const subs = steps.filter((s) => re.test(withoutReserve(s.name)));
  const failed = (s) => s.status === "failed";
  const allFailed = subs.length > 0 && subs.every(failed);
  const wentOn = optional && steps.some((s) => after.test(s.name));
  const consolidated = optional
    ? subs.findLast((s) => s.status === "completed") || (allFailed && wentOn ? { ...subs.at(-1), status: "completed", result: { sinRespuesta: true } } : subs.findLast((s) => !failed(s)) || null)
    : [...steps].reverse().find((s) => s.name === stepId) || null;
  if (subs.length === 0) return consolidated;
  const anyRunning = subs.some((s) => s.status === "running");
  // The run ended before the group closed, or somebody else may still be asked: it is open, whatever some of them did.
  const status = anyRunning || (!consolidated && (over || optional)) ? "running" : consolidated?.status || (allFailed ? "failed" : "completed");
  const startTimes = subs.map((s) => Date.parse(s.startedAt)).filter((n) => !Number.isNaN(n));
  const startMs = startTimes.length > 0 ? Math.min(...startTimes) : NaN;
  const endTimes = subs.map((s) => Date.parse(s.endedAt)).filter((n) => !Number.isNaN(n));
  const maxEndMs = endTimes.length === subs.length ? Math.max(...endTimes) : NaN;
  const durationMs = !Number.isNaN(startMs) && !Number.isNaN(maxEndMs) ? Math.max(0, maxEndMs - startMs) : consolidated?.durationMs ?? null;
  return {
    ...(consolidated || { kind: "agent", attempts: 1 }),
    name: stepId,
    status,
    startedAt: !Number.isNaN(startMs) ? new Date(startMs).toISOString() : consolidated?.startedAt,
    endedAt: !Number.isNaN(maxEndMs) ? new Date(maxEndMs).toISOString() : null,
    durationMs,
    result: consolidated?.result || empty,
    metrics: mergeStepMetrics(subs.map((s) => ({ label: `${label(withoutReserve(s.name))}${reserveTag(s.name)}`, metrics: { turnsDetail: turnsOf(s) } }))),
  };
}

export function findStep(run, stepId, childRunId = null) {
  const steps = allStepsOf(run).filter((s) => !childRunId || s.childRunId === childRunId);
  if (stepId === "wait-ci") return ciStep(steps);
  const fan = FAN_OUT[stepId];
  if (fan) return fanOutStep(steps, stepId, fan, ["cancelled", "stopped", "failed"].includes(run?.status));
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].name === stepId) return steps[i];
  }
  return null;
}

export function countStepPasses(run, stepId) {
  return allStepsOf(run).filter((s) => s.name === stepId).length;
}

export function extractValidacion(run) {
  const steps = allStepsOf(run);
  const fix = steps.find((s) => s.name === "tech-lead-fix");
  if (fix?.result && typeof fix.result === "object") return fix.result;
  const tl = steps.find((s) => s.name === "tech-lead" || s.name === "validar-tarea");
  if (tl?.result && typeof tl.result === "object") return tl.result;
  if (run?.result?.validacion) return run.result.validacion;
  return null;
}

export const TIPO_LABEL = { fix: "Fix", feature: "Feature", ui: "UI", ops: "Ops", docs: "Docs", refactor: "Refactor" };
export const IMPACTO_LABEL = { cliente: "Cliente", operador: "Operador", interno: "Interno" };
export const BEAD_TYPE_LABEL = { bug: "Bug", feature: "Feature", task: "Tarea", epic: "Épica", chore: "Mantenimiento" };

export function extractFicha(run) {
  const ficha = extractValidacion(run)?.ficha;
  return ficha && typeof ficha === "object" ? ficha : null;
}

export function extractBeadMeta(run) {
  const meta = run?.input?.beadMeta;
  return meta && typeof meta === "object" ? meta : null;
}

// What was asked, exactly as the launcher sent it. The preview is the first lines; the whole text
// opens on demand. `launchedBy` is optional (UI launches set it; agents pass it in --input).
export const ENCARGO_PREVIEW_LINES = 6;
export const ENCARGO_PREVIEW_CHARS = 600;

export function extractEncargo(run) {
  const text = typeof run?.input?.task === "string" ? run.input.task.trim() : "";
  if (!text) return null;
  const raw = run.input.launchedBy;
  const launchedBy = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 80) : null;
  const lines = text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => l.replace(/^#{1,6}\s+/, ""));
  let preview = lines.slice(0, ENCARGO_PREVIEW_LINES).join("\n");
  const tooLong = preview.length > ENCARGO_PREVIEW_CHARS;
  if (tooLong) preview = `${preview.slice(0, ENCARGO_PREVIEW_CHARS).trimEnd()}…`;
  const cut = lines.length > ENCARGO_PREVIEW_LINES || tooLong;
  return { text, launchedBy, preview, cut, lineCount: text.split("\n").length };
}

export function extractPolitica(run) {
  const s = findStep(run, "aplicar-politica");
  if (s?.result && typeof s.result === "object") return s.result;
  return run?.result?.politica || null;
}

export function extractConflictos(run) {
  const s = findStep(run, "detectar-conflictos");
  if (s?.result && typeof s.result === "object") return s.result;
  return run?.result?.conflictosPr || null;
}

export function extractAsesorias(run) {
  const s = findStep(run, "advise-blockers");
  if (Array.isArray(s?.result)) return s.result;
  if (Array.isArray(run?.result?.asesorias)) return run.result.asesorias;
  return [];
}

export function extractVerificacion(run) {
  const s2 = findStep(run, "verificar-handoff-2");
  if (s2?.result && typeof s2.result === "object") return s2.result;
  const s1 = findStep(run, "verificar-handoff");
  if (s1?.result && typeof s1.result === "object") return s1.result;
  return run?.result?.verificacion || null;
}

// What the open review really asks (server: asked_blockers), or null when the run did not leave it written.
export function askedOf(run) {
  return (run?.openWaits || []).find((w) => w.name === "revision-humana" && Array.isArray(w.asked))?.asked || null;
}

// `asked` rules when it is there: a decision that came with the launch is not asked again, and the options
// about another PR are the ones the run offers.
export function normalizeBloqueantes(val, conflictos, asked = null) {
  const list = bloqueantesOf(val, conflictos);
  if (!asked) return list;
  // Every question of the file, also one the steps no longer tell (T3 cuts long results).
  return asked.map((a) => ({ ...(list.find((b) => b.id === a.id) || plainBlocker(a)), ...(Array.isArray(a.optionIds) ? { ...plainBlocker(a), optionIds: a.optionIds } : {}) }));
}

function plainBlocker(b) {
  const opciones = Array.isArray(b.opciones) ? b.opciones : [];
  return {
    id: b.id,
    pregunta: b.pregunta,
    hoy: typeof b.hoy === "string" && b.hoy.trim() ? b.hoy : "",
    // One plain sentence per option, only when it lines up with the options.
    efectos: Array.isArray(b.efectos) && b.efectos.length === opciones.length ? b.efectos : null,
    consecuencia: b.consecuenciaSiFalla || "",
    contexto: b.contexto || "",
    opciones,
    recomendada: b.recomendada || null,
    // No optionIds here: fixed options belong only to the PR blockers.
  };
}

function bloqueantesOf(val, conflictos) {
  const list = [];
  if (val && Array.isArray(val.bloqueantes)) {
    for (const b of val.bloqueantes) list.push(plainBlocker(b));
  } else if (val && Array.isArray(val.dudas)) {
    val.dudas.forEach((d, idx) => {
      if (typeof d === "string") {
        list.push({ id: `duda-${idx + 1}`, pregunta: d, consecuencia: "", contexto: "", opciones: [], recomendada: null });
      } else {
        list.push({
          id: d.id || `duda-${idx + 1}`,
          pregunta: d.pregunta || d.id,
          consecuencia: d.consecuenciaSiFalla || "",
          contexto: d.contexto || "",
          opciones: Array.isArray(d.opciones) ? d.opciones : [],
          recomendada: d.recomendada || null,
        });
      }
    });
  }
  if (conflictos?.status === "conflict" && !list.some((b) => b.id === "pr-conflict")) {
    list.push({
      id: "pr-conflict",
      pregunta: `Hay ${conflictos.conflicts.length} PR(s) abierto(s) que tocan archivos de allowedPaths. ¿Cómo procedemos?`,
      hoy: "Otro PR abierto ya está cambiando archivos que este plan va a tocar.",
      efectos: [
        "El run se para encolado; hay que relanzarlo cuando se fusione ese PR. Sin conflictos, pero tarda más.",
        "Esta tarea parte de la rama del PR; avanza ya, pero depende de que ese PR se fusione.",
        "Las dos avanzan a la vez; habrá que resolver conflictos al fusionar la segunda.",
      ],
      consecuencia: "Riesgo de conflictos de merge o pisar cambios en vuelo.",
      contexto: conflictos.conflicts.map((c) => `PR #${c.number} (${c.overlappingPaths.join(", ")})`).join("; "),
      opciones: ["Esperar / encolar tras merge", "Apilar sobre la rama del PR", "Seguir en paralelo asumiendo rebase"],
      optionIds: [
        { id: "enqueue", label: "Esperar / encolar tras merge" },
        { id: "stack", label: "Apilar sobre la rama del PR" },
        { id: "parallel", label: "Seguir en paralelo asumiendo rebase" },
      ],
      recomendada: "Esperar / encolar tras merge",
    });
  }
  if (conflictos?.status === "unknown" && !list.some((b) => b.id === "pr-conflict-unknown")) {
    list.push({
      id: "pr-conflict-unknown",
      pregunta: "No se pudieron comprobar los PRs abiertos con gh. ¿Continuamos igual?",
      hoy: "No se pudo comprobar si hay otros PRs abiertos tocando los mismos archivos.",
      efectos: [
        "La tarea sigue ya; si otro PR toca lo mismo, aparecerá como conflicto al fusionar.",
        "El run se para encolado; hay que relanzarlo cuando se pueda comprobar.",
      ],
      consecuencia: "Podríamos editar archivos ya modificados en otro PR abierto.",
      contexto: conflictos.error || "gh pr list falló",
      opciones: ["Continuar sin verificar PRs", "Reintentar más tarde"],
      optionIds: [
        { id: "continue_without_pr_check", label: "Continuar sin verificar PRs" },
        { id: "retry_later", label: "Reintentar más tarde" },
      ],
      recomendada: "Reintentar más tarde",
    });
  }
  return list;
}

export function columnForRun(run) {
  if (run.openWaits && run.openWaits.length > 0) return "needs_you";
  if (run.status === "completed") return "done";
  if (["paused", "stopped", "cancelled", "failed"].includes(run.status)) return "stopped";
  return "running";
}

export function isActiveRun(run) {
  const col = columnForRun(run);
  return col === "needs_you" || col === "running";
}

export function isQueuedStop(run) {
  return (
    run?.status === "stopped" &&
    typeof run?.detail === "string" &&
    /encolad/i.test(run.detail)
  );
}

// A run waiting on a child that paused (a check the machine could not run) is paused itself.
export function effectiveStatus(run) {
  const st = run?.status;
  if ((st === "running" || st === "waiting") && (run.children || []).some((c) => c.status === "paused")) return "paused";
  return st;
}

export function stopReason(run) {
  if (!run) return "";
  if (typeof run.detail === "string" && run.detail.trim()) return run.detail.trim();
  const children = Array.isArray(run.children) ? run.children : [];
  for (const c of children) {
    if (["stopped", "failed", "cancelled", "paused"].includes(c.status) && c.detail) return String(c.detail).trim();
  }
  const steps = [
    ...(Array.isArray(run.steps) ? run.steps : []),
    ...children.flatMap((c) => (Array.isArray(c.steps) ? c.steps : [])),
  ];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.result && typeof s.result === "object" && s.result.ok === false) {
      if (typeof s.result.error === "string" && s.result.error) return `${s.name}: ${s.result.error}`;
      if (Array.isArray(s.result.errores) && s.result.errores.length) return `${s.name}: ${s.result.errores[0]}`;
      if (Array.isArray(s.result.violations) && s.result.violations.length) return `${s.name}: ${s.result.violations[0]}`;
      if (Array.isArray(s.result.results)) {
        const failed = s.result.results.find((r) => !r.ok);
        if (failed) return `${s.name}: ${failed.command} (${failed.timedOut ? "timeout" : `exit ${failed.exitCode}`})`;
      }
      return `${s.name}: verificación fallida`;
    }
    if (["failed", "stopped", "cancelled"].includes(s.status) && s.detail) {
      return `${s.name}: ${s.detail}`;
    }
  }
  return "";
}

export function statusLabel(run) {
  if (run.openWaits?.length) return "Necesita tu acción";
  if (isQueuedStop(run)) return "Encolado";
  const map = {
    completed: "Completado",
    waiting: "En curso",
    running: "En curso",
    paused: "Pausado",
    stopped: "Parado",
    cancelled: "Cancelado",
    failed: "Fallido",
  };
  return map[run.status] || run.status;
}

export function statusTone(status, hasWaits = false, detail = "") {
  if (hasWaits) return "warn";
  if (status === "stopped" && typeof detail === "string" && /encolad/i.test(detail)) return "muted";
  if (status === "completed") return "ok";
  if (status === "running" || status === "waiting") return "info";
  if (status === "paused" || status === "failed" || status === "stopped" || status === "cancelled") return "danger";
  return "muted";
}

export function uncachedIn(metrics) {
  if (!metrics) return 0;
  return Math.max(0, (metrics.inputTokens || 0) - (metrics.cachedInputTokens || 0));
}

export function resolveStepStatus(stepDef, liveStep, run, stageStatus) {
  if (stageStatus === "planned" || stageStatus === "manual" || stepDef.status === "planned") {
    return "planned";
  }
  if (liveStep) {
    if (stepDef.id === "aplicar-politica" && liveStep.result?.viabilidad?.ok === false) return "failed";
    if (
      stepDef.kind === "deterministic" &&
      liveStep.result &&
      typeof liveStep.result === "object" &&
      liveStep.result.ok === false
    ) {
      return "failed";
    }
    if (liveStep.status === "completed") return "completed";
    if (liveStep.status === "running") {
      return stepDef.kind === "human" ? "waiting" : "running";
    }
    if (liveStep.status === "failed" || liveStep.status === "stopped" || liveStep.status === "cancelled") {
      return "failed";
    }
    return liveStep.status;
  }
  const hasWait = (run?.openWaits || []).some((w) => w.name === stepDef.id);
  if (hasWait) return "waiting";
  if (stepDef.conditional && run?.status === "completed") return "skipped";
  if (stepDef.conditional && ["cancelled", "stopped", "failed"].includes(run?.status)) return "skipped";
  return "pending";
}

export function shortModelName(model) {
  if (!model) return null;
  return String(model)
    .replace(/^opencode-go\//, "")
    .replace(/^antigravity\//, "")
    .trim();
}

// The name people use: "Opus 5.5", "Neon", "GPT-6.3 Astra". Any other stays as it is.
export function modelName(model) {
  const id = shortModelName(model);
  if (!id) return null;
  const word = (w) => w[0].toUpperCase() + w.slice(1);
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id);
  if (claude) return `${word(claude[1])} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  const gemini = /^gemini-(?:4-)?(carbon|neon|helium|hydrogen)\b/.exec(id);
  if (gemini) return word(gemini[1]);
  const gpt = /^gpt-([\d.]+)-([a-z]+)/.exec(id);
  return gpt ? `GPT-${gpt[1]} ${word(gpt[2])}` : id;
}

export function liveElapsedMs(isoStart, endedAt, fallbackMs, nowMs) {
  if (fallbackMs != null && endedAt) return fallbackMs;
  if (!isoStart) return fallbackMs ?? null;
  const start = Date.parse(isoStart);
  if (Number.isNaN(start)) return fallbackMs ?? null;
  const end = endedAt ? Date.parse(endedAt) : nowMs;
  if (Number.isNaN(end)) return fallbackMs ?? null;
  return Math.max(0, end - start);
}

export function estimateStepDurations(runs) {
  const buckets = {};
  for (const r of runs || []) {
    for (const s of allStepsOf(r)) {
      if (s.status !== "completed" || s.durationMs == null || s.durationMs <= 0) continue;
      if (!buckets[s.name]) buckets[s.name] = [];
      buckets[s.name].push(s.durationMs);
    }
  }
  const medians = {};
  for (const [name, list] of Object.entries(buckets)) {
    const sorted = [...list].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    medians[name] = sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
  }
  return medians;
}

export function describeRunProgress(run, topology, stepEstimates = {}, nowMs = Date.now()) {
  const stages = topology?.stages || [];
  const val = extractValidacion(run);
  const conf = extractConflictos(run);
  const bloqueantes = normalizeBloqueantes(val, conf, askedOf(run));
  const bucket = columnForRun(run);

  const stageSummaries = [];
  const stepperSteps = [];
  let activeStepsTotal = 0;
  let activeStepsDone = 0;
  let plannedStageCount = 0;
  let currentStep = null;
  let currentStage = null;

  for (const stage of stages) {
    const defs = stage.steps || [];
    if (stage.status === "planned" || stage.status === "manual") {
      plannedStageCount += 1;
      stageSummaries.push({
        id: stage.id,
        label: stage.label,
        status: stage.status,
        done: 0,
        total: defs.length,
      });
      for (const def of defs) {
        stepperSteps.push({
          id: def.id,
          label: def.label,
          kind: def.kind,
          stageId: stage.id,
          stageLabel: stage.label,
          stageStatus: stage.status,
          status: "planned",
          model: null,
          durationMs: null,
        });
      }
      continue;
    }

    let stageTotal = 0;
    let stageDone = 0;
    let stageHasLive = false;

    for (const def of defs) {
      const live = findStep(run, def.id);
      const status = resolveStepStatus(def, live, run, stage.status);
      const model = shortModelName(live?.metrics?.models?.[0]);
      const stepElapsed = live
        ? liveElapsedMs(live.startedAt, live.endedAt, live.durationMs, nowMs)
        : null;

      // Exclude planned future steps and untriggered conditionals from live progress denominator
      const isPlannedStep = def.status === "planned";
      const includeInProgress = !isPlannedStep && (!def.conditional || Boolean(live) || status === "waiting");
      if (includeInProgress) {
        stageTotal += 1;
        activeStepsTotal += 1;
        if (status === "completed") {
          stageDone += 1;
          activeStepsDone += 1;
        }
        stepperSteps.push({
          id: def.id,
          label: def.label,
          kind: def.kind,
          stageId: stage.id,
          stageLabel: stage.label,
          stageStatus: stage.status,
          status,
          model,
          durationMs: stepElapsed,
          tokensIn: live?.metrics ? uncachedIn(live.metrics) : 0,
          tokensOut: live?.metrics?.outputTokens || 0,
        });
      } else if (isPlannedStep) {
        stepperSteps.push({
          id: def.id,
          label: def.label,
          kind: def.kind,
          stageId: stage.id,
          stageLabel: stage.label,
          stageStatus: "planned",
          status: "planned",
          model: null,
          durationMs: null,
        });
      }

      if (status === "waiting" || status === "running") {
        stageHasLive = true;
        // Waiting on human always wins priority over any other step
        if (!currentStep || status === "waiting") {
          currentStep = {
            id: def.id,
            label: def.label,
            kind: def.kind,
            status,
            model,
            elapsedMs: stepElapsed,
            estimateMs: stepEstimates[def.id] ?? null,
          };
          currentStage = stage;
        }
      }
    }

    stageSummaries.push({
      id: stage.id,
      label: stage.label,
      status: stageHasLive
        ? "live"
        : stageDone === stageTotal && stageTotal > 0
          ? "completed"
          : "pending",
      done: stageDone,
      total: stageTotal,
    });
  }

  // Fallback current step for non-live runs
  if (!currentStep && stepperSteps.length > 0) {
    const failed = stepperSteps.find((s) => s.status === "failed");
    const lastDone = [...stepperSteps].reverse().find((s) => s.status === "completed");
    const firstPending = stepperSteps.find((s) => s.status === "pending");
    const pick = failed || (bucket === "done" ? lastDone : firstPending || lastDone);
    if (pick) {
      currentStep = {
        id: pick.id,
        label: pick.label,
        kind: pick.kind,
        status: pick.status,
        model: pick.model,
        elapsedMs: pick.durationMs,
        estimateMs: stepEstimates[pick.id] ?? null,
      };
    }
  }

  // Collect active/last agent model across the run
  const usedModels = [];
  for (const s of allStepsOf(run)) {
    for (const m of s?.metrics?.models || []) {
      const sm = shortModelName(m);
      if (sm && !usedModels.includes(sm)) usedModels.push(sm);
    }
  }

  const assignedAgent =
    currentStep?.status === "waiting"
      ? "Tú (revisión)"
      : currentStep?.status === "running" && currentStep?.kind === "deterministic"
        ? "Código · 0 tok"
        : currentStep?.model || usedModels[usedModels.length - 1] || "Agente";

  const remainingActiveSteps = Math.max(0, activeStepsTotal - activeStepsDone);
  const pct = activeStepsTotal > 0 ? Math.round((activeStepsDone / activeStepsTotal) * 100) : 0;

  // Estimate remaining time for active stage only (honest — ignores unbuilt planned stages)
  let etaMs = null;
  let etaLabel = "—";
  if (bucket === "needs_you") {
    etaLabel = "Depende de ti";
  } else if (bucket === "running") {
    let sum = 0;
    let knownAny = false;
    for (const s of stepperSteps) {
      if (s.stageStatus === "planned") continue;
      if (s.status === "running") {
        const est = stepEstimates[s.id];
        if (est != null) {
          knownAny = true;
          sum += Math.max(0, est - (s.durationMs || 0));
        }
      } else if (s.status === "pending") {
        const est = stepEstimates[s.id];
        if (est != null) {
          knownAny = true;
          sum += est;
        }
      }
    }
    if (knownAny) {
      etaMs = sum;
      etaLabel = sum <= 2000 ? "ya casi…" : `~${fmtMs(sum)}`;
    } else {
      etaLabel = "calculando…";
    }
  } else if (bucket === "done") {
    etaLabel = "Completado";
  } else {
    etaLabel = "Detenido";
  }

  const elapsedMs = liveElapsedMs(run.startedAt, run.endedAt, run.durationMs, nowMs);

  let remainingText = "";
  if (bucket === "needs_you") {
    remainingText =
      bloqueantes.length > 0
        ? `${bloqueantes.length} decisión${bloqueantes.length === 1 ? "" : "es"} pendiente${bloqueantes.length === 1 ? "" : "s"}`
        : "Tu confirmación";
  } else if (bucket === "running") {
    remainingText =
      remainingActiveSteps === 0
        ? "Cerrando etapa…"
        : `${remainingActiveSteps} paso${remainingActiveSteps === 1 ? "" : "s"} activo${remainingActiveSteps === 1 ? "" : "s"} restante${remainingActiveSteps === 1 ? "" : "s"}`;
  } else if (bucket === "done") {
    remainingText =
      plannedStageCount > 0
        ? `Completado (${plannedStageCount} estaciones futuras)`
        : "Todo completado";
  } else {
    remainingText = "Run detenido";
  }

  return {
    bucket,
    stageSummaries,
    stepperSteps,
    currentStage,
    currentStep,
    activeStepsDone,
    activeStepsTotal,
    remainingActiveSteps,
    plannedStageCount,
    pct,
    assignedAgent,
    usedModels,
    elapsedMs,
    etaMs,
    etaLabel,
    remainingText,
    bloqueantes,
    firstBlocker: bloqueantes[0] || null,
  };
}

// ---------------------------------------------------------------------------
// Per-turn metrics (server: turn_metrics_for_steps). Missing data stays missing: never a 0.
// ---------------------------------------------------------------------------

const PROVIDER_LABEL = { claudeAgent: "Claude", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };

export function providerLabel(p) {
  return p ? PROVIDER_LABEL[p] || p : null;
}

export function fmtPct(ratio) {
  return ratio == null || Number.isNaN(ratio) ? null : `${Math.round(ratio * 100)} %`;
}

export function fmtContext(used, max) {
  if (used == null || !max) return null;
  return `${fmtNum(used)} de ${fmtNum(max)}`;
}

function advisorLabel(name) {
  const n = /^advise-blocker-(\d+)/.exec(name || "")?.[1];
  return n ? `duda ${n}` : null;
}

// Same rule as server.py step_usage_status: a running turn is pending, not "unregistered".
export function stepUsageStatus(turns) {
  const st = turns.map((t) => t.usageStatus);
  if (st.every((s) => s === "pending")) return "pending";
  if (st.every((s) => s === "complete" || s === "pending")) return "complete";
  if (!turns.some((t) => t.inputTokens != null)) return "unavailable";
  return "partial";
}

// The metrics of several steps run as one (the advisors, one per blocker), with the same semantics
// as server.py turn_metrics_for_steps: unknown usage stays null, never 0. Context is the largest one,
// since each advisor has its own thread.
export function mergeStepMetrics(parts) {
  const turns = [];
  for (const { label, metrics } of parts) {
    for (const t of metrics?.turnsDetail || []) turns.push(label ? { ...t, part: label } : t);
  }
  if (turns.length === 0) return null;
  const withUsage = turns.filter((t) => t.inputTokens != null);
  const sum = (k) => (withUsage.length ? withUsage.reduce((a, t) => a + (t[k] || 0), 0) : null);
  const sumIn = sum("inputTokens");
  const sumCached = sum("cachedInputTokens");
  const ctx = turns.filter((t) => t.contextUsed != null).sort((a, b) => b.contextUsed - a.contextUsed)[0];
  const uniq = (k) => [...new Set(turns.map((t) => t[k]).filter(Boolean))];
  return {
    inputTokens: sumIn,
    cachedInputTokens: sumCached,
    outputTokens: sum("outputTokens"),
    reasoningTokens: sum("reasoningTokens"),
    usageStatus: stepUsageStatus(turns),
    cacheHitRatio: sumIn ? sumCached / sumIn : null,
    usedTokens: ctx ? ctx.contextUsed : null,
    maxTokens: ctx ? ctx.contextMax : null,
    models: uniq("model"),
    providers: uniq("provider"),
    turnDurationMs: turns.reduce((a, t) => a + (t.durationMs || 0), 0),
    turns: turns.length,
    turnsDetail: turns,
  };
}

// One row per turn for the detail table.
export function turnRows(m) {
  return (m?.turnsDetail || []).map((t, i) => ({
    key: t.providerTurnId || `${t.part || ""}-${t.ordinal}-${i}`,
    part: t.part || null,
    n: t.ordinal,
    who: [providerLabel(t.provider), shortModelName(t.model)].filter(Boolean).join(" · "),
    options: t.modelOptions || null,
    duration: t.durationMs != null ? fmtMs(t.durationMs) : "—",
    input: t.inputTokens != null ? fmtNum(Math.max(0, t.inputTokens - (t.cachedInputTokens || 0))) : "—",
    output: t.outputTokens != null ? fmtNum(t.outputTokens) : "—",
    cache: fmtPct(t.cacheHitRatio) || "—",
    context: fmtContext(t.contextUsed, t.contextMax) || "—",
    tools: t.toolCalls ? `${t.toolCalls}${t.toolMs ? ` · ${fmtMs(t.toolMs)}` : ""}` : "0",
    cost: fmtCost(costOf([t])) || "—",
    noUsage: t.usageStatus === "unavailable",
    status: t.status,
  }));
}
