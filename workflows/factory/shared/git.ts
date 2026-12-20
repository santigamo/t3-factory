// Shared deterministic git helpers (0 tokens, shell-free).
import { execFileSync } from "node:child_process";

export function gitBuf(cwd, args, timeout = 15000, maxBuffer = 10 * 1024 * 1024) {
  return execFileSync("git", args, {
    cwd,
    timeout,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function git(cwd, args, timeout = 15000, maxBuffer = 10 * 1024 * 1024) {
  return gitBuf(cwd, args, timeout, maxBuffer).toString("utf8").trim();
}

export function gitTry(cwd, args, timeout = 15000, maxBuffer = 10 * 1024 * 1024) {
  try {
    return { ok: true, stdout: git(cwd, args, timeout, maxBuffer) };
  } catch (err) {
    return {
      ok: false,
      status: err?.status ?? null,
      stdout: typeof err?.stdout === "string" ? err.stdout : Buffer.isBuffer(err?.stdout) ? err.stdout.toString("utf8") : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : String(err?.message || err),
    };
  }
}

export function splitNullPaths(buf) {
  if (!buf || buf.length === 0) return [];
  return buf
    .toString("utf8")
    .split("\0")
    .filter((s) => s.length > 0);
}

export function listUntrackedPaths(cwd, timeout = 15000) {
  return splitNullPaths(gitBuf(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], timeout));
}
