// Async deterministic checks runner (0 tokens, no shell, bounded tails, full redacted log artifacts, group kill on timeout).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { gitTry } from "../../shared/git.ts";
import { scopedArtifactPath, writeArtifact } from "../../shared/telemetry.ts";

const TAIL_BYTES = 8192;
const RUN_SCRIPT_RE = /^(bun|npm|pnpm)\s+run\s+([A-Za-z0-9:._-]+)$/;
const FILTER_CMD_RE = /^(pnpm)\s+--filter\s+(@?[A-Za-z0-9._\/-]+)\s+(test|check|typecheck|lint|build)$/;
const DISALLOWED_SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "cmd", "cmd.exe", "powershell", "pwsh"]);
const MAX_CHECK_TIMEOUT_MS = 30 * 60 * 1000;

function isInsideRoot(rootReal, candidateReal) {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}/`);
}

function resolveInsideWorktree(worktreeReal, relPath, { requireExists = false } = {}) {
  const s = String(relPath || "").trim();
  if (!s || s.startsWith("/") || s.includes("..") || s.includes("\0")) return null;
  const full = resolve(worktreeReal, s);
  if (!isInsideRoot(worktreeReal, full)) return null;
  try {
    const lst = lstatSync(full);
    if (lst.isSymbolicLink() && !existsSync(full)) return null; // reject dangling symlink
    const real = realpathSync(full);
    return isInsideRoot(worktreeReal, real) ? real : null;
  } catch {
    if (requireExists) return null;
    // Target does not exist yet: canonicalize nearest existing parent to block symlinked parent escape or dangling ancestor
    let parent = dirname(full);
    while (!existsSync(parent)) {
      try {
        if (lstatSync(parent).isSymbolicLink()) return null;
      } catch {
        // does not exist at all; keep walking up
      }
      const next = dirname(parent);
      if (next === parent) return null;
      parent = next;
    }
    try {
      const parentReal = realpathSync(parent);
      return isInsideRoot(worktreeReal, parentReal) ? full : null;
    } catch {
      return null;
    }
  }
}

function appendTail(prev, chunk) {
  const combined = prev + chunk.toString("utf8");
  if (combined.length <= TAIL_BYTES) return combined;
  return combined.slice(combined.length - TAIL_BYTES);
}

function readPackageScriptsFromFile(worktreePath) {
  const pkgPath = join(worktreePath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
  } catch {
    return null;
  }
}

function loadScripts(worktreePath, baseSha = null) {
  let baseScripts = null;
  if (baseSha) {
    const res = gitTry(worktreePath, ["show", `${baseSha}:package.json`], 5000);
    if (res.ok && res.stdout) {
      try {
        const pkg = JSON.parse(res.stdout);
        baseScripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
      } catch {
        baseScripts = null;
      }
    }
  }
  const worktreeScripts = readPackageScriptsFromFile(worktreePath);
  return { baseScripts, worktreeScripts };
}

export function runSingleCommand(cwd, bin, args, timeoutMs, keepFull = false, extraEnv = null) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let stdoutTail = "";
    let stderrTail = "";
    let stdoutFull = "";
    let stderrFull = "";
    let timedOut = false;
    let settled = false;
    let spawnError = false;

    const child = spawn(bin, args, {
      cwd,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutTail = appendTail(stdoutTail, chunk);
      if (keepFull && stdoutFull.length < 2_000_000) stdoutFull += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderrTail = appendTail(stderrTail, chunk);
      if (keepFull && stderrFull.length < 2_000_000) stderrFull += chunk.toString("utf8");
    });

    const finish = (exitCode, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const dur = Date.now() - started;
      const errOut = extraErr ? appendTail(stderrTail, Buffer.from(extraErr)) : stderrTail;
      const errFull = extraErr ? stderrFull + extraErr : stderrFull;
      resolvePromise({
        exitCode,
        durationMs: dur,
        timedOut,
        ok: !timedOut && exitCode === 0,
        stdoutTail,
        stderrTail: errOut,
        stdoutFull,
        stderrFull: errFull,
        spawnError,
      });
    };

    child.on("error", (err) => {
      spawnError = true;
      finish(null, `spawn error: ${err?.message || err}`);
    });
    child.on("close", (code) => finish(code));
  });
}

export async function runChecks(worktreePath, politica, overrides = {}) {
  const cmds = [];
  const seen = new Set();
  for (const c of Array.isArray(politica.requiredChecks) ? politica.requiredChecks : []) {
    const trimmed = String(c || "").trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      cmds.push(trimmed);
    }
  }
  if (politica.requiresFullCheck) {
    if (!politica.fullCheck) {
      return {
        ok: false,
        results: [
          {
            command: "requiresFullCheck",
            exitCode: null,
            durationMs: 0,
            timedOut: false,
            ok: false,
            stdoutTail: "",
            stderrTail: "requiresFullCheck es true, pero politica.fullCheck no está definido.",
          },
        ],
      };
    }
    const fc = String(politica.fullCheck).trim();
    if (fc && !seen.has(fc)) cmds.push(fc);
  }
  const structured = Array.isArray(politica.structuredChecks) ? politica.structuredChecks : [];
  if (cmds.length === 0 && structured.length === 0) {
    if (politica.allowNoChecks === true) {
      return { ok: true, results: [] };
    }
    return {
      ok: false,
      results: [
        {
          command: "policy-checks",
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: "No hay checks configurados para esta política (define checks/structuredChecks o allowNoChecks: true).",
        },
      ],
    };
  }

  const hasBaseSha = Boolean(overrides.baseSha);
  const { baseScripts, worktreeScripts } = loadScripts(worktreePath, overrides.baseSha || null);
  const iteration = overrides.iteration ?? 1;
  const results = [];

  for (const command of cmds) {
    let bin = "";
    let args = [];
    let labelSlug = "";
    const runMatch = command.match(RUN_SCRIPT_RE);
    const filterMatch = command.match(FILTER_CMD_RE);
    if (runMatch) {
      bin = runMatch[1];
      const scriptName = runMatch[2];
      if (hasBaseSha && baseScripts === null) {
        results.push({
          command,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: `No se pudo leer package.json en baseSha (${overrides.baseSha}) para validar el script "${scriptName}".`,
        });
        return { ok: false, results };
      }
      const allowedScripts = hasBaseSha ? baseScripts : worktreeScripts;
      if (allowedScripts !== null && !Object.hasOwn(allowedScripts, scriptName)) {
        results.push({
          command,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: `Script "${scriptName}" no existe en package.json${hasBaseSha ? " de baseSha" : " del worktree"}.`,
        });
        return { ok: false, results };
      }
      if (
        hasBaseSha &&
        (worktreeScripts === null || baseScripts[scriptName] !== worktreeScripts[scriptName])
      ) {
        results.push({
          command,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: `La definición del script "${scriptName}" fue modificada en package.json del worktree respecto a baseSha.`,
        });
        return { ok: false, results };
      }
      args = ["run", scriptName];
      labelSlug = scriptName;
    } else if (filterMatch) {
      bin = filterMatch[1];
      const pkg = filterMatch[2];
      const action = filterMatch[3];
      if (pkg.includes("..") || pkg.startsWith("-") || pkg.startsWith("/") || pkg.startsWith(".")) {
        results.push({
          command,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: `Paquete inválido en --filter: "${pkg}"`,
        });
        return { ok: false, results };
      }
      args = ["--filter", pkg, action];
      labelSlug = `${pkg}-${action}`;
    } else {
      results.push({
        command,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        ok: false,
        stdoutTail: "",
        stderrTail: `Comando no permitido (solo "<bun|npm|pnpm> run <script>" o "pnpm --filter <pkg> <test|check|typecheck|lint|build>"): "${command}"`,
      });
      return { ok: false, results };
    }

    const isFull = politica.fullCheck && command === String(politica.fullCheck).trim();
    const item = await execCheck({
      politica,
      overrides,
      command,
      cwd: worktreePath,
      bin,
      args,
      timeoutMs: overrides.timeoutMs ?? (isFull ? 15 * 60 * 1000 : 5 * 60 * 1000),
      slug: labelSlug,
      n: results.length + 1,
      header: `COMMAND: ${command}`,
    });
    results.push(item);
    if (!item.ok) return { ok: false, results, failure: failureOf(item) };
  }

  const worktreeReal = existsSync(worktreePath) ? realpathSync(worktreePath) : resolve(worktreePath);
  for (const sc of structured) {
    const label = String(sc?.label || "").trim() || String(sc?.bin || "structured-check");
    const bin = String(sc?.bin || "").trim();
    const args = Array.isArray(sc?.args) ? sc.args.map((a) => String(a)) : [];
    const baseBin = basename(bin).toLowerCase();
    if (!bin || DISALLOWED_SHELLS.has(baseBin) || bin.includes("\0")) {
      results.push({
        command: label,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        ok: false,
        stdoutTail: "",
        stderrTail: `Binario inválido o shell prohibido en structuredCheck "${label}": "${bin}"`,
      });
      return { ok: false, results };
    }

    let checkCwd = worktreeReal;
    if (sc.cwd) {
      const resolvedCwd = resolveInsideWorktree(worktreeReal, sc.cwd, { requireExists: true });
      if (!resolvedCwd) {
        results.push({
          command: label,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          ok: false,
          stdoutTail: "",
          stderrTail: `cwd inválido o inexistente en structuredCheck "${label}": "${sc.cwd}"`,
        });
        return { ok: false, results };
      }
      checkCwd = resolvedCwd;
    }

    if (Array.isArray(sc.copyIfMissing)) {
      for (const pair of sc.copyIfMissing) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const src = resolveInsideWorktree(worktreeReal, pair[0]);
        const dst = resolveInsideWorktree(worktreeReal, pair[1]);
        if (!src || !dst) {
          results.push({
            command: label,
            exitCode: null,
            durationMs: 0,
            timedOut: false,
            ok: false,
            stdoutTail: "",
            stderrTail: `copyIfMissing inválido en structuredCheck "${label}": ${JSON.stringify(pair)}`,
          });
          return { ok: false, results };
        }
        if (!existsSync(dst) && existsSync(src)) {
          copyFileSync(src, dst);
        }
      }
    }

    const extraEnv = sc.env && typeof sc.env === "object" && !Array.isArray(sc.env) ? sc.env : null;
    const rawTimeout = typeof sc.timeoutMs === "number" && sc.timeoutMs > 0 ? sc.timeoutMs : 5 * 60 * 1000;
    const item = await execCheck({
      politica,
      overrides,
      command: label,
      cwd: checkCwd,
      bin,
      args,
      timeoutMs: overrides.timeoutMs ?? Math.min(rawTimeout, MAX_CHECK_TIMEOUT_MS),
      extraEnv,
      slug: label,
      n: results.length + 1,
      header: `COMMAND: ${label}\nARGV: ${JSON.stringify([bin, ...args])}\nCWD: ${sc.cwd || "."}`,
      wrappable: !sc.cwd,
    });
    results.push(item);
    if (!item.ok) return { ok: false, results, failure: failureOf(item) };
  }

  return { ok: true, results };
}

// The plan's checks but the full one: what the Taller may run as often as it needs.
export function quickChecks(politica) {
  const full = String(politica?.fullCheck || "").trim();
  return [...new Set((politica?.requiredChecks || []).map((c) => String(c).trim()))].filter((c) => c && c !== full);
}

const TALLER_PARALLEL = 3;

// The same checks as Pruebas, for the Taller: several at once, every failure and not only the first. The
// structured ones may copy files into the worktree: they wait for the rest and go one by one.
export async function runTallerChecks(worktreePath, politica, overrides = {}) {
  // Each has its own number: the name of a log is cut short, and two alike would be the same file.
  let n = 0;
  const alone = async (extra) =>
    (await runChecks(worktreePath, { ...politica, requiredChecks: [], structuredChecks: [], requiresFullCheck: false, ...extra }, { ...overrides, retry: false, logPrefix: `${overrides.logPrefix || ""}${++n}-` })).results[0];
  const quick = quickChecks(politica);
  const results = quick.map(() => null);
  let next = 0;
  const work = async () => {
    while (next < quick.length) {
      const i = next++;
      results[i] = await alone({ requiredChecks: [quick[i]] });
    }
  };
  await Promise.all(Array.from({ length: Math.min(TALLER_PARALLEL, quick.length) }, work));
  // One that failed next to others may have tripped over them (a build that rewrites what a test reads): only what
  // fails alone is a failure. The same for a lock another one
  // had. Not one that ran out of time: it would only take as long again.
  if (quick.length > 1) {
    for (const [i, r] of results.entries()) if (!r.ok && !r.timedOut) results[i] = await alone({ requiredChecks: [quick[i]] });
  }
  for (const sc of politica.structuredChecks || []) results.push(await alone({ structuredChecks: [sc] }));
  return { ok: results.every((r) => r.ok), results };
}

// ---------------------------------------------------------------------------------------------------
// Failures, without reading the log (every tool prints differently). A failed check is:
// - "infra": the wrapper said the machine could not run it (its infraExitCodes, e.g. a lock not
//   released in time) or the program could not start. Not retried: the run pauses.
// - "outside": it timed out after running a long time. Not retried either (it would double the
//   wait): the run pauses.
// - "failed": anything else, once it failed again on a retry. The Taller gets the log once and judges
//   whether its change caused it (validation then stops or pauses, see workflow.ts).
// A check that passes on the retry is ok, marked `flaky`. Config errors (an invalid command) stop.

const DEFAULT_WRAPPER_TIMEOUT_MS = 90 * 60 * 1000;
// A check that already ran this long and timed out is not retried: another try would double the wait.
const NO_RETRY_AFTER_MS = 30 * 60 * 1000;

// The wrapper applies to the checks it lists (exactly; an empty list wraps none), or by default to
// the full check only.
export function wrapperFor(politica, command) {
  const w = politica?.checkWrapper;
  if (!w || !Array.isArray(w.argv) || w.argv.length === 0) return null;
  const list = Array.isArray(w.commands) ? w.commands.map((c) => String(c).trim()) : [String(politica.fullCheck || "").trim()].filter(Boolean);
  return list.includes(command) ? w : null;
}

export function classifyFailure(outcome, { infraExitCodes = [], noRetryAfterMs = NO_RETRY_AFTER_MS } = {}) {
  if (outcome.spawnError || (outcome.exitCode !== null && infraExitCodes.includes(outcome.exitCode))) return "infra";
  if (outcome.timedOut && outcome.durationMs >= noRetryAfterMs) return "outside";
  return "failed";
}

// What the Taller sees: the end of each stream, so a noisy stderr cannot hide stdout's errors.
export function failureOf(item) {
  const out = String(item.stdoutTail || "").trim().slice(-1500);
  const err = String(item.stderrTail || "").trim().slice(-1500);
  const log = [out, err].filter(Boolean).join("\n--- stderr ---\n");
  return { kind: item.kind || "config", command: item.command, log };
}


async function execCheck({ politica, overrides, command, cwd, bin, args, timeoutMs, extraEnv = null, slug, n, header, wrappable = true }) {
  // A structured check with its own cwd is never wrapped: a wrapper that moves to the repo root
  // (as a machine-wide lock script may) would run it in the wrong folder.
  const wrapper = wrappable ? wrapperFor(politica, command) : null;
  const runBin = wrapper ? wrapper.argv[0] : bin;
  const runArgs = wrapper ? [...wrapper.argv.slice(1), bin, ...args] : args;
  const limit = wrapper ? overrides.timeoutMs ?? wrapper.timeoutMs ?? DEFAULT_WRAPPER_TIMEOUT_MS : timeoutMs;
  const keepFull = true;
  const cleanSlug = `${overrides.logPrefix || ""}${n}-${String(slug).replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48)}`;
  const attempt = async (suffix) => {
    const outcome = await runSingleCommand(cwd, runBin, runArgs, limit, keepFull, extraEnv);
    if (overrides.rootRunId) {
      const logBody =
        `${header}${wrapper ? `\nWRAPPER: ${JSON.stringify(wrapper.argv)}` : ""}\nEXIT: ${outcome.exitCode}  TIMED_OUT: ${outcome.timedOut}  DURATION_MS: ${outcome.durationMs}\n` +
        `\n--- STDOUT ---\n${outcome.stdoutFull}\n\n--- STDERR ---\n${outcome.stderrFull}\n`;
      writeArtifact(
        overrides.rootRunId,
        scopedArtifactPath(`checks/${cleanSlug}${suffix}.log`, { iteration: overrides.iteration ?? 1 }),
        logBody,
        overrides.runsRoot,
      );
    }
    return outcome;
  };
  const toItem = (o, extra = {}) => ({
    command,
    exitCode: o.exitCode,
    durationMs: o.durationMs,
    timedOut: o.timedOut,
    ok: o.ok,
    stdoutTail: o.stdoutTail,
    stderrTail: o.stderrTail,
    ...(wrapper ? { wrapped: true } : {}),
    ...extra,
  });
  const ctx = { infraExitCodes: wrapper?.infraExitCodes || [], noRetryAfterMs: overrides.noRetryAfterMs ?? NO_RETRY_AFTER_MS };
  const first = await attempt("");
  if (first.ok) return toItem(first);
  const kind = classifyFailure(first, ctx);
  if (kind !== "failed" || overrides.retry === false) return toItem(first, { kind });
  // Maybe flaky or slow under load: one more try before anyone looks at it.
  const second = await attempt("-retry");
  if (second.ok) return toItem(second, { retried: true, flaky: true, durationMs: first.durationMs + second.durationMs });
  return toItem(second, { retried: true, kind: classifyFailure(second, ctx), durationMs: first.durationMs + second.durationMs });
}

// What the Taller gets when a check failed twice: the command and the end of its log (both streams fit).
export function checksFixFinding(arreglar, { ampliar = false } = {}) {
  const fuera = ampliar
    ? "no es ajeno: pide esos archivos con `estado: \"ampliar\"` y `ampliaciones` (regla 6), sin `checkAjeno`. "
    : "no es ajeno: devuelve `estado: \"bloqueado\"` con el archivo y el motivo en `bloqueos`, sin `checkAjeno`. ";
  return (
    `El check \`${arreglar?.command || "?"}\` falló dos veces seguidas tras tu cambio. El worktree ya tiene tu cambio de la pasada anterior. ` +
    `Lee el log y decide si lo causa tu cambio. Si lo causa, arréglalo ahí dentro de allowedPaths, sin tocar el check, su configuración ni debilitar tests, ` +
    `vuelve a correrlo si puedes y, si ya habías escrito la prueba negativa, mantenla y vuelve a declararla en \`pruebaNegativa\`. ` +
    `Si tu cambio rompe algo fuera de allowedPaths (un test o un llamador que habría que actualizar), ${fuera}` +
    `Solo si no tiene que ver con tu cambio (un test ajeno lento o roto, un fallo de la máquina), no toques nada y devuelve \`estado: "implementado"\`, \`bloqueos: []\`, \`checkAjeno: true\` y en \`resumen\` por qué. ` +
    `Final del log:\n${String(arreglar?.log || "").slice(-3100)}`
  );
}

// The fix pass works on top of the first: a negative test it does not declare again is still there.
export function keepNegativeTest(fixed, first) {
  if (fixed?.worker?.pruebaNegativa || !first?.worker?.pruebaNegativa) return fixed;
  return { ...fixed, worker: { ...fixed.worker, pruebaNegativa: first.worker.pruebaNegativa } };
}
