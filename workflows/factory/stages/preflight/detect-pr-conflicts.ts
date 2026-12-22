// Thin wrapper over shared Forge port for deterministic PR overlap checks.
import { detectOpenPrConflicts } from "../../shared/forge.ts";
import { matchGlob, normalizeRelPath } from "../../shared/glob.ts";

// A draft nobody has touched for `days` (policy `parkedPrDays`). Any activity on the PR starts it over.
export function isParked(pr, days, now = Date.now()) {
  const last = Date.parse(pr.updatedAt || "");
  return Number.isInteger(days) && days > 0 && pr.draft === true && Number.isFinite(last) && now - last >= days * 86400000;
}

export function detectPrConflicts(projectDir, allowedPaths, excludePrNumber = null, forge = "github", parkedPrDays = null, askPaths = null) {
  const allowed = (Array.isArray(allowedPaths) ? allowedPaths : [])
    .map((p) => normalizeRelPath(p))
    .filter((n) => n.ok)
    .map((n) => n.path);
  if (allowed.length === 0) {
    return { status: "clear", error: null, openPrCount: 0, conflicts: [] };
  }
  const raw = detectOpenPrConflicts({ projectDir, allowedPaths: allowed, excludePrNumber, forge, askPaths });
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
      const parked = isParked(c, parkedPrDays);
      conflicts.push({ ...c, overlappingPaths: overlapping, otherPaths: otherPaths.slice(0, 30), ...(parked ? { parked } : {}) });
    }
  }
  return { ...raw, status: conflicts.length > 0 ? "conflict" : "clear", conflicts };
}
