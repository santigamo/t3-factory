// Pure helpers for the run view (level 2): stages -> steps, each with a status in words
// and a one-line summary, so the collapsed view already says what happened.
import { allStepsOf, findStep, liveElapsedMs, modelName, reserveTag, shortModelName, turnsOf, withoutReserve } from "./format.js";
import { STAGE_LABEL, STEP_GROUPS, stepGroup, stepLabel } from "./runList.js";
import { costOf, statsOf } from "./cost.js";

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

const notItsDoing = (r) => r?.checkAjeno === true;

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
  // Called to fix a check, "blocked, but it is not this change's doing" is an answer the workflow takes.
  if (notItsDoing(r) && live.status === "completed" && ctx.stageCompleted) return "completed";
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
  passing: () => "en verde",
  failing: (r) => `en rojo: ${(r.failing || []).map((c) => c.name).join(", ")}`,
  pending: () => "aún sin terminar",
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

const VEREDICTOS = { revisar: "necesita una decisión", yaResuelto: "ya estaba resuelto", fueraDeAlcance: "fuera de alcance" };

// An option's text inside a sentence, but never an acronym's ("CI en verde").
const inSentence = (t) => String(t || "").replace(/^\p{Lu}(?=\p{Ll})/u, (c) => c.toLowerCase());

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// One line that says what the step concluded, shown next to its title.
export function stepSummary(id, result, status, fixedLater = false) {
  const r = result && typeof result === "object" ? result : null;
  if (id === "leer-plantilla-pr" && status === "completed") {
    return r?.path ? `${r.path} · ${plural(r.headings?.length || 0, "sección", "secciones")}` : "el repo no tiene plantilla con secciones ##: formato propio";
  }
  if (!r) return "";
  if (id === "advise-blockers") {
    if (!Array.isArray(r) || !r.length) return "";
    if (r.length > 1) return `${r.length} dudas`;
    return r[0].ok === false || r[0].sustituida ? "sin segunda opinión" : `recomienda ${inSentence(r[0].opcionRecomendada)}`;
  }
  switch (id) {
    case "cargar-politica":
      if (r.error) return r.error;
      return r.source === "inferred" ? "deducida del repo" : "la del repo";
    case "tech-lead":
    case "tech-lead-fix": {
      if (r.veredicto === "fueraDeAlcance") {
        const m = FUERA_DE_ALCANCE_MOTIVOS[r.fueraDeAlcance?.motivo];
        return `fuera de alcance${m ? `: ${m}` : ""}`;
      }
      const n = Array.isArray(r.bloqueantes) ? r.bloqueantes.length : 0;
      if (r.veredicto === "revisar" && n) return `${plural(n, "duda", "dudas")} por decidir`;
      const what = r.veredicto === "implementar" ? plural(r.allowedPaths?.length || 0, "archivo", "archivos") : VEREDICTOS[r.veredicto] || r.veredicto || "sin veredicto";
      return `${what}${n ? `, ${plural(n, "duda", "dudas")}` : ""}`;
    }
    case "verificar-handoff":
    case "verificar-handoff-2":
      if (r.ok) return "plan coherente";
      if (status !== "completed") return plural(r.errores?.length || 0, "error", "errores");
      return `${plural(r.errores?.length || 0, "error", "errores")}, ${fixedLater ? (r.errores?.length === 1 ? "corregido después" : "corregidos después") : "en corrección"}`;
    case "aplicar-politica": {
      if (r.viabilidad?.ok === false) return "el plan no puede pasar Pruebas";
      const parts = [];
      if (r.riskLevel != null) parts.push(`riesgo ${r.riskLevel}`);
      if (Array.isArray(r.requiredChecks)) parts.push(plural(r.requiredChecks.length, "check", "checks"));
      return parts.join(", ");
    }
    case "detectar-conflictos":
      if (r.status === "clear") return `ninguno (${plural(r.openPrCount ?? 0, "PR abierto", "PR abiertos")})`;
      if (r.status === "conflict") {
        const prs = r.conflicts || [];
        const parked = prs.length > 0 && prs.every((c) => c.parked);
        return `coincide con ${prs.map((c) => `el #${c.number}`).join(", ")}${parked ? (prs.length === 1 ? ", aparcado" : ", aparcados") : ""}`;
      }
      return "sin comprobar";
    case "revision-humana": {
      const v = r.value && typeof r.value === "object" ? r.value : r;
      if (v.accion === "parar") return "parar";
      if (v.accion === "cerrar") return "cerrar la tarea";
      const d = v.decisiones || [];
      return d.length > 1 ? `${d.length} respuestas` : d.length ? inSentence(d[0].respuesta) : v.accion ? "adelante" : "";
    }
    case "ampliar-alcance":
    case "ampliar-alcance-2":
    case "ampliar-alcance-3":
      return { ampliar: "sí", parar: "no" }[(r.value || r).accion] || "";
    case "preparar-limpieza":
      return r.hacer ? `${plural(r.archivos?.length || 0, "archivo", "archivos")}, ${plural(r.lineas || 0, "línea nueva", "líneas nuevas")}` : `no hacía falta: ${r.motivo}`;
    case "cleanup":
      return r.cambios?.length ? `${plural(r.cambios.length, "archivo retocado", "archivos retocados")}` : "nada que quitar";
    case "aplicar-limpieza":
      return { aplicada: "se queda", sin_cambios: "sin cambios", descartada: `descartada: ${r.limpieza?.motivo}` }[r.limpieza?.estado] || "";
    case "probar-trozos":
      if (r.estado !== "comprobada") return `sin comprobar: ${r.motivo}`;
      return [
        `${r.detectadas} de ${plural(r.partes, "parte protegida", "partes protegidas")}`,
        r.sinDetectarTotal && `${r.sinDetectarTotal} sin proteger`,
        r.sinCargar?.length && plural(r.sinCargar.length, "archivo sin cargar", "archivos sin cargar"),
        r.sinProbar && `${r.sinProbar} sin probar`,
      ].filter(Boolean).join(" · ");
    case "prepare-worktree":
      return r.branch || "";
    case "implement":
    case "implement-ampliado":
    case "implement-ampliado-2":
      if (notItsDoing(r) && status === "completed") return "el check no falla por este cambio";
      return r.estado === "ampliar" ? `pide ${plural(r.ampliaciones?.length || 0, "archivo más", "archivos más")}` : r.estado === "implementado" ? "terminado" : r.estado || "";
    case "juzgar-ampliacion":
    case "juzgar-ampliacion-2":
    case "juzgar-ampliacion-3": {
      const n = (via) => (r.items || []).filter((i) => (i.abierta ? "abierta" : i.via) === via).length;
      return [n("abierta") && `${n("abierta")} en lo que abriste`, n("juez") && `${n("juez")} sin preguntar`, n("asesor") && `${n("asesor")} al asesor`, n("humano") && `${n("humano")} a una persona`].filter(Boolean).join(", ") || "nada que ampliar";
    }
    case "asesorar-ampliacion":
    case "asesorar-ampliacion-2":
    case "asesorar-ampliacion-3": {
      if (r.sinRespuesta) return "sin respuesta: decide una persona";
      const d = r.decisiones || [];
      return `${d.filter((x) => x.veredicto === "consecuencia_directa").length} de ${d.length} aprobados`;
    }
    case "aplicar-ampliacion":
    case "aplicar-ampliacion-2":
    case "aplicar-ampliacion-3":
      return plural(r.scopeExpansions?.length || 0, "archivo ampliado", "archivos ampliados");
    case "verify-diff":
      if (r.ok) return `${plural(r.changedPaths?.length || 0, "archivo", "archivos")}, ${r.changedPaths?.length === 1 ? "previsto" : "todos previstos"}`;
      return r.violations?.length ? plural(r.violations.length, "problema", "problemas") : "fuera del alcance";
    case "checks": {
      if (!Array.isArray(r.results)) return "";
      const bad = r.results.find((c) => !c.ok);
      if (bad) return `falló ${bad.command}`;
      return `${r.results.length} de ${r.results.length} bien`;
    }
    case "fingerprint-after":
      return r.ok ? "árbol intacto" : "el árbol cambió tras los checks";
    case "draft-pr":
      if (r.ok === false) return r.error || "no se publicó";
      if (!r.publish) return "";
      return r.publish.prNumber ? `#${r.publish.prNumber}, en borrador` : "commit local, sin PR";
    case "preparar-inspeccion":
      return `nivel ${r.nivel}, ${plural(r.seats?.length || 0, "revisor", "revisores")}`;
    case "review-panel":
      return `${r.asientos?.length ? `${plural(r.asientos.length, "revisor", "revisores")}, ` : ""}${plural(r.hallazgos || 0, "hallazgo", "hallazgos")}${r.descartados?.length ? `, ${plural(r.descartados.length, "descartado", "descartados")}` : ""}${r.asientos?.some((a) => !a.ok) ? `, sin respuesta de ${r.asientos.filter((a) => !a.ok).map((a) => a.id).join(", ")}` : ""}`;
    case "agrupar-menores":
      return r.sinRespuesta ? "sin respuesta: los menores se quedan en el informe" : "";
    case "aplicar-decisiones": {
      if (r.arbolIntacto === false) return "no vuelve nada: el código cambió después de revisarlo";
      const parts = [r.arreglar?.length && `${plural(r.arreglar.length, "vuelve", "vuelven")} al Taller`, r.menoresArreglar?.length && `${plural(r.menoresArreglar.length, "menor", "menores")} de paso`, r.aceptados?.length && plural(r.aceptados.length, "aceptado", "aceptados")];
      return parts.filter(Boolean).join(", ") || "nada que arreglar";
    }
    case "filter-findings": {
      const open = (r.confirmados?.length || 0) + (r.sinComprobar?.length || 0);
      if (r.veredicto === "limpia") return "ninguno grave";
      return `${r.veredicto === "incompleta" ? "inspección incompleta, " : ""}${plural(open, "grave sin resolver", "graves sin resolver")}`;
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

// The work of that round that is only in the worktree, and where.
export function leftBehind(run) {
  const left = run?.result?.final?.sinSubir;
  if (!left) return "";
  const what = left.total === null ? "No se pudo mirar si queda trabajo sin subir" : left.total === 1 ? "Queda 1 archivo sin subir" : `Quedan ${left.total} archivos sin subir`;
  return `. ${what} en ${left.worktree}`;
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
      const status = stepStatus(def, live, result, run, { ...ctx, stagePaused: childByStage[stage.id]?.status === "paused", stageHasChild: Boolean(childByStage[stage.id]), stageDetail: childByStage[stage.id]?.detail, stageCompleted: childByStage[stage.id]?.status === "completed" });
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
        threadId: live?.threadId || null,
        attempts: live?.attempts || 1,
        turns: turnsOf(live),
        // The Taller again: on a failed check, or on what the review found.
        again: isRework(childByStage[stage.id]) ? "rework" : isCheckFix(childByStage[stage.id]) ? "check" : null,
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
      // Of the pass shown, like its time: the others have their own line, and the statistics add them up.
      cost: costOf(rowsOfStage(run, stage.id, child?.runId).flatMap((r) => r.turns)),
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

// The passes the page leaves out because a later one took their place, or because the round back never reached the
// PR: what they did and where they failed is still there to read.
export function earlierPasses(run, topology) {
  const now = latestChildByStage(run);
  const shown = new Set(Object.values(now).map((c) => c.runId));
  const first = run?.input?.iteration || 1;
  return (run?.children || [])
    .filter((c) => STAGE_OF_CHILD[c.workflow] && STAGE_OF_CHILD[c.workflow] !== "preflight" && !shown.has(c.runId))
    .map((c) => {
      const id = STAGE_OF_CHILD[c.workflow];
      const alone = { ...run, status: c.status, detail: c.detail, openWaits: [], children: [c], childSteps: allStepsOf(run).filter((s) => s.childRunId === c.runId) };
      const trace = buildRunTrace(alone, topology);
      const stage = trace.stages.find((s) => s.id === id);
      if (!stage?.steps.length) return null;
      const round = isRework(c) ? first + 1 : first;
      // A second pass of the same round wrote its files over this one's.
      const overwritten = !isCheckFix(c) && (run.children || []).some((x) => x.workflow === c.workflow && isCheckFix(x) && isRework(x) === isRework(c));
      const steps = stage.steps.map((s) => ({ ...s, pass: isCheckFix(c) ? 2 : 1, round: reworkOf(run) ? round : null, overwritten }));
      const which = isRework(c) ? (isCheckFix(c) ? "arreglo de checks de la vuelta" : "vuelta tras la inspección") : isCheckFix(c) ? "arreglo de checks" : "primera pasada";
      return { key: c.runId, trace: { stages: [{ ...stage, label: `${stage.label}, ${which}`, steps }], focusStepId: null } };
    })
    .filter(Boolean);
}

const AGAIN_LABEL = { rework: "Arreglar lo encontrado", check: "Arreglar los checks" };
// What is going on wins over what is done; a check still to come keeps the group open.
const GROUP_STATUS = ["failed", "waiting", "paused", "running", "cancelled", "skipped", "pending"];

// The files the agent has edited so far, as T3 records them, inside its worktree.
export function filesInProgress(step, worktree) {
  if (!worktree || step.status !== "running") return [];
  const root = `${worktree.replace(/\/+$/, "")}/`;
  return [...new Set(step.turns.flatMap((t) => t.filesChanged || []))].filter((f) => f.startsWith(root)).map((f) => f.slice(root.length));
}

// A stage's steps as a person reads them (STEP_GROUPS), in the order they happen.
export function displaySteps(stage, trace) {
  const all = trace.stages.flatMap((s) => s.steps);
  const resultOf = (id) => asObject(all.find((s) => s.id === id)?.result);
  const byGroup = new Map();
  for (const step of stage.steps) {
    const group = stepGroup(step.id) || { id: step.id, label: step.label };
    if (!byGroup.has(group.id)) byGroup.set(group.id, { group, members: [] });
    byGroup.get(group.id).members.push(step);
  }
  const order = (id) => STEP_GROUPS.findIndex((g) => g.id === id);
  return [...byGroup.values()]
    .sort((a, b) => order(a.group.id) - order(b.group.id))
    .map(({ group, members }) => {
      const status = GROUP_STATUS.find((st) => members.some((m) => m.status === st)) || "completed";
      const ran = members.filter((m) => m.live);
      const lead =
        (status !== "completed" && members.find((m) => m.status === status)) ||
        (group.lead || []).map((id) => ran.find((m) => m.id === id)).find(Boolean) ||
        ran[0] ||
        members[0];
      let summary = status === "waiting" || status === "pending" ? "" : lead.summary;
      if (status === "completed" && group.id === "validar-plan") {
        // The first check of a plan that was corrected gave way to the second.
        const n = ran.filter((m) => !(m.id === "verificar-handoff" && ran.some((x) => x.id === "verificar-handoff-2"))).length;
        summary = plural(n, "comprobación bien", "comprobaciones bien");
      }
      if (status === "completed" && ["tech-lead", "tech-lead-fix"].includes(group.id) && lead.result?.veredicto === "implementar") {
        const risk = resultOf("aplicar-politica")?.riskLevel;
        if (risk != null) summary += `, riesgo ${risk}`;
      }
      const files = group.id.startsWith("implement") || lead.id === "cleanup" ? filesInProgress(lead, resultOf("prepare-worktree")?.path) : [];
      if (files.length) summary = plural(files.length, "archivo tocado", "archivos tocados");
      // Kept at first, and undone when a check failed with it.
      const undone = resultOf("checks")?.sinLimpieza;
      if (group.id === "cleanup" && undone) summary = `se deshizo: con ella fallaba ${undone.command}`;
      if (status === "completed" && group.id === "implement" && lead.result?.estado === "implementado") {
        const n = resultOf("verify-diff")?.changedPaths?.length;
        if (n) summary = plural(n, "archivo cambiado", "archivos cambiados");
      }
      const starts = ran.map((m) => m.startedAt).filter(Boolean).sort();
      const ends = ran.map((m) => m.endedAt);
      const endedAt = ends.length && ends.every(Boolean) ? [...ends].sort().at(-1) : null;
      const turns = members.flatMap((m) => m.turns);
      return {
        id: group.id,
        label: (group.id === "implement" && AGAIN_LABEL[lead.again]) || group.label,
        status,
        summary,
        members,
        lead,
        files,
        startedAt: starts[0] || null,
        endedAt,
        // Small checks run at different moments: the time between the first and the last says nothing.
        durationMs: ran.length > 1 ? ran.reduce((a, m) => a + (m.durationMs || 0), 0) : (lead.durationMs ?? null),
        turns,
        stats: statsOf(turns),
      };
    });
}

// What to say after a step's name: its result, or the state its icon already shows when there is none.
export function stepOutcome(step) {
  if (step.status === "completed") return step.summary;
  if (step.status === "pending") return "";
  if (step.status === "failed") return step.summary || STEP_STATUS_WORD.failed;
  return [STEP_STATUS_WORD[step.status], step.status === "running" ? step.summary : ""].filter(Boolean).join(", ");
}

// "2 min": under a second there is nothing to say.
export function stepElapsedMs(step, nowMs) {
  if (["pending", "skipped"].includes(step.status)) return null;
  const running = !step.endedAt;
  const ms = running && step.lead ? liveElapsedMs(step.lead.startedAt, step.lead.endedAt, step.lead.durationMs, nowMs) : step.durationMs;
  return ms != null && ms >= 1000 ? ms : null;
}

export function modelLabel(models) {
  const names = [...new Set((models || []).map(modelName).filter(Boolean))];
  return names.length > 1 ? `${names.length} modelos` : names[0] || "";
}

function rowName(name) {
  if (reserveTag(name)) return `${rowName(withoutReserve(name))}${reserveTag(name)}`;
  const label = stepLabel(name);
  const advisor = /^advise-blocker-(\d+)/.exec(name);
  if (advisor) return `${label}, duda ${advisor[1]}`;
  const seat = /^(revisor|reintento)-(.+)$/.exec(name);
  if (seat) return `${label}, ${seat[2]}${seat[1] === "reintento" ? " (reintento)" : ""}`;
  if (/^(re)?agrupar-menores$/.test(name)) return `${label}, menores${name.startsWith("re") ? " (reintento)" : ""}`;
  const second = /^segunda-opinion-(\d+)/.exec(name);
  if (second) return `${label}, segunda opinión ${second[1]}`;
  const verifier = /^(re)?verificar-(hallazgos|arreglos)-(\d+)/.exec(name);
  if (verifier) return `${label}${verifier[2] === "arreglos" ? ", arreglos" : ""} ${verifier[3]}${verifier[1] ? " (reintento)" : ""}`;
  return label;
}

// Every step with an agent, one by one and in every pass: a round back and a retry cost too.
function rowsOfStage(run, stageId, childRunId = null) {
  const childOf = new Map((run?.children || []).map((c) => [c.runId, c]));
  return allStepsOf(run)
    .filter((s) => turnsOf(s).length && (!childRunId || s.childRunId === childRunId) && (STAGE_OF_CHILD[childOf.get(s.childRunId)?.workflow] || STAGE_OF_CHILD[s.group] || STAGE_OF_CHILD[run.workflow]) === stageId)
    .sort((a, b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0))
    .map((s) => {
      const child = childOf.get(s.childRunId);
      const again = isRework(child) ? "rework" : isCheckFix(child) ? "check" : null;
      const label = (s.name === "implement" && AGAIN_LABEL[again]) || rowName(s.name);
      return { key: `${s.childRunId || ""}/${s.name}`, label: again === "rework" && s.name !== "implement" ? `${label}, otra vez` : label, turns: turnsOf(s) };
    });
}

// How long a stage worked, all its passes together.
function stageWorkedMs(run, stageId, nowMs) {
  const passes = (run?.children || []).filter((c) => STAGE_OF_CHILD[c.workflow] === stageId && c.startedAt);
  const own = !passes.length && STAGE_OF_CHILD[run?.workflow] === stageId ? [run] : passes;
  return own.length ? own.reduce((a, c) => a + (liveElapsedMs(c.startedAt, c.endedAt, c.durationMs, nowMs) || 0), 0) : null;
}

// The run's numbers: a row per step with an agent, a subtotal per stage, and the total.
export function runStats(run, trace, nowMs = Date.now()) {
  // Every stage that worked, even one the round back left out of the page until it runs again.
  const stages = Object.keys(STAGE_LABEL)
    .map((id) => ({ id, label: STAGE_LABEL[id], stage: trace.stages.find((s) => s.id === id) || null, rows: rowsOfStage(run, id).map((r) => ({ ...r, stats: statsOf(r.turns) })) }))
    .filter((s) => s.rows.length)
    .map((s) => {
      const all = s.rows.flatMap((r) => r.turns);
      return { ...s, cost: costOf(all), stats: statsOf(all), ms: stageWorkedMs(run, s.id, nowMs) };
    });
  const turns = stages.flatMap((s) => s.rows.flatMap((r) => r.turns));
  return { stages, total: statsOf(turns) };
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
  "probar-trozos": ["proteccion.json"],
  "wait-ci": ["ci.json"],
  "preparar-inspeccion": ["review/hechos.md"],
  "preguntar-hallazgos": ["hallazgos-pendientes.json"],
  "filter-findings": ["review.json"],
};

const ARTIFACT_LABEL = {
  "handoff.json": "Plan entregado (JSON)",
  "advice.json": "Consejos del asesor (JSON)",
  "policy.json": "Política aplicada (JSON)",
  "proteccion.json": "Qué protegen los tests (JSON)",
  "policy-ampliada.json": "Plan ampliado (JSON)",
  "ampliacion-pendiente.json": "Ampliación pedida (JSON)",
  "checkout.json": "Worktree (JSON)",
  "worker.json": "Informe del implementador (JSON)",
  "worker-2.json": "Informe del arreglo de checks (JSON)",
  "changes.patch": "Ver diff",
  "diff.json": "Revisión del diff (JSON)",
  "limpieza.json": "Limpieza (JSON)",
  "revision.json": "Decisión (JSON)",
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
  if (rel.startsWith("a1-") && ARTIFACT_LABEL[rel.slice(3)]) return `${ARTIFACT_LABEL[rel.slice(3)]}, primera pasada${suffix}`;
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

// `overwritten`: a step of a first pass whose files a second one replaced. Only its own copies (`a1-…`) are its.
export function artifactsForStep(stepId, artifacts, overwritten = false) {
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
  for (const last of STEP_ARTIFACTS[stepId] || STEP_ARTIFACTS[stepId.replace(/-\d$/, "")] || []) {
    const name = overwritten && stepId === "verify-diff" ? `a1-${last}` : last;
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
