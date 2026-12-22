// Deterministic isolated git worktree creation owned by a Factory rootRunId + branch (0 tokens).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { git, gitTry } from "../../shared/git.ts";
import { getWorktreesRoot } from "../../shared/paths.ts";

function refExists(cwd, ref) {
  return gitTry(cwd, ["show-ref", "--verify", "--quiet", ref], 5000).ok;
}

function safeSlug(raw, fallback = "run") {
  const s = String(raw || "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  return s || fallback;
}

function resolveBaseSha(projectDir, baseBranch) {
  const origin = gitTry(projectDir, ["remote", "get-url", "origin"], 5000);
  if (origin.ok && origin.stdout) {
    gitTry(projectDir, ["fetch", "--quiet", "origin", baseBranch], 25000);
    if (refExists(projectDir, `refs/remotes/origin/${baseBranch}`)) {
      return { baseRef: `origin/${baseBranch}`, baseSha: git(projectDir, ["rev-parse", `origin/${baseBranch}`]) };
    }
  }
  if (refExists(projectDir, `refs/heads/${baseBranch}`)) {
    return { baseRef: baseBranch, baseSha: git(projectDir, ["rev-parse", baseBranch]) };
  }
  throw new Error(`No existe la rama base "${baseBranch}" ni en origin ni en local.`);
}

export function prepareWorktree(projectDir, politica, ownerKey, options = {}) {
  if (!existsSync(join(projectDir, ".git"))) {
    throw new Error(`El proyecto "${projectDir}" no es un repositorio git válido.`);
  }
  const branch = String(politica.branch || "").trim();
  const baseBranch = String(politica.baseBranch || "main").trim();
  if (!gitTry(projectDir, ["check-ref-format", "--branch", branch], 5000).ok) {
    throw new Error(`Nombre de rama inválido: "${branch}".`);
  }

  const rootBase = options.worktreesRoot || getWorktreesRoot();
  const ownersDir = join(rootBase, ".owners");
  const repoSlug = safeSlug(basename(projectDir), "repo");
  const runTag = safeSlug(ownerKey, Date.now().toString(36)).slice(0, 24);
  const worktreePath = join(rootBase, repoSlug, runTag);
  const ownerFile = join(ownersDir, `${repoSlug}-${runTag}.json`);

  mkdirSync(join(rootBase, repoSlug), { recursive: true });
  mkdirSync(ownersDir, { recursive: true });

  // Replay-safe or rework (`resume: true`) reuse when this exact rootRunId + branch owns the worktree.
  if (existsSync(worktreePath)) {
    if (!existsSync(ownerFile)) {
      throw new Error(`El worktree "${worktreePath}" existe sin dueño registrado; abortando para no tocar trabajo ajeno.`);
    }
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    const matchesOwner = owner.ownerKey === ownerKey || owner.runId === ownerKey;
    if (!matchesOwner || owner.branch !== branch) {
      throw new Error(`El worktree "${worktreePath}" pertenece a otro run (${owner.ownerKey || owner.runId}); abortando.`);
    }
    if (!options.resume && owner.ownerKey && owner.ownerKey !== ownerKey) {
      throw new Error(`El worktree "${worktreePath}" ya existe y resume=false.`);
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

  // The same task may have run as `feat/` and come back as `fix/` (or the other way): still the same work.
  const names = [branch];
  const twin = branch.replace(/^(feat|fix)\//, (_, p) => (p === "feat" ? "fix/" : "feat/"));
  if (politica.kind !== "review-fixes" && twin !== branch) names.push(twin);
  for (const name of names) {
    if (refExists(projectDir, `refs/heads/${name}`)) throw new Error(`La rama "${name}" ya existe en local; abortando para no sobrescribir trabajo previo.`);
  }
  // The run ends pushing this branch: fail now, not after the whole Taller, if origin already has it.
  if ((politica.forge || "github") === "github" && politica.kind !== "review-fixes") {
    const remote = gitTry(projectDir, ["ls-remote", "origin", ...names.map((n) => `refs/heads/${n}`)], 20000);
    const there = remote.ok && names.find((n) => remote.stdout.includes(`refs/heads/${n}`));
    if (there) throw new Error(`La rama "${there}" ya existe en origin; abortando para no publicar encima de otro trabajo.`);
  }

  const baseSha =
    politica.baseShaOverride && /^[0-9a-f]{7,40}$/i.test(politica.baseShaOverride)
      ? git(projectDir, ["rev-parse", `${politica.baseShaOverride}^{commit}`])
      : resolveBaseSha(projectDir, baseBranch).baseSha;
  git(projectDir, ["worktree", "add", "-b", branch, worktreePath, baseSha], 45000);

  const createdBranch = git(worktreePath, ["branch", "--show-current"]);
  const createdHead = git(worktreePath, ["rev-parse", "HEAD"]);
  const dirty = git(worktreePath, ["status", "--porcelain"]);
  if (createdBranch !== branch || createdHead !== baseSha || dirty) {
    throw new Error(
      `Worktree creado en estado inesperado (branch=${createdBranch}, head=${createdHead}, dirty=${Boolean(dirty)}).`,
    );
  }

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
    JSON.stringify(
      { ownerKey, runId: ownerKey, projectDir, branch, baseBranch, baseSha, depsInstalled, createdAt: new Date().toISOString() },
      null,
      2,
    ),
  );

  return { path: worktreePath, branch, baseBranch, baseSha, reused: false, depsInstalled };
}
