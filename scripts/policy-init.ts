#!/usr/bin/env node
// Generate .t3/factory.policy.json pre-populated with zero-config repo detection.
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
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

const repoReal = realpathSync(repoDir);
const { policy, reasons } = inferRepoPolicy(repoReal);
validatePolicy(policy, "inferred");

const json = JSON.stringify(policy, null, 2) + "\n";
if (dryRun) {
  process.stdout.write(json);
  process.exit(0);
}

const t3Dir = join(repoReal, ".t3");
const outPath = join(t3Dir, "factory.policy.json");

try {
  const dirStat = lstatSync(t3Dir);
  if (dirStat.isSymbolicLink()) {
    console.error(`[error] Refusing to write into symlinked directory: ${t3Dir}`);
    process.exit(1);
  }
  if (!dirStat.isDirectory()) {
    console.error(`[error] Path is not a directory: ${t3Dir}`);
    process.exit(1);
  }
} catch (err) {
  if (err?.code !== "ENOENT") {
    console.error(`[error] Cannot inspect ${t3Dir}: ${err?.message || err}`);
    process.exit(1);
  }
  mkdirSync(t3Dir, { recursive: true });
}

const t3DirReal = realpathSync(t3Dir);
if (t3DirReal !== repoReal && !t3DirReal.startsWith(repoReal + sep)) {
  console.error(`[error] Refusing to write outside repository root: ${t3DirReal}`);
  process.exit(1);
}

let outExists = false;
try {
  const fileStat = lstatSync(outPath);
  if (fileStat.isSymbolicLink()) {
    console.error(`[error] Refusing to follow symlink at destination: ${outPath}`);
    process.exit(1);
  }
  if (!fileStat.isFile()) {
    console.error(`[error] Destination is not a regular file: ${outPath}`);
    process.exit(1);
  }
  outExists = true;
} catch (err) {
  if (err?.code !== "ENOENT") {
    console.error(`[error] Cannot inspect ${outPath}: ${err?.message || err}`);
    process.exit(1);
  }
}

if (outExists && !force) {
  console.error(`[error] ${outPath} already exists (pass --force to overwrite, or --dry-run to preview).`);
  process.exit(1);
}

const parentReal = realpathSync(dirname(outPath));
if (parentReal !== repoReal && !parentReal.startsWith(repoReal + sep)) {
  console.error(`[error] Refusing to write outside repository root: ${parentReal}`);
  process.exit(1);
}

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
