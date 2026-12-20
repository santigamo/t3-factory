// Thin wrapper over shared Forge port for deterministic PR overlap checks.
import { detectOpenPrConflicts } from "../../shared/forge.ts";
import { matchGlob, normalizeRelPath } from "../../shared/glob.ts";

export function detectPrConflicts(projectDir, allowedPaths, excludePrNumber = null, forge = "github") {
  const allowed = (Array.isArray(allowedPaths) ? allowedPaths : [])
    .map((p) => normalizeRelPath(p))
    .filter((n) => n.ok)
    .map((n) => n.path);
  if (allowed.length === 0) {
    return { status: "clear", error: null, openPrCount: 0, conflicts: [] };
  }
  const raw = detectOpenPrConflicts({ projectDir, allowedPaths: allowed, excludePrNumber, forge });
  if (raw.status !== "conflict") return raw;
  // Normalize & re-check overlap with glob matching
  const conflicts = [];
  for (const c of raw.conflicts) {
    const allFiles = [...(c.overlappingPaths || []), ...(c.otherPaths || [])]
      .map((p) => normalizeRelPath(p))
      .filter((n) => n.ok)
      .map((n) => n.path);
    const overlapping = [];
    const otherPaths = [];
    for (const fp of allFiles) {
      if (allowed.some((ap) => matchGlob(ap, fp) || ap === fp)) overlapping.push(fp);
      else otherPaths.push(fp);
    }
    if (overlapping.length > 0) {
      conflicts.push({ ...c, overlappingPaths: overlapping, otherPaths: otherPaths.slice(0, 30) });
    }
  }
  return { ...raw, status: conflicts.length > 0 ? "conflict" : "clear", conflicts };
}
