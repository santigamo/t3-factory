// Pure helpers for the run list (level 1). Input: summaries from GET /api/runs-summary.
import { CI_STEP_RE, fmtNum, fmtPct, shortModelName, withoutReserve } from "./format.js";

export const STAGE_LABEL = {
  preflight: "01 Encargo",
  implementation: "02 Taller",
  validation: "03 Pruebas",
  review: "04 Inspección",
};

// The steps a person sees: each says what it does, the same in every run, and what came out of it goes next
// to it. One can stand for several of the workflow's (`members`): the small checks nobody follows one by one.
// `lead`: whose result tells how it went, the first that ran.
export const STEP_GROUPS = [
  { id: "tech-lead", label: "Planificar" },
  { id: "tech-lead-fix", label: "Corregir el plan" },
  { id: "validar-plan", label: "Validar el plan", members: ["cargar-politica", "leer-plantilla-pr", "verificar-handoff", "verificar-handoff-2", "aplicar-politica"] },
  { id: "detectar-conflictos", label: "Buscar choques con otros PR" },
  { id: "advise-blockers", label: "Consultar al asesor" },
  { id: "revision-humana", label: "Decidir cómo seguir" },
  { id: "prepare-worktree", label: "Preparar la rama" },
  { id: "implement", label: "Escribir el código" },
  ...["", "-2", "-3"].flatMap((n) => [
    { id: `ampliacion${n}`, label: "Ampliar el alcance", members: ["juzgar", "asesorar", "preguntar", "aplicar"].map((x) => `${x}-ampliacion${n}`), lead: [`aplicar-ampliacion${n}`, `asesorar-ampliacion${n}`] },
    { id: `ampliar-alcance${n}`, label: "Decidir si se amplía" },
    { id: `implement-ampliado${n}`, label: "Seguir con el código" },
  ]),
  { id: "verify-diff", label: "Revisar qué archivos cambió" },
  { id: "cleanup", label: "Limpiar el código", members: ["preparar-limpieza", "cleanup", "aplicar-limpieza"], lead: ["aplicar-limpieza", "cleanup"] },
  { id: "checks", label: "Pasar los checks", members: ["checks", "fingerprint-after"] },
  { id: "draft-pr", label: "Abrir el PR" },
  { id: "probar-trozos", label: "Ver qué protegen los tests" },
  { id: "wait-ci", label: "Esperar a la CI" },
  { id: "review-panel", label: "Revisar el código", members: ["preparar-inspeccion", "review-panel"], lead: ["review-panel"] },
  { id: "filter-findings", label: "Comprobar los hallazgos" },
  { id: "decidir-hallazgos", label: "Decidir qué se arregla", members: ["preguntar-hallazgos", "decidir-hallazgos", "agrupar-menores", "aplicar-decisiones"], lead: ["aplicar-decisiones"] },
];
const GROUP_OF = new Map(STEP_GROUPS.flatMap((g) => (g.members || [g.id]).map((m) => [m, g])));

export function stepGroup(name) {
  if (!name) return null;
  name = withoutReserve(name);
  if (name.startsWith("advise-blocker")) return GROUP_OF.get("advise-blockers");
  if (CI_STEP_RE.test(name)) return GROUP_OF.get("wait-ci");
  if (/^(?:revisor|reintento)-/.test(name)) return GROUP_OF.get("review-panel");
  if (/^(?:(?:re)?verificar-(?:hallazgos|arreglos)|segunda-opinion)-/.test(name)) return GROUP_OF.get("filter-findings");
  if (name === "reagrupar-menores") return GROUP_OF.get("agrupar-menores");
  return GROUP_OF.get(name) || null;
}

export function stepLabel(name) {
  return stepGroup(name)?.label || name || "";
}

export const TIPO_LABEL = { fix: "Fix", feature: "Feature", ui: "UI", ops: "Ops", docs: "Docs", refactor: "Refactor" };
export const BEAD_TYPE_LABEL = { bug: "Bug", feature: "Feature", task: "Tarea", epic: "Épica", chore: "Mantenimiento" };

const ACTIVE = new Set(["running", "waiting"]);

// The Tech Lead returned the task as out of scope: stopped on purpose, for the supervisor to decide.
export function isReturned(run) {
  return run.status === "stopped" && /^fuera de alcance/i.test(String(run.reason || ""));
}

export function isQueued(run) {
  return run.status === "stopped" && /encolad/i.test(String(run.reason || ""));
}

// "needs_you" | "running" | "paused" | "done" | "queued" | "returned" | "failed" | "cancelled"
export function runState(run) {
  if (run.needsYou) return "needs_you";
  if (ACTIVE.has(run.status)) return "running";
  if (run.status === "paused") return "paused";
  if (run.status === "completed") return "done";
  if (run.status === "cancelled") return "cancelled";
  // Returned first: its reason is the Tech Lead's free text, which may well say "encolado".
  if (isReturned(run)) return "returned";
  if (isQueued(run)) return "queued";
  if (run.status === "stopped" || run.status === "failed") return "failed";
  return "done";
}

