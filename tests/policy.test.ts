import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPolicy, resolveModel, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";

function withTmpPolicy(policyObj, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-pol-"));
  try {
    fs.mkdirSync(path.join(tmp, ".t3"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".t3", "factory.policy.json"), JSON.stringify(policyObj));
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe("applyPolicy & validatePolicy", () => {
  test("example.json template passes strict validatePolicy", () => {
    const examplePath = path.resolve(import.meta.dir, "../workflows/factory/policies/example.json");
    const parsed = JSON.parse(fs.readFileSync(examplePath, "utf8"));
    expect(() => validatePolicy(parsed, examplePath)).not.toThrow();
    expect(parsed.forge).toBe("github");
    expect(parsed.allowNoChecks).toBe(false);
    expect(parsed.models?.techLead).toBeDefined();
    expect(parsed.models?.advisor).toBeDefined();
    expect(Array.isArray(parsed.contextHints)).toBe(true);
  });

  test("rejects unknown top-level and nested policy keys (catches typos fail-closed)", () => {
    expect(() => validatePolicy({ defaultCheck: ["pnpm test"] })).toThrow(/clave desconocida "defaultCheck"/);
    expect(() => validatePolicy({ models: { reviewer: { instanceId: "a", model: "b" } } })).toThrow(/clave desconocida "reviewer"/);
    expect(() => validatePolicy({ riskRules: [{ match: ["src/**"], risk: 2, check: ["pnpm test"] }] })).toThrow(/clave desconocida "check"/);
  });

  test("rejects string risk '2' instead of silently downgrading to 1", () => {
    expect(() =>
      validatePolicy({ riskRules: [{ match: ["src/**"], risk: "2" }] }),
    ).toThrow(/entero 1 o 2/);
  });

  test("rejects malformed and conflicting structuredChecks even when unmatched", () => {
    expect(() =>
      validatePolicy({
        riskRules: [
          {
            match: ["never/**"],
            structuredChecks: [{ label: "x", bin: "node", args: [123], env: { API_TOKEN: "sk-secret-do-not-leak" } }],
          },
        ],
      }),
    ).toThrow(/malformado/);
    try {
      validatePolicy({
        riskRules: [
          {
            match: ["never/**"],
            structuredChecks: [{ label: "x", bin: "node", args: [123], env: { API_TOKEN: "sk-secret-do-not-leak" } }],
          },
        ],
      });
    } catch (err) {
      expect(String(err.message)).not.toContain("sk-secret-do-not-leak");
      expect(String(err.message)).not.toContain("API_TOKEN");
    }

    expect(() =>
      validatePolicy({
        riskRules: [
          { match: ["a/**"], structuredChecks: [{ label: "dup", bin: "node", args: ["-v"] }] },
          { match: ["b/**"], structuredChecks: [{ label: "dup", bin: "node", args: ["-e", "1"] }] },
        ],
      }),
    ).toThrow(/conflicto/);
  });

  test("fails closed when requiresFullCheck is true without fullCheck", () => {
    withTmpPolicy(
      { riskRules: [{ match: ["src/**"], risk: 2, requiresFullCheck: true }] },
      (dir) => {
        expect(() =>
          applyPolicy(dir, { allowedPaths: ["src/a.ts"], stayClearPaths: [], riskSuggested: 1 }),
        ).toThrow(/fullCheck/);
      },
    );
  });

  test("partial workerByRisk falls back to risk-2 default for risk 2 (not risk 1)", () => {
    const picked = resolveModel("worker", 2, {}, {
      workerByRisk: { "1": { instanceId: "opencode", model: "cheap-model" } },
    });
    expect(picked.model).not.toBe("cheap-model");
    expect(picked.instanceId).toBe("antigravity");
  });

  test("drops checks the full check provably runs, keeps the rest (stops at cd)", () => {
    withTmpPolicy(
      {
        fullCheck: "bun run check",
        riskRules: [
          { match: ["api/**"], risk: 2, requiresFullCheck: true, checks: ["bun run check"] },
          { match: ["**"], risk: 1, checks: ["bun run lint", "bun run test:workers:a", "bun run test", "bun run e2e", "make smoke"] },
        ],
      },
      (dir) => {
        fs.writeFileSync(
          path.join(dir, "package.json"),
          JSON.stringify({
            scripts: {
              check: "bun run lint && bun run test:workers && bun run check:site",
              "test:workers": "bun run test:workers:a && bun run test:workers:b",
              "check:site": "cd apps/site && bun run test && bun run build",
              lint: "biome lint .",
              test: "bun test",
              e2e: "playwright test",
            },
          }),
        );
        const res = applyPolicy(dir, { allowedPaths: ["api/x.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" });
        // lint and test:workers:a run inside check; root `test` only appears after `cd apps/site`, so it stays.
        expect(res.requiredChecks).toEqual(["bun run check", "bun run test", "bun run e2e", "make smoke"]);
        const r1 = applyPolicy(dir, { allowedPaths: ["web/x.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "x" });
        expect(r1.requiredChecks).toEqual(["bun run lint", "bun run test:workers:a", "bun run test", "bun run e2e", "make smoke"]);
      },
    );
  });

  test("rejects unnormalized match pattern like './src/**' instead of silently dropping risk", () => {
    expect(() =>
      validatePolicy({ riskRules: [{ match: ["./src/**"], risk: 2 }] }),
    ).toThrow(/patrón inválido/);
  });

  test("derives deterministic branch when taskId is absent (same rootRunId => same branch)", () => {
    withTmpPolicy({ baseBranch: "main", defaultChecks: ["pnpm run check"] }, (dir) => {
      const a = applyPolicy(dir, { allowedPaths: ["a.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "Fix button", rootRunId: "run-xyz" });
      const b = applyPolicy(dir, { allowedPaths: ["a.ts"], stayClearPaths: [], riskSuggested: 1 }, { task: "Fix button", rootRunId: "run-xyz" });
      expect(a.branch).toBe(b.branch);
      expect(a.branch).toMatch(/^feat\/task-[0-9a-f]{8}$/);
    });
  });

  test("supports forge: none, contextHints, and heading taskId without leaking body paths", () => {
    withTmpPolicy(
      {
        baseBranch: "main",
        forge: "none",
        defaultChecks: ["pnpm run check"],
        contextHints: ["Always inspect contracts/ first"],
        riskRules: [{ match: ["infra/**"], risk: 2, checks: ["pnpm --filter @org/infra test"] }],
      },
      (dir) => {
        const res = applyPolicy(
          dir,
          { allowedPaths: ["infra/src/main.ts"], stayClearPaths: [], riskSuggested: 1 },
          { task: "# Task P1: enable trigger\nSee ~/some-wiki/doc.md" },
        );
        expect(res.forge).toBe("none");
        expect(res.riskLevel).toBe(2);
        expect(res.taskId).toBe("p1-enable-trigger");
        expect(res.contextHints).toEqual(["Always inspect contracts/ first"]);
        expect(res.requiredChecks).toEqual(["pnpm run check", "pnpm --filter @org/infra test"]);
      },
    );
  });
});

describe("negative test and feasibility (risk 2)", () => {
  const sitePolicy = {
    defaultChecks: ["bun run lint"],
    riskRules: [
      { match: ["apps/site/**"], risk: 1, reason: "Sitio público y enlaces", checks: ["bun run check:site"] },
      { match: ["packages/contract/**"], risk: 2, reason: "Contrato público" },
    ],
  };
  const plan = (allowedPaths, riskSuggested = 2) => ({ allowedPaths, stayClearPaths: [], riskSuggested });

  test("content-only change with risk 2 from the Tech Lead alone: no negative test, plan viable (a legal page)", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      const res = applyPolicy(dir, plan(["apps/site/src/page-content/privacy.html", "docs/privacy.md"]), { task: "x" });
      expect(res.riskLevel).toBe(2);
      expect(res.requiresNegativeTest).toBe(false);
      expect(res.viabilidad).toEqual({ ok: true, errores: [] });
    });
  });

  test("risk 2 from the Tech Lead on code still asks for a negative test; without a test path the plan is not viable", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      const res = applyPolicy(dir, plan(["apps/gateway/src/rpc.ts"]), { task: "x" });
      expect(res.requiresNegativeTest).toBe(true);
      expect(res.viabilidad.ok).toBe(false);
      expect(res.viabilidad.errores[0]).toMatch(/allowedPaths no incluye ningún archivo de test/);
    });
  });

  test("only a test file in the plan makes it viable: folders, globs and extensionless files do not", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      expect(applyPolicy(dir, plan(["apps/gateway/src/rpc.ts", "apps/gateway/tests/rpc.spec.ts"]), { task: "x" }).viabilidad.ok).toBe(true);
      expect(applyPolicy(dir, plan(["apps/gateway/src/rpc.ts", "apps/gateway/tests/"]), { task: "x" }).viabilidad.ok).toBe(false);
      expect(applyPolicy(dir, plan(["apps/gateway/src/rpc.ts", "Dockerfile"]), { task: "x" }).viabilidad.ok).toBe(false);
    });
  });

  test("files that can run code are not content: .mdx, .txt and .svg still ask for a negative test", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      for (const f of ["docs/page.mdx", "requirements.txt", "public/logo.svg"]) {
        expect(applyPolicy(dir, plan([f]), { task: "x" }).requiresNegativeTest).toBe(true);
      }
    });
  });

  test("a risk-2 opt-out on one module does not silence the negative test for code elsewhere", () => {
    const pol = { defaultChecks: ["bun run lint"], riskRules: [{ match: ["infra/**"], risk: 2, requiresNegativeTest: false }] };
    withTmpPolicy(pol, (dir) => {
      expect(applyPolicy(dir, plan(["infra/main.tf", "apps/gateway/src/foo.ts"]), { task: "x" }).requiresNegativeTest).toBe(true);
      expect(applyPolicy(dir, plan(["infra/main.tf"]), { task: "x" }).requiresNegativeTest).toBe(false);
    });
  });

  test("a plan the Tech Lead wants closed as already solved is never stopped as not viable", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      const res = applyPolicy(dir, { ...plan(["apps/gateway/src/rpc.ts"]), veredicto: "yaResuelto" }, { task: "x" });
      expect(res.viabilidad.ok).toBe(true);
    });
  });

  test("rule flags must be real booleans", () => {
    expect(() => validatePolicy({ riskRules: [{ match: ["a/**"], risk: 2, requiresNegativeTest: "false" }] })).toThrow(/true o false/);
  });

  test("a policy rule at risk 2 keeps the negative test even for content files, and says why it is not viable", () => {
    withTmpPolicy(sitePolicy, (dir) => {
      const res = applyPolicy(dir, plan(["packages/contract/README.md"], 1), { task: "x" });
      expect(res.requiresNegativeTest).toBe(true);
      expect(res.viabilidad.ok).toBe(false);
      expect(res.viabilidad.errores[0]).toContain("Contrato público");
    });
  });

  test("a risk 2 rule that opts out of the negative test is respected", () => {
    const pol = { defaultChecks: ["bun run lint"], riskRules: [{ match: ["infra/**"], risk: 2, requiresNegativeTest: false }] };
    withTmpPolicy(pol, (dir) => {
      const res = applyPolicy(dir, plan(["infra/main.tf"], 1), { task: "x" });
      expect(res.riskLevel).toBe(2);
      expect(res.requiresNegativeTest).toBe(false);
    });
  });
});
