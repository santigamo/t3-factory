// Deterministic isolated git worktree creation owned by a single Factory run (0 tokens).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

function git(cwd, args, timeout = 30000) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function refExists(cwd, ref) {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd,
      stdio: "ignore",
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function safeSlug(raw, fallback = "run") {
  const s = String(raw || "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  return s || fallback;
}

function resolveBaseSha(projectDir, baseBranch) {
  // Prefer fresh origin/<baseBranch> when remote exists; fallback cleanly to local branch.
  try {
    const hasOrigin = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
    if (hasOrigin) {
      try {
        execFileSync("git", ["fetch", "--quiet", "origin", baseBranch], {
          cwd: projectDir,
          stdio: "ignore",
          timeout: 25000,
        });
      } catch {
        // Offline or stacked local branch — fallback check below
      }
      if (refExists(projectDir, `refs/remotes/origin/${baseBranch}`)) {
        return { baseRef: `origin/${baseBranch}`, baseSha: git(projectDir, ["rev-parse", `origin/${baseBranch}`]) };
      }
    }
  } catch {
    // No origin remote (e.g. local test repo)
  }
  if (refExists(projectDir, `refs/heads/${baseBranch}`)) {
    return { baseRef: baseBranch, baseSha: git(projectDir, ["rev-parse", baseBranch]) };
  }
  throw new Error(`No existe la rama base "${baseBranch}" ni en origin ni en local.`);
}

export function prepareWorktree(projectDir, politica, runId, options = {}) {
  if (!existsSync(join(projectDir, ".git"))) {
    throw new Error(`El proyecto "${projectDir}" no es un repositorio git válido.`);
  }
  const branch = String(politica.branch || "").trim();
  const baseBranch = String(politica.baseBranch || "main").trim();
  try {
    execFileSync("git", ["check-ref-format", "--branch", branch], {
      cwd: projectDir,
      stdio: "ignore",
      timeout: 5000,
    });
  } catch {
    throw new Error(`Nombre de rama inválido: "${branch}".`);
  }

  const rootBase = options.worktreesRoot || join(homedir(), ".t3", "worktrees", "factory");
  const ownersDir = join(rootBase, ".owners");
  const repoSlug = safeSlug(basename(projectDir), "repo");
  const runTag = safeSlug(runId, Date.now().toString(36)).slice(0, 24);
  const worktreePath = join(rootBase, repoSlug, runTag);
  const ownerFile = join(ownersDir, `${repoSlug}-${runTag}.json`);

  mkdirSync(join(rootBase, repoSlug), { recursive: true });
  mkdirSync(ownersDir, { recursive: true });

  // Replay-safe reuse when this exact run already owns the worktree
  if (existsSync(worktreePath)) {
    if (!existsSync(ownerFile)) {
      throw new Error(`El worktree "${worktreePath}" existe sin dueño registrado; abortando para no tocar trabajo ajeno.`);
    }
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    if (owner.runId !== runId || owner.branch !== branch) {
      throw new Error(`El worktree "${worktreePath}" pertenece a otro run (${owner.runId}); abortando.`);
    }
    const curBranch = git(worktreePath, ["branch", "--show-current"]);
    if (curBranch !== branch) {
      throw new Error(`El worktree "${worktreePath}" está en rama "${curBranch}" en lugar de "${branch}".`);
    }
    return {
      path: worktreePath,
      branch,
      baseBranch: owner.baseBranch,
      baseSha: owner.baseSha,
      reused: true,
      depsInstalled: Boolean(owner.depsInstalled),
    };
  }

  // Refuse to clobber an existing branch belonging to someone else
  if (refExists(projectDir, `refs/heads/${branch}`)) {
    throw new Error(`La rama "${branch}" ya existe en local; abortando para no sobrescribir trabajo previo.`);
  }

  const baseSha =
    politica.baseShaOverride && /^[0-9a-f]{7,40}$/i.test(politica.baseShaOverride)
      ? git(projectDir, ["rev-parse", `${politica.baseShaOverride}^{commit}`])
      : resolveBaseSha(projectDir, baseBranch).baseSha;
  git(projectDir, ["worktree", "add", "-b", branch, worktreePath, baseSha], 45000);

  // Verify isolation and clean starting state
  const createdBranch = git(worktreePath, ["branch", "--show-current"]);
  const createdHead = git(worktreePath, ["rev-parse", "HEAD"]);
  const dirty = git(worktreePath, ["status", "--porcelain"]);
  if (createdBranch !== branch || createdHead !== baseSha || dirty) {
    throw new Error(
      `Worktree creado en estado inesperado (branch=${createdBranch}, head=${createdHead}, dirty=${Boolean(dirty)}).`,
    );
  }

  // Install JS deps cleanly if lockfile exists and node_modules is missing
  let depsInstalled = false;
  if (!options.skipInstall && !existsSync(join(worktreePath, "node_modules"))) {
    if (existsSync(join(worktreePath, "bun.lock"))) {
      execFileSync("bun", ["install", "--frozen-lockfile"], {
        cwd: worktreePath,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 180000,
      });
      depsInstalled = true;
    } else if (existsSync(join(worktreePath, "pnpm-lock.yaml"))) {
      execFileSync("pnpm", ["install", "--frozen-lockfile"], {
        cwd: worktreePath,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 300000,
      });
      depsInstalled = true;
    }
    if (depsInstalled) {
      const dirtyAfterInstall = git(worktreePath, ["status", "--porcelain"]);
      if (dirtyAfterInstall) {
        throw new Error(`La instalación de dependencias dejó el árbol sucio en "${worktreePath}".`);
      }
    }
  }

  writeFileSync(
    ownerFile,
    JSON.stringify({ runId, projectDir, branch, baseBranch, baseSha, depsInstalled, createdAt: new Date().toISOString() }, null, 2),
  );

  return { path: worktreePath, branch, baseBranch, baseSha, reused: false, depsInstalled };
}