// At most two chips: what it is, and one warning (customer impact beats risk 2).
export function runChips(run) {
  const chips = [];
  const tipo = run.ficha?.tipo ? TIPO_LABEL[run.ficha.tipo] || run.ficha.tipo : null;
  const beadType = run.bead?.issueType ? BEAD_TYPE_LABEL[run.bead.issueType] || run.bead.issueType : null;
  if (tipo || beadType) chips.push({ label: tipo || beadType, tone: "neutral" });
  if (run.ficha?.impacto === "cliente") chips.push({ label: "Cliente", tone: "warn" });
  // A returned task has no plan, so no risk (the policy step still computed one).
  else if (run.riskLevel === 2 && !isReturned(run)) chips.push({ label: "Riesgo 2", tone: "warn" });
  return chips;
}

// Strip the engine prefix "Pruebas stopped: " so the reason reads on its own.
export function shortReason(reason) {
  return String(reason || "")
    .replace(/^[\wÀ-ÿ ]+ (stopped|failed|cancelled): /i, "")
    .trim();
}

export function statusLine(run) {
  const state = runState(run);
  if (state === "running" || state === "needs_you") {
    if (!run.current) return "";
    const stage = STAGE_LABEL[run.current.stage] || run.current.stage;
    const step = stepLabel(run.current.step);
    return step ? `${stage} › ${step}` : stage;
  }
  if (state === "done") {
    const n = run.outcome?.changedFiles;
    const files = n ? ` · ${n} ${n === 1 ? "archivo" : "archivos"}` : "";
    const pr = run.outcome?.prNumber ? `PR #${run.outcome.prNumber}` : "PR";
    switch (run.outcome?.estado) {
      case "ci_passed":
        return `${pr} en borrador · CI en verde${files}`;
      case "pr_ready":
        return `${pr} en borrador · sin CI${files}`;
      case "committed_local":
        return `Commit local, sin PR${files}`;
      case "local_validation_passed":
        return `Validado en local${files}`;
      default:
        return "Completado";
    }
  }
  if (state === "cancelled") return run.reason ? `Cancelado: ${shortReason(run.reason)}` : "Cancelado";
  if (state === "queued") return `Encolado: ${shortReason(run.reason)}`;
  if (state === "returned") {
    // "fuera de alcance (épica sin partir): why" -> "Devuelto · épica sin partir: why"
    const r = String(run.reason || "");
    const m = /^fuera de alcance(?: \(([^)]*)\))?:?\s*/i.exec(r);
    const rest = r.slice(m ? m[0].length : 0);
    return `Devuelto · ${m?.[1] || "fuera de alcance"}${rest ? `: ${shortReason(rest)}` : ""}`;
  }
  if (state === "paused") return `Pausado${run.reason ? `: ${shortReason(run.reason)}` : ""} · se puede reanudar`;
  return shortReason(run.reason) || "Parado";
}

const ts = (iso) => (iso ? Date.parse(iso) || 0 : 0);
// Deadlines: unknown or invalid sorts last.
const deadlineMs = (iso) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : Infinity;
};

