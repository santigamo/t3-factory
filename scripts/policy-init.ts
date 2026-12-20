#!/usr/bin/env node
// Generate .t3/factory.policy.json pre-populated with zero-config repo detection.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inferRepoPolicy } from "../workflows/factory/shared/infer-policy.ts";
import { validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";

const args = process.argv.slice(2);
const force = args.includes("--force");
const dryRun = args.includes("--dry-run");
const dirArg = args.find((a) => !a.startsWith("--"));
const repoDir = dirArg ? resolve(dirArg) : process.cwd();

if (!existsSync(repoDir)) {
  console.error(`[error] Directory not found: ${repoDir}`);
  process.exit(1);
}

const { policy, reasons } = inferRepoPolicy(repoDir);
validatePolicy(policy, "inferred");

const json = JSON.stringify(policy, null, 2) + "\n";
if (dryRun) {
  process.stdout.write(json);
  process.exit(0);
}

const outPath = join(repoDir, ".t3", "factory.policy.json");
if (existsSync(outPath) && !force) {
  console.error(`[error] ${outPath} already exists (pass --force to overwrite, or --dry-run to preview).`);
  process.exit(1);
}

mkdirSync(join(repoDir, ".t3"), { recursive: true });
writeFileSync(outPath, json, "utf8");
console.log(`[ok] Wrote ${outPath}`);
for (const r of reasons) console.log(`  - ${r}`);
if (
  policy.defaultChecks.length === 0 &&
  !policy.fullCheck &&
  !policy.riskRules.some((r) => (r.checks || []).length > 0 || (r.structuredChecks || []).length > 0)
) {
  console.warn("[warn] No checks were auto-detected. Edit defaultChecks/structuredChecks before running the factory.");
}
