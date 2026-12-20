// Zero-config deterministic repository policy inference (0 tokens, fail-closed when no checks exist).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitTry } from "./git.ts";

const VALID_SCRIPT_RE = /^[A-Za-z0-9:._-]+$/;
const FAST_SCRIPT_CANDIDATES = ["typecheck", "lint", "test"];
const HIGH_RISK_DIRS = [
  { dir: "infra", pattern: "infra/**", reason: "Auto-detected infrastructure directory" },
  { dir: ".github/workflows", pattern: ".github/workflows/**", reason: "Auto-detected CI workflows" },
  { dir: "migrations", pattern: "migrations/**", reason: "Auto-detected database migrations" },
];

function isGhAvailable() {
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore", timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

function detectBaseBranch(projectDir, reasons) {
  const sym = gitTry(projectDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 3000);
  if (sym.ok && sym.stdout) {
    const branch = sym.stdout.trim().replace(/^origin\//, "");
    if (branch) {
      reasons.push(`origin/HEAD → baseBranch: "${branch}"`);
      return branch;
    }
  }
  for (const cand of ["main", "master"]) {
    const check = gitTry(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${cand}`], 3000);
    if (check.ok) {
      reasons.push(`local branch "${cand}" → baseBranch`);
      return cand;
    }
  }
  reasons.push(`no origin/HEAD or main/master found → fallback baseBranch: "main"`);
  return "main";
}

function detectForge(projectDir, reasons) {
  const remote = gitTry(projectDir, ["remote", "get-url", "origin"], 3000);
  const url = remote.ok ? remote.stdout.trim() : "";
  const isGithub = /(?:github\.com[:/])/i.test(url);
  if (!isGithub) {
    reasons.push(url ? `origin is not github.com → forge: "none"` : `no git origin → forge: "none"`);
    return "none";
  }
  if (!isGhAvailable()) {
    reasons.push(
      `origin is github.com, gh CLI unavailable → keeping forge: "github" (fail-closed; set "forge": "none" explicitly to skip PR checks)`,
    );
    return "github";
  }
  reasons.push(`origin is github.com & gh available → forge: "github"`);
  return "github";
}

function detectPackageManager(projectDir, reasons) {
  if (existsSync(join(projectDir, "pnpm-lock.yaml"))) {
    reasons.push("pnpm-lock.yaml → pnpm");
    return "pnpm";
  }
  if (existsSync(join(projectDir, "bun.lock")) || existsSync(join(projectDir, "bun.lockb"))) {
    reasons.push("bun lockfile → bun");
    return "bun";
  }
  if (existsSync(join(projectDir, "package-lock.json"))) {
    reasons.push("package-lock.json → npm");
    return "npm";
  }
  if (existsSync(join(projectDir, "yarn.lock"))) {
    reasons.push("yarn.lock detected (runner supports pnpm/npm/bun only) → skipping auto JS scripts");
    return null;
  }
  if (existsSync(join(projectDir, "package.json"))) {
    reasons.push("package.json without lockfile → npm");
    return "npm";
  }
  return null;
}

export function inferRepoPolicy(projectDir, opts = {}) {
  const reasons = [];
  const baseBranch = detectBaseBranch(projectDir, reasons);
  const forge = typeof opts.forge === "string" ? opts.forge : detectForge(projectDir, reasons);
  const defaultChecks = [];
  let fullCheck = null;
  const riskRules = [];
  const pkgPath = join(projectDir, "package.json");
  const hasPkg = existsSync(pkgPath);

  if (hasPkg) {
    const pm = detectPackageManager(projectDir, reasons);
    if (pm) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : {};
        const validScript = (name) => typeof scripts[name] === "string" && scripts[name].trim() && VALID_SCRIPT_RE.test(name);
        if (validScript("check:fast")) {
          defaultChecks.push(`${pm} run check:fast`);
          reasons.push(`script "check:fast" → defaultChecks`);
        } else {
          for (const name of FAST_SCRIPT_CANDIDATES) {
            if (validScript(name)) {
              defaultChecks.push(`${pm} run ${name}`);
              reasons.push(`script "${name}" → defaultChecks`);
            }
          }
        }
        if (validScript("check")) {
          fullCheck = `${pm} run check`;
          reasons.push(`script "check" → fullCheck`);
        } else if (validScript("test")) {
          fullCheck = `${pm} run test`;
          reasons.push(`script "test" → fullCheck`);
        }
      } catch {
        reasons.push("package.json could not be parsed → no JS scripts inferred");
      }
    }
  }

  // Minimal Python fallback when no JS checks were detected
  const pyprojectPath = join(projectDir, "pyproject.toml");
  const pyStructuredChecks = [];
  if (defaultChecks.length === 0 && !fullCheck && existsSync(pyprojectPath)) {
    try {
      const pyText = readFileSync(pyprojectPath, "utf8");
      if (/\bruff\b/i.test(pyText)) {
        pyStructuredChecks.push({ label: "ruff check", bin: "ruff", args: ["check", "."] });
        reasons.push("pyproject.toml mentions ruff → structuredCheck");
      }
      if (/\bpytest\b/i.test(pyText)) {
        pyStructuredChecks.push({ label: "pytest", bin: "pytest", args: [] });
        reasons.push("pyproject.toml mentions pytest → structuredCheck");
      }
    } catch {
      reasons.push("pyproject.toml could not be parsed → skipped");
    }
  }

  const r2Patterns = [];
  for (const item of HIGH_RISK_DIRS) {
    if (existsSync(join(projectDir, item.dir))) {
      r2Patterns.push(item.pattern);
      reasons.push(`directory "${item.dir}/" exists → risk 2`);
    }
  }
  if (hasPkg) {
    r2Patterns.push("package.json");
    reasons.push(`"package.json" exists → risk 2`);
  }
  if (r2Patterns.length > 0) {
    riskRules.push({
      match: r2Patterns,
      risk: 2,
      requiresNegativeTest: true,
      ...(fullCheck ? { requiresFullCheck: true } : {}),
      reason: "Auto-detected sensitive paths (infra, CI, migrations or root package.json)",
    });
  }
  if (pyStructuredChecks.length > 0) {
    riskRules.push({
      match: ["**/*.py", "pyproject.toml"],
      risk: 1,
      reason: "Auto-detected Python checks",
      structuredChecks: pyStructuredChecks,
    });
  }

  const policy = {
    baseBranch,
    forge,
    allowNoChecks: false,
    defaultChecks,
    ...(fullCheck ? { fullCheck } : {}),
    riskRules,
  };

  return { policy, reasons };
}