// One group per task (bead): newest attempt first. Runs without a task id stand alone.
export function groupByTask(runs) {
  const groups = new Map();
  for (const r of runs) {
    const k = r.taskId || `run:${r.runId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => ts(b.startedAt) - ts(a.startedAt));
    out.push({ key, head: list[0], attempts: list });
  }
  out.sort((a, b) => ts(b.head.startedAt) - ts(a.head.startedAt));
  return out;
}

export function matchesQuery(run, query) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [run.taskId, run.title, run.key, run.runId].some((v) => String(v || "").toLowerCase().includes(q));
}

// Splits summaries into "Te esperan" and the tabbed list. Every run lands in exactly one
// place: a task whose latest visible attempt waits on you lives only in "Te esperan".
export function buildListModel(runs, { tab = "active", query = "", showCancelled = false } = {}) {
  const visible = runs.filter((r) => matchesQuery(r, query) && (showCancelled || r.status !== "cancelled"));

  // Real attempt number of each run within its task, over the task's full history.
  const attemptOf = new Map();
  const totalByTask = new Map();
  const cancelledByTask = new Map();
  for (const g of groupByTask(runs)) {
    const ordered = [...g.attempts].reverse();
    ordered.forEach((r, i) => attemptOf.set(r.runId, i + 1));
    totalByTask.set(g.key, ordered.length);
    cancelledByTask.set(g.key, ordered.filter((r) => r.status === "cancelled").length);
  }

  const visibleGroups = groupByTask(visible);
  const waitingTasks = new Set(visibleGroups.filter((g) => g.head.needsYou).map((g) => g.key));
  const waiting = visible
    .filter((r) => r.needsYou)
    .sort((a, b) => deadlineMs(soonestDeadline(a)) - deadlineMs(soonestDeadline(b)));
  const groups = groupByTask(visible.filter((r) => !r.needsYou)).filter((g) => !waitingTasks.has(g.key));

  const byTab = {
    // A paused run is still alive (it resumes): it belongs with the running ones.
    active: groups.filter((g) => ["running", "paused"].includes(runState(g.head))),
    finished: groups.filter((g) => !["running", "paused"].includes(runState(g.head))),
    all: groups,
  };
  return {
    waiting,
    counts: { active: byTab.active.length, finished: byTab.finished.length, all: byTab.all.length },
    groups: byTab[tab] || byTab.all,
    attemptOf,
    totalByTask,
    hiddenCancelled: showCancelled ? new Map() : cancelledByTask,
  };
}

export function soonestDeadline(run) {
  const ds = (run.waits || []).map((w) => w.deadline).filter((d) => Number.isFinite(deadlineMs(d)));
  ds.sort((a, b) => deadlineMs(a) - deadlineMs(b));
  return ds[0] || null;
}

export function fmtDuration(ms) {
  if (ms == null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function runDurationMs(run, nowMs) {
  if (run.durationMs != null) return run.durationMs;
  const start = ts(run.startedAt);
  return start ? Math.max(0, nowMs - start) : null;
}

// "caduca en 1d 4h" style countdown; `urgent` under 6 hours.
export function deadlineInfo(iso, nowMs) {
  const at = deadlineMs(iso);
  if (!Number.isFinite(at)) return null;
  const left = at - nowMs;
  if (left <= 0) return { label: "caducada", urgent: true };
  return { label: `caduca en ${fmtDuration(left).replace(/ \d+s$/, "")}`, urgent: left < 6 * 3600 * 1000 };
}

const DAY_MS = 24 * 3600 * 1000;

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function dayLabel(iso, nowMs) {
  const t = ts(iso);
  if (!t) return "Sin fecha";
  const diff = Math.round((startOfDay(nowMs) - startOfDay(t)) / DAY_MS);
  if (diff === 0) return "Hoy";
  if (diff === 1) return "Ayer";
  return new Date(t).toLocaleDateString("es-ES", { day: "numeric", month: "short" });
}

export function timeOfDay(iso) {
  const t = ts(iso);
  return t ? new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }) : "";
}

// Consecutive day sections for a list of groups already sorted newest first.
export function sectionsByDay(groups, nowMs) {
  const sections = [];
  for (const g of groups) {
    const label = dayLabel(g.head.startedAt, nowMs);
    const last = sections[sections.length - 1];
    if (last && last.label === label) last.groups.push(g);
    else sections.push({ label, groups: [g] });
  }
  return sections;
}

// Hash routes: #/  ·  #/run/<id>  ·  #/run/<id>/<step>
const safeDecode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

export function parseRoute(hash) {
  const path = String(hash || "").replace(/^#\/?/, "").split("?")[0];
  const parts = path.split("/").filter(Boolean).map(safeDecode);
  if (parts[0] === "run" && parts[1]) return { view: "run", runId: parts[1], step: parts[2] || null };
  return { view: "list" };
}

export function routeHash(route) {
  if (route.view === "run" && route.runId) {
    return `#/run/${encodeURIComponent(route.runId)}${route.step ? `/${encodeURIComponent(route.step)}` : ""}`;
  }
  return "#/";
}

// List tab from "#/?tab=finished"; null when the URL doesn't say.
export function tabFromHash(hash) {
  const t = new URLSearchParams(String(hash || "").split("?")[1] || "").get("tab");
  return ["active", "finished", "all"].includes(t) ? t : null;
}

// The three stations a run goes through today, as a compact track for its list row.
// Returns null for runs recorded before stages existed, so the row shows no track at all.
// The states and words mirror stageStatusOf/STAGE_STATUS_WORD in runDetail.js: the list and
// the run page must never disagree about the same run (a test checks the words match).
export const TRACK_STATIONS = [
  { id: "preflight", label: "Encargo" },
  { id: "implementation", label: "Taller" },
  { id: "validation", label: "Pruebas" },
];

