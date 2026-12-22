#!/usr/bin/env node
// Where a factory run is and what it needs, for the agent that supervises it (0 tokens, read-only).
//
//   bun run runs status <rootRunId>
//   bun run runs wait <rootRunId> [--timeout <minutes>] [--every <seconds>] [--skip <clave>]
//        returns when the run finishes, stops, pauses or asks a person, or when the time is up
//
// Prints one JSON object. Exit: 0 somebody has to act (or, in `status`, it was read), 3 the time ran out
// with the run still going, 1 error, 2 wrong usage.
import { execFileSync } from "node:child_process";
import { runStatus, waitForAttention } from "../workflows/factory/shared/run-status.ts";

const USAGE = "Uso: runs status <rootRunId> | wait <rootRunId> [--timeout <minutos, 1-1440>] [--every <segundos, 5-600>] [--skip <clave>]";
const [cmd, ...rest] = process.argv.slice(2);

function usage(why) {
  console.error(`[error] ${why}\n${USAGE}`);
  process.exit(2);
}

const FLAGS = { status: [], wait: ["timeout", "every", "skip"] };
const opts = {};
const ids = [];
if (!Object.hasOwn(FLAGS, cmd ?? "")) usage(cmd ? `orden desconocida: ${cmd}` : "falta la orden");
for (let i = 0; i < rest.length; i++) {
  const m = /^--([a-z]+)(?:=(.*))?$/s.exec(rest[i]);
  if (!m) ids.push(rest[i]);
  else {
    const value = m[2] ?? rest[++i];
    if (!FLAGS[cmd].includes(m[1])) usage(`opción desconocida: --${m[1]}`);
    if (!value || value.startsWith("--")) usage(`--${m[1]} necesita un valor`);
    opts[m[1]] = value;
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
  try {
    return JSON.parse(out);
  } catch {
    throw Object.assign(new Error(`t3 workflow show ${runId} no devolvió JSON`), { transient: true });
  }
}

try {
  if (cmd === "status") console.log(JSON.stringify(runStatus(ids[0], show), null, 2));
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
