#!/usr/bin/env node
// Where a factory run is and what it needs, for the agent that supervises it (0 tokens). Only `answer` changes anything.
//
//   bun run runs status <rootRunId>
//   bun run runs wait <rootRunId> [--timeout <minutes>] [--every <seconds>] [--skip <clave>]
//        returns when the run finishes, stops, pauses or asks a person, or when the time is up
//   bun run runs answer <rootRunId> --wait <pregunta.dudas[].wait> --choice "<one of opciones>" [--note "<words>"]
//        [--own "<the person's own answer>"] [--open <path>]... [--quality <calidad>]
//        sends a person's answer to one open question, exactly as they gave it
//
// Prints one JSON object. Exit: 0 somebody has to act (or, in `status`, it was read), 3 the time ran out
// with the run still going, 1 error, 2 wrong usage.
import { execFileSync } from "node:child_process";
import { FINDING_CHOICES, OWN, writeReason } from "../workflows/factory/shared/questions.ts";
import { CALIDADES } from "../workflows/factory/stages/preflight/human-review.ts";
import { runStatus, waitForAttention } from "../workflows/factory/shared/run-status.ts";

const USAGE = "Uso: runs status <rootRunId> | wait <rootRunId> [--timeout <minutos, 1-1440>] [--every <segundos, 5-600>] [--skip <clave>] | answer <rootRunId> --wait <pregunta> --choice <opción> [--note <texto>] [--own <respuesta>] [--open <ruta>]... [--quality <calidad>]";
const [cmd, ...rest] = process.argv.slice(2);

function usage(why) {
  console.error(`[error] ${why}\n${USAGE}`);
  process.exit(2);
}

const FLAGS = { status: [], wait: ["timeout", "every", "skip"], answer: ["wait", "choice", "note", "own", "open", "quality"] };
const opts = {};
const ids = [];
if (!Object.hasOwn(FLAGS, cmd ?? "")) usage(cmd ? `orden desconocida: ${cmd}` : "falta la orden");
for (let i = 0; i < rest.length; i++) {
  const m = /^--([a-z]+)(?:=(.*))?$/s.exec(rest[i]);
  if (!m) ids.push(rest[i]);
  else {
    const value = m[2] ?? rest[++i];
    if (!FLAGS[cmd].includes(m[1])) usage(`opción desconocida: --${m[1]}`);
    // After `=` anything goes: a note can start with two dashes.
    if (!value || (m[2] === undefined && value.startsWith("--"))) usage(`--${m[1]} necesita un valor`);
    if (m[1] === "open") (opts.open ??= []).push(value);
    else if (opts[m[1]] !== undefined) usage(`--${m[1]} está repetida`);
    else opts[m[1]] = value;
  }
}
if (ids.length !== 1 || !/^[A-Za-z0-9._-]+$/.test(ids[0])) usage("hace falta un solo rootRunId");
const whole = (name, def, min, max) => {
  if (opts[name] === undefined) return def;
  const n = Number(opts[name]);
  if (!Number.isInteger(n) || n < min || n > max) usage(`--${name} debe ser un entero entre ${min} y ${max}`);
  return n;
};
const timeoutMs = whole("timeout", 60, 1, 1440) * 60000;
const everyMs = whole("every", 20, 5, 600) * 1000;

// Not finding the run is final; anything else (the server restarting, a slow answer) may pass.
function show(runId) {
  let out;
  try {
    out = execFileSync("t3", ["workflow", "show", runId, "--json"], { encoding: "utf8", timeout: 30000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const why = String(err?.stderr || err?.message || err).trim().slice(0, 400);
    throw Object.assign(new Error(`t3 workflow show ${runId}: ${why}`), { transient: err?.code !== "ENOENT" && !/not found|no (?:such )?run|unknown run/i.test(why) });
  }
  let found;
  try {
    found = JSON.parse(out);
  } catch {
    throw Object.assign(new Error(`t3 workflow show ${runId} no devolvió JSON`), { transient: true });
  }
  // `show` leaves out what the open questions say.
  if ((found.steps || []).some((s) => s.kind === "ask" && s.status === "running")) {
    try {
      const all = JSON.parse(execFileSync("t3", ["workflow", "questions", "--json"], { encoding: "utf8", timeout: 30000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
      found.questions = all.filter((q) => q.runId === runId);
    } catch (err) {
      throw Object.assign(new Error(`t3 workflow questions: ${String(err?.stderr || err?.message || err).trim().slice(0, 400)}`), { transient: err?.code !== "ENOENT" });
    }
  }
  return found;
}

// One answer to one question, checked against what is open now: T3 would keep one nobody waits for and say nothing.
function answer(rootRunId) {
  const asked = runStatus(rootRunId, show).pregunta;
  const q = asked?.dudas.find((d) => d.wait === opts.wait);
  if (!q) throw new Error(`"${opts.wait}" no está abierta${asked ? `. Abiertas: ${asked.dudas.map((d) => d.wait).join(", ")}` : ""}`);
  const choice = opts.own !== undefined ? OWN : opts.choice;
  if (!q.opciones.includes(choice)) throw new Error(`"${choice}" no es una de las opciones: ${q.opciones.map((o) => `"${o}"`).join(", ")}`);
  if (opts.open && (asked.grupo !== "decidir-hallazgos" || choice !== FINDING_CHOICES.arreglar)) throw new Error(`--open solo vale en los hallazgos, con "${FINDING_CHOICES.arreglar}"`);
  if (opts.quality && (asked.grupo !== "revision-humana" || q.id === "veredicto")) throw new Error("--quality solo vale en las dudas del plan");
  if (q.conMotivo?.includes(choice) && !(opts.own ?? opts.note)?.trim()) throw new Error(`"${choice}" necesita el motivo de la persona: --note`);
  const reason = writeReason({ respuesta: opts.own, nota: opts.note, abre: opts.open, calidad: opts.quality });
  const said = execFileSync("t3", ["workflow", "signal", JSON.stringify({ choice, ...(reason ? { reason } : {}) }), "--run", asked.run, "--wait", q.wait], { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  // Anything else means that somebody answered first or it expired: T3 keeps the answer for nobody.
  if (said !== "Delivered.") throw new Error(`"${q.wait}" se cerró antes de llegar la respuesta: no ha contado`);
  return { ok: true, wait: q.wait, choice, ...(reason ? { reason } : {}), quedan: asked.dudas.filter((d) => d.wait !== q.wait).map((d) => d.wait) };
}

if (cmd === "answer" && (!opts.wait || (opts.own === undefined) === (opts.choice === undefined))) usage("answer necesita --wait y una de las dos: --choice o --own");
if (opts.quality && !CALIDADES.includes(opts.quality)) usage(`--quality es una de: ${CALIDADES.join(", ")}`);

try {
  if (cmd === "answer") console.log(JSON.stringify(answer(ids[0]), null, 2));
  else if (cmd === "status") console.log(JSON.stringify(runStatus(ids[0], show), null, 2));
  else {
    const res = await waitForAttention(ids[0], {
      show,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs,
      everyMs,
      skip: opts.skip ?? null,
      onChange: (s) => console.error(`[${new Date().toISOString()}] ${[s.estado, s.etapa, s.paso].filter(Boolean).join(" · ")}`),
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.agotado) process.exitCode = 3;
  }
} catch (err) {
  console.error(`[error] ${err?.message || err}`);
  process.exit(1);
}
