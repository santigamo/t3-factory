import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inferRepoPolicy } from "../workflows/factory/shared/infer-policy.ts";
import { applyPolicy, loadRepoPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";

function withTmpRepo(setup, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-infer-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    setup(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("zero-config inferRepoPolicy", () => {
  test("infers pnpm scripts, baseBranch, forge: none, and R2 rules for conventional dirs", () => {
    withTmpRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        fs.writeFileSync(
          path.join(dir, "package.json"),
          JSON.stringify({
            name: "demo",
            scripts: { "check:fast": "eslint .", check: "vitest run", test: "vitest run" },
          }),
        );
        fs.mkdirSync(path.join(dir, "infra"), { recursive: true });
        fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
      },
      (dir) => {
        const { policy, reasons } = inferRepoPolicy(dir);
        expect(() => validatePolicy(policy, "inferred")).not.toThrow();
        expect(policy.baseBranch).toBe("main");
        expect(policy.forge).toBe("none");
        expect(policy.allowNoChecks).toBe(false);
        expect(policy.defaultChecks).toEqual(["pnpm run check:fast"]);
        expect(policy.fullCheck).toBe("pnpm run check");
        expect(policy.riskRules.length).toBe(1);
        expect(policy.riskRules[0].risk).toBe(2);
        expect(policy.riskRules[0].match).toContain("infra/**");
        expect(policy.riskRules[0].match).toContain(".github/workflows/**");
        expect(policy.riskRules[0].match).toContain("package.json");
        expect(policy.riskRules[0].requiresFullCheck).toBe(true);
        expect(reasons.length).toBeGreaterThan(0);

        const loaded = loadRepoPolicy(dir);
        expect(loaded.source).toBe("inferred");
        const applied = applyPolicy(dir, { allowedPaths: ["infra/main.ts"], stayClearPaths: [], riskSuggested: 1 });
        expect(applied.policySource).toBe("inferred");
        expect(applied.riskLevel).toBe(2);
        expect(applied.requiredChecks).toEqual(["pnpm run check:fast", "pnpm run check"]);
      },
    );
  });

  test("infers pytest/ruff structuredChecks for Python repos without package.json", () => {
    withTmpRepo(
      (dir) => {
        fs.writeFileSync(
          path.join(dir, "pyproject.toml"),
          "[project]\nname = 'pyapp'\n[tool.pytest.ini_options]\n[tool.ruff]\n",
        );
      },
      (dir) => {
        const { policy } = inferRepoPolicy(dir);
        expect(() => validatePolicy(policy, "inferred")).not.toThrow();
        expect(policy.defaultChecks).toEqual([]);
        expect(policy.riskRules.some((r) => (r.structuredChecks || []).some((sc) => sc.bin === "pytest"))).toBe(true);
        expect(policy.riskRules.some((r) => (r.structuredChecks || []).some((sc) => sc.bin === "ruff"))).toBe(true);
      },
    );
  });

  test("stays fail-closed when no checks can be inferred", () => {
    withTmpRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, "README.md"), "# empty\n");
      },
      (dir) => {
        const { policy } = inferRepoPolicy(dir);
        expect(() => validatePolicy(policy, "inferred")).not.toThrow();
        expect(policy.allowNoChecks).toBe(false);
        expect(policy.defaultChecks).toEqual([]);
        expect(policy.riskRules).toEqual([]);
      },
    );
  });

  test("explicit .t3/factory.policy.json overrides zero-config inference", () => {
    withTmpRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
        fs.mkdirSync(path.join(dir, ".t3"), { recursive: true });
        fs.writeFileSync(
          path.join(dir, ".t3", "factory.policy.json"),
          JSON.stringify({ baseBranch: "develop", forge: "none", defaultChecks: ["npm run test"] }),
        );
      },
      (dir) => {
        const loaded = loadRepoPolicy(dir);
        expect(loaded.source.endsWith(".t3/factory.policy.json")).toBe(true);
        expect(loaded.policy.baseBranch).toBe("develop");
      },
    );
  });

  test("github remote without gh CLI keeps forge: github (fail-closed)", () => {
    const gitOnlyBin = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-gitonly-"));
    try {
      const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      fs.symlinkSync(gitPath, path.join(gitOnlyBin, "git"));
      withTmpRepo(
        (dir) => {
          execFileSync("git", ["remote", "add", "origin", "https://github.com/example/demo.git"], { cwd: dir });
          fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
        },
        (dir) => {
          const origPath = process.env.PATH;
          try {
            process.env.PATH = gitOnlyBin;
            const { policy } = inferRepoPolicy(dir);
            expect(policy.forge).toBe("github");
          } finally {
            process.env.PATH = origPath;
          }
        },
      );
    } finally {
      fs.rmSync(gitOnlyBin, { recursive: true, force: true });
    }
  });

  test("policy-init rejects symlinked .t3 dir and dangling destination symlink", () => {
    const ext = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-ext-"));
    try {
      withTmpRepo(
        (dir) => {
          fs.symlinkSync(ext, path.join(dir, ".t3"));
        },
        (dir) => {
          let failed = false;
          try {
            execFileSync("node", ["--experimental-strip-types", path.resolve(import.meta.dir, "../scripts/policy-init.ts"), dir, "--force"], { stdio: "pipe" });
          } catch {
            failed = true;
          }
          expect(failed).toBe(true);
          expect(fs.existsSync(path.join(ext, "factory.policy.json"))).toBe(false);
        },
      );

      withTmpRepo(
        (dir) => {
          fs.mkdirSync(path.join(dir, ".t3"), { recursive: true });
          fs.symlinkSync(path.join(ext, "dangling.json"), path.join(dir, ".t3", "factory.policy.json"));
        },
        (dir) => {
          let failed = false;
          try {
            execFileSync("node", ["--experimental-strip-types", path.resolve(import.meta.dir, "../scripts/policy-init.ts"), dir, "--force"], { stdio: "pipe" });
          } catch {
            failed = true;
          }
          expect(failed).toBe(true);
          expect(fs.existsSync(path.join(ext, "dangling.json"))).toBe(false);
        },
      );
    } finally {
      fs.rmSync(ext, { recursive: true, force: true });
    }
  });

  test("policy-check --json exits 1 when no checks exist", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-empty-"));
    try {
      let exitCode = 0;
      let stdout = "";
      try {
        stdout = execFileSync(
          "node",
          ["--experimental-strip-types", path.resolve(import.meta.dir, "../scripts/policy-check.ts"), "--json", emptyDir],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err) {
        exitCode = err.status;
        stdout = err.stdout || "";
      }
      expect(exitCode).toBe(1);
      const parsed = JSON.parse(stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.hasChecks).toBe(false);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
