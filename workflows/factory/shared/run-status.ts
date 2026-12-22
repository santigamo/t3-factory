// Where a run is and what it needs, for whoever supervises it: one small answer instead of reading the run,
// its children and its files each time. Read-only: it answers nothing and moves nothing.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readRunJson } from "./final.ts";
import { getRunDir } from "./telemetry.ts";

// Anything else is an end, known or not: staying quiet about a state nobody foresaw is the worst answer.
const ACTIVE = new Set(["running", "waiting", "paused"]);
const STAGE = { "pre-check": "Encargo", implementation: "Taller", validation: "Pruebas", review: "Inspección" };

// The questions only a person answers, by the group in their name (`<group>.<id>`): what to read before asking them
// and where the skill says how to answer.
const QUESTIONS = [
  { re: /^revision-humana\./, files: ["blockers.json", "advice.json", "handoff.json"], skill: "4" },
  { re: /^ampliar-alcance(?:-\d)?\./, files: ["ampliacion-pendiente.json"], skill: "4b" },
  { re: /^decidir-hallazgos\./, files: ["hallazgos-pendientes.json"], skill: "4c" },
];

const openQuestions = (steps) => steps.filter((s) => (s.status === "running" || s.status === "waiting") && QUESTIONS.some((q) => q.re.test(s.name)));
const ms = (iso) => Date.parse(iso || "") || 0;

// As short as it can be answered: which words T3 takes, and which of them need a reason.
function doubt(run, name) {
  const request = (run.questions || []).find((q) => q.name === name)?.request || {};
  const details = Array.isArray(request.choiceDetails) ? request.choiceDetails : [];
  return {
    wait: name,
    id: request.data?.factory?.id ?? name.slice(name.indexOf(".") + 1),
    pregunta: request.title || null,
    opciones: Array.isArray(request.choices) ? request.choices : [],
    ...(details.some((d) => d.requireReason) ? { conMotivo: details.filter((d) => d.requireReason).map((d) => d.value) } : {}),
  };
}

function finalSummary(rootRunId) {
  const f = readRunJson(rootRunId, "artifacts/final.json");
  if (!f) return null;
  return {
    estado: f.estado,
    listoParaMerge: f.listoParaMerge,
    bloqueosMerge: f.bloqueosMerge,
    motivosAprobacion: f.motivosAprobacion,
    ...(f.stopReason ? { stopStage: f.stopStage, stopReason: f.stopReason } : {}),
    ...(f.fueraDeAlcance ? { fueraDeAlcance: f.fueraDeAlcance } : {}),
    pr: f.pr ? { number: f.pr.number, url: f.pr.url, commitSha: f.pr.commitSha } : null,
    ...(f.inspeccion ? { inspeccion: { veredicto: f.inspeccion.veredicto, confirmados: f.inspeccion.confirmados.length, sinComprobar: f.inspeccion.sinComprobar.length } } : {}),
    ...(f.vuelta ? { vuelta: { estado: f.vuelta.estado, motivo: f.vuelta.motivo } } : {}),
    ...(f.sinSubir ? { sinSubir: f.sinSubir } : {}),
    ...(f.avisos?.length ? { avisos: f.avisos } : {}),
    archivo: join(getRunDir(rootRunId), "artifacts", "final.json"),
  };
}

