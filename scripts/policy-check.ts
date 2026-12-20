#!/usr/bin/env node
// Validate a repository policy (either a repo directory or a direct .json policy file).
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { loadRepoPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const targetArg = args.find((a) => !a.startsWith("--"));
const target = targetArg ? resolve(targetArg) : process.cwd();

if (!existsSync(target)) {
  if (asJson) console.log(JSON.stringify({ ok: false, error: `Path not found: ${target}` }));
  else console.error(`[error] Path not found: ${target}`);
  process.exit(1);
}

try {
  let source;
  let policy;
  let inferredReasons = [];
  if (statSync(target).isFile()) {
    source = target;
    policy = JSON.parse(readFileSync(target, "utf8"));
    validatePolicy(policy, target);
  } else {
    ({ source, policy, inferredReasons = [] } = loadRepoPolicy(target));
  }
  const r2Rules = (policy.riskRules || []).filter((r) => r.risk === 2).length;
  const hasChecks =
    (Array.isArray(policy.defaultChecks) && policy.defaultChecks.length > 0) ||
    Boolean(policy.fullCheck) ||
    (Array.isArray(policy.riskRules) &&
      policy.riskRules.some(
        (r) =>
          (Array.isArray(r.checks) && r.checks.length > 0) ||
          (Array.isArray(r.structuredChecks) && r.structuredChecks.length > 0),
      ));

  const ok = hasChecks || Boolean(policy.allowNoChecks);
  if (asJson) {
    console.log(
      JSON.stringify({
        ok,
        source,
        baseBranch: policy.baseBranch ?? "main",
        forge: policy.forge ?? "github",
        allowNoChecks: Boolean(policy.allowNoChecks),
        defaultChecks: policy.defaultChecks || [],
        fullCheck: policy.fullCheck || null,
        riskRulesCount: (policy.riskRules || []).length,
        r2RulesCount: r2Rules,
        hasChecks,
        inferredReasons,
      }),
    );
    process.exit(ok ? 0 : 1);
  }

  console.log(`[ok] Policy valid: ${source}`);
  console.log(`  baseBranch:    ${policy.baseBranch ?? "main"}`);
  console.log(`  forge:         ${policy.forge ?? "github"}`);
  console.log(`  allowNoChecks: ${policy.allowNoChecks ? "true" : "false"}`);
  console.log(`  defaultChecks: ${(policy.defaultChecks || []).join(", ") || "(none)"}`);
  console.log(`  fullCheck:     ${policy.fullCheck || "(none)"}`);
  console.log(`  riskRules:     ${(policy.riskRules || []).length} (${r2Rules} R2)`);
  console.log(`  contextHints:  ${(policy.contextHints || []).length}`);
  if (inferredReasons.length > 0) {
    console.log("  inferred:");
    for (const r of inferredReasons) console.log(`    - ${r}`);
  }
  if (!hasChecks && !policy.allowNoChecks) {
    console.warn(`[warn] No checks configured/detected and allowNoChecks is false — runs will fail closed.`);
    console.warn(`       Run: bun run policy:init ${target}`);
    process.exit(1);
  }
} catch (err) {
  if (asJson) console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  else console.error(`[error] ${err?.message || err}`);
  process.exit(1);
}
