#!/usr/bin/env node
// Validate a repository policy (either a repo directory or a direct .json policy file).
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { loadRepoPolicy, validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";

const target = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
if (!existsSync(target)) {
  console.error(`[error] Path not found: ${target}`);
  process.exit(1);
}

try {
  let source;
  let policy;
  if (statSync(target).isFile()) {
    source = target;
    policy = JSON.parse(readFileSync(target, "utf8"));
    validatePolicy(policy, target);
  } else {
    ({ source, policy } = loadRepoPolicy(target));
  }
  const hasChecks =
    (Array.isArray(policy.defaultChecks) && policy.defaultChecks.length > 0) ||
    Boolean(policy.fullCheck) ||
    (Array.isArray(policy.riskRules) &&
      policy.riskRules.some(
        (r) => (Array.isArray(r.checks) && r.checks.length > 0) || (Array.isArray(r.structuredChecks) && r.structuredChecks.length > 0),
      ));

  console.log(`[ok] Policy valid: ${source}`);
  console.log(`  baseBranch:   ${policy.baseBranch ?? "main"}`);
  console.log(`  forge:        ${policy.forge ?? "github"}`);
  console.log(`  allowNoChecks:${policy.allowNoChecks ? " true" : " false"}`);
  console.log(`  defaultChecks:${(policy.defaultChecks || []).length}`);
  console.log(`  riskRules:    ${(policy.riskRules || []).length}`);
  console.log(`  contextHints: ${(policy.contextHints || []).length}`);
  if (!hasChecks && !policy.allowNoChecks) {
    console.warn(`[warn] No checks configured and allowNoChecks is false — runs will fail closed until checks are added.`);
    process.exit(1);
  }
} catch (err) {
  console.error(`[error] ${err?.message || err}`);
  process.exit(1);
}
