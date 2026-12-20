// Single source of truth for T3 Code home and factory storage paths.
import { homedir } from "node:os";
import { join } from "node:path";

export function resolveT3Home() {
  return process.env.T3CODE_HOME || process.env.T3_HOME || join(homedir(), ".t3");
}

export function getRunsRoot() {
  return join(resolveT3Home(), "factory-runs");
}

export function getWorktreesRoot() {
  return join(resolveT3Home(), "worktrees", "factory");
}

export function getGlobalPoliciesDirs() {
  const home = resolveT3Home();
  return [
    join(home, "factory", "policies"),
    join(home, "workflows", "factory", "policies"),
  ];
}
