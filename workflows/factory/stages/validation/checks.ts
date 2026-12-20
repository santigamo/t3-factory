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

function runSingleCommand(cwd, bin, args, timeoutMs, keepFull = false, extraEnv = null) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let stdoutTail = "";
    let stderrTail = "";
    let stdoutFull = "";
    let stderrFull = "";
    let timedOut = false;
    let settled = false;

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
      });
    };

    child.on("error", (err) => finish(null, `spawn error: ${err?.message || err}`));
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
    const timeoutMs = overrides.timeoutMs ?? (isFull ? 15 * 60 * 1000 : 5 * 60 * 1000);
    const keepFull = Boolean(overrides.rootRunId);
    const outcome = await runSingleCommand(worktreePath, bin, args, timeoutMs, keepFull);
    if (overrides.rootRunId) {
      const slug = labelSlug.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48);
      const logBody =
        `COMMAND: ${command}\nEXIT: ${outcome.exitCode}  TIMED_OUT: ${outcome.timedOut}  DURATION_MS: ${outcome.durationMs}\n` +
        `\n--- STDOUT ---\n${outcome.stdoutFull}\n\n--- STDERR ---\n${outcome.stderrFull}\n`;
      writeArtifact(
        overrides.rootRunId,
        scopedArtifactPath(`checks/${results.length + 1}-${slug}.log`, { iteration }),
        logBody,
        overrides.runsRoot,
      );
    }
    results.push({
      command,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      timedOut: outcome.timedOut,
      ok: outcome.ok,
      stdoutTail: outcome.stdoutTail,
      stderrTail: outcome.stderrTail,
    });
    if (!outcome.ok) {
      return { ok: false, results };
    }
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
    const timeoutMs = overrides.timeoutMs ?? Math.min(rawTimeout, MAX_CHECK_TIMEOUT_MS);
    const keepFull = Boolean(overrides.rootRunId);
    const outcome = await runSingleCommand(checkCwd, bin, args, timeoutMs, keepFull, extraEnv);
    if (overrides.rootRunId) {
      const slug = label.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 48);
      const logBody =
        `COMMAND: ${label}\nARGV: ${JSON.stringify([bin, ...args])}\nCWD: ${sc.cwd || "."}\nEXIT: ${outcome.exitCode}  TIMED_OUT: ${outcome.timedOut}  DURATION_MS: ${outcome.durationMs}\n` +
        `\n--- STDOUT ---\n${outcome.stdoutFull}\n\n--- STDERR ---\n${outcome.stderrFull}\n`;
      writeArtifact(
        overrides.rootRunId,
        scopedArtifactPath(`checks/${results.length + 1}-${slug}.log`, { iteration }),
        logBody,
        overrides.runsRoot,
      );
    }
    results.push({
      command: label,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      timedOut: outcome.timedOut,
      ok: outcome.ok,
      stdoutTail: outcome.stdoutTail,
      stderrTail: outcome.stderrTail,
    });
    if (!outcome.ok) {
      return { ok: false, results };
    }
  }

  return { ok: true, results };
}