// `show(runId)` is `t3 workflow show --json`: { run, steps }. `atencion` says whether somebody has to do
// something now; `clave` names that very moment, so a second wait can go past it.
export function runStatus(rootRunId, show) {
  const root = show(rootRunId);
  if (root.run.parentRunId) throw new Error(`${rootRunId} es una etapa de ${root.run.parentRunId}: usa ese id`);
  if (root.run.workflow !== "factory") throw new Error(`${rootRunId} no es un run de la factory (${root.run.workflow})`);
  const base = { rootRunId, titulo: root.run.title, desde: root.run.startedAt };
  if (!ACTIVE.has(root.run.status)) {
    const estado = { completed: "terminado", cancelled: "cancelado" }[root.run.status] || "detenido";
    const final = finalSummary(rootRunId);
    const siguiente = estado === "cancelado" ? "Nada: se canceló." : final ? "Lee final.json y cuéntalo (sección 7 de la skill)." : "No dejó final.json: mira `t3 workflow show`.";
    return { ...base, estado, atencion: true, clave: `fin:${root.run.status}`, detalle: root.run.detail || null, final, siguiente };
  }
  // The root invokes one stage at a time: the last one started is where the run is.
  const last = root.steps.filter((s) => s.name.endsWith("/start") && typeof s.result === "string").sort((a, b) => ms(a.startedAt) - ms(b.startedAt)).at(-1);
  const child = last ? show(last.result) : null;
  const at = child && ACTIVE.has(child.run.status) ? child : null;
  const step = at?.steps.findLast((s) => s.status === "running") || at?.steps.at(-1) || null;
  const where = { ...base, etapa: at ? STAGE[at.run.workflow] || at.run.workflow : null, paso: step?.name || null, pasoDesde: step?.startedAt || null };
  const paused = [root, at].find((r) => r?.run.status === "paused");
  if (paused) {
    const failed = paused.steps.findLast((s) => s.status === "failed");
    return {
      ...where,
      paso: failed?.name || where.paso,
      estado: "pausado",
      atencion: true,
      clave: `pausa:${paused.run.runId}:${paused.run.pauses ?? 0}:${failed?.name || ""}:${failed?.endedAt || ""}`,
      detalle: paused.run.detail || failed?.detail || null,
      reanudar: `t3 workflow resume ${paused.run.runId}`,
      siguiente: "Mira por qué se paró antes de reanudar (sección 7: «Paused, not stopped»).",
    };
  }
  const abiertas = at ? openQuestions(at.steps) : [];
  if (abiertas.length) {
    const q = QUESTIONS.find((x) => x.re.test(abiertas[0].name));
    const grupo = abiertas[0].name.split(".")[0];
    const dir = join(getRunDir(rootRunId), "artifacts");
    return {
      ...where,
      paso: grupo,
      estado: "espera_persona",
      atencion: true,
      // With the ones still open in it: answering only some leaves another moment to attend to.
      clave: `pregunta:${at.run.runId}:${abiertas.map((s) => s.name).sort().join(",")}`,
      pregunta: {
        grupo,
        run: at.run.runId,
        abiertaDesde: abiertas.map((s) => s.startedAt).sort()[0],
        dudas: abiertas.map((s) => doubt(at, s.name)),
        archivos: q.files.map((f) => join(dir, f)).filter((p) => existsSync(p)),
      },
      siguiente: `Pregunta a la persona y manda exactamente su respuesta (sección ${q.skill} de la skill).`,
    };
  }
  return { ...where, estado: "en_marcha", atencion: false, clave: null, siguiente: "Nada por ahora." };
}

// Waits until somebody has to do something, or `timeoutMs` passes. `skip`: a `clave` already dealt with (a
// question just answered can still look open for a moment). T3 going away for a while (a restart) is not
// the run's end: only `maxFailures` readings in a row are an error.
export async function waitForAttention(rootRunId, { show, sleep, now = Date.now, timeoutMs, everyMs, skip = null, maxFailures = 10, onChange = () => {} }) {
  const end = now() + timeoutMs;
  let failures = 0;
  let seen = null;
  let status = null;
  for (;;) {
    try {
      status = runStatus(rootRunId, show);
      failures = 0;
    } catch (err) {
      if (!err?.transient || ++failures >= maxFailures) throw err;
    }
    if (status) {
      const place = `${status.estado}/${status.etapa}/${status.paso}`;
      if (place !== seen) onChange(status);
      seen = place;
      if (status.atencion && status.clave !== skip) return { ...status, agotado: false };
    }
    const left = end - now();
    if (left <= 0) {
      if (!status) throw new Error("T3 no respondió en todo el tiempo de espera");
      return { ...status, agotado: true, ...(failures ? { sinRespuesta: true } : {}) };
    }
    await sleep(Math.min(everyMs, left));
  }
}
