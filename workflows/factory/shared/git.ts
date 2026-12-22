// Shared deterministic git helpers (0 tokens, shell-free).
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";

// Never wait on a credential prompt: the factory runs unattended. And a path is that path: without the second one
// `app/[id]/x.ts` is also `app/i/x.ts`.
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };

export function gitBuf(cwd, args, timeout = 15000, maxBuffer = 10 * 1024 * 1024) {
  return execFileSync("git", args, {
    cwd,
    timeout,
    maxBuffer,
    env: GIT_ENV,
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

// Everything the worktree changes over `ref`, committed or not.
export function changedSince(cwd, ref) {
  const names = (...args) => splitNullPaths(gitBuf(cwd, ["diff", ...args, "--name-only", "-z", "--no-renames", ref, "--"]));
  return [...new Set([...names(), ...names("--cached"), ...listUntrackedPaths(cwd)])].sort();
}

const OPERATION = ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "SQUASH_MSG", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer"];

// Forgets a merge, rebase or cherry-pick somebody left half way. Files, index and branch stay as they are:
// only the next commit changes, which would otherwise take the other branch as a second parent.
export function dropGitOperation(cwd) {
  const paths = git(cwd, ["rev-parse", ...OPERATION.flatMap((n) => ["--git-path", n])]).split("\n");
  for (const p of paths) rmSync(resolve(cwd, p), { recursive: true, force: true });
}
