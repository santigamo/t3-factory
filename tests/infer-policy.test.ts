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
});