export const TRACK_STATE_WORD = {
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

// Only the station that needs attention keeps its name; the rest collapse to their icon.
const TRACK_EXPANDED = new Set(["running", "waiting", "paused", "failed", "queued", "returned"]);

function runIsActive(run) {
  return Boolean(run.needsYou) || ["running", "waiting", "paused"].includes(run.status);
}

// Same rule as the run detail: the Encargo returned the task only if nothing after it ran.
function laterStageRan(run) {
  return (run.stages || []).some((s) => s.id !== "preflight" && s.status && s.status !== "pending");
}

function trackState(stage, run) {
  const cs = stage.status;
  // The Encargo finished its job, which was to return the task: not a green "done".
  if (cs === "completed" && stage.id === "preflight" && isReturned(run) && !laterStageRan(run)) return "returned";
  if (cs === "completed") return "done";
  if (cs === "cancelled") return "cancelled";
  if (cs === "stopped" && isQueued(run)) return "queued";
  if (cs === "stopped" || cs === "failed") return "failed";
  if (cs === "running" || cs === "waiting" || cs === "paused") {
    // A child still marked live under a run that already ended did not keep going.
    if (!runIsActive(run)) return run.status === "cancelled" ? "cancelled" : isQueued(run) ? "queued" : "failed";
    // Only the human gate is "te espera"; a child waiting on an agent turn is just running.
    if (run.needsYou && run.current?.stage === stage.id) return "waiting";
    if (cs === "paused" || run.status === "paused") return "paused";
    return "running";
  }
  return "pending";
}

function unstartedState(run) {
  if (runIsActive(run)) return "pending";
  if (run.status === "completed") return "notneeded";
  return run.status === "cancelled" ? "cancelled" : "skipped";
}

export function stageTrack(run) {
  const stages = Array.isArray(run?.stages) ? run.stages : [];
  if (stages.length === 0) return null;
  // Retries can repeat a stage; the last child is the one that counts.
  const byId = new Map(stages.map((s) => [s.id, s]));
  // Only the repos whose policy asks for a review have this station.
  const stations = byId.has("review") ? [...TRACK_STATIONS, { id: "review", label: "Inspección" }] : TRACK_STATIONS;
  return stations.map((st) => {
    const stage = byId.get(st.id);
    const state = stage ? trackState(stage, run) : unstartedState(run);
    const word = TRACK_STATE_WORD[state];
    const dur = stage?.durationMs != null ? fmtDuration(stage.durationMs) : "";
    return {
      ...st,
      state,
      word,
      expanded: TRACK_EXPANDED.has(state),
      durationMs: stage?.durationMs ?? null,
      title: `${STAGE_LABEL[st.id]} · ${word}${dur ? ` ${dur}` : ""}`,
    };
  });
}

// A run's token use in one line for the task list, and the split by model for its tooltip.
// Input is the total sent (cache included) so the cache share reads against it; the tooltip also
// gives the new (uncached) input, which is what the run detail counts.
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function usageParts(u, floor = false) {
  const ge = floor ? "≥ " : "";
  const parts = [];
  if (u.inputTokens != null) parts.push(`entrada ${ge}${fmtNum(u.inputTokens)}`);
  if (u.cacheHitRatio != null) parts.push(`${fmtPct(u.cacheHitRatio)} caché`);
  if (u.outputTokens != null) parts.push(`salida ${ge}${fmtNum(u.outputTokens)}`);
  if (u.speedTps != null) parts.push(`${Math.round(u.speedTps)} tok/s`);
  return parts;
}

export function usageLine(usage) {
  if (!usage) return null;
  if (usage.inputTokens == null) {
    return usage.turns ? { text: "uso de tokens no registrado por el proveedor", title: "" } : null;
  }
  const text = usageParts(usage, usage.usageIncomplete).join(" · ");
  const models = Object.entries(usage.byModel || {})
    .filter(([, m]) => m)
    .sort(([, a], [, b]) => (b.inputTokens || 0) - (a.inputTokens || 0))
    .map(([name, m]) => {
      const parts = m.inputTokens != null ? usageParts(m) : ["sin uso registrado"];
      return `${shortModelName(name)}: ${parts.join(" · ")} · ${plural(m.turns || 0, "turno", "turnos")}`;
    });
  const fresh = Math.max(0, (usage.inputTokens || 0) - (usage.cachedInputTokens || 0));
  const extra = [
    `tokens nuevos de entrada (sin caché) ${fmtNum(fresh)}`,
    usage.reasoningTokens ? `razonamiento ${fmtNum(usage.reasoningTokens)}` : null,
    usage.toolCalls ? plural(usage.toolCalls, "llamada a herramientas", "llamadas a herramientas") : null,
    usage.speedTps != null ? "velocidad: en Claude, de generación; en otros proveedores, de su última respuesta" : null,
    usage.usageIncomplete ? "algún turno no registró su uso: los tokens son un mínimo" : null,
    usage.source === "frozen" ? "datos congelados del run (sin velocidad)" : null,
  ].filter(Boolean);
  return { text, title: [...models, ...extra].join("\n") };
}
