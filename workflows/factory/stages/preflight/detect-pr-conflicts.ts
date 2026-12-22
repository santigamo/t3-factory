// Thin wrapper over shared Forge port for deterministic PR overlap checks.
import { detectOpenPrConflicts } from "../../shared/forge.ts";
import { matchGlob, matchGuard, normalizeRelPath } from "../../shared/glob.ts";

// A draft nobody has touched for `days` (policy `parkedPrDays`). Any activity on the PR starts it over.
export function isParked(pr, days, now = Date.now()) {
  const last = Date.parse(pr.updatedAt || "");
  return Number.isInteger(days) && days > 0 && pr.draft === true && Number.isFinite(last) && now - last >= days * 86400000;
}

// May the advisor settle a clash with this live PR? Never when the plan and the PR both touch an area the policy
// keeps for a person, not only the same file (two migrations with different names clash too), nor when GitHub
// did not give the PR's whole list. Decided here, inside the journaled step: a policy edited later changes nothing.
function advisorMaySettle(activos, planned, files, cortado) {
  if (activos?.modo !== "advisor" || cortado) return false;
  return !(activos.askPaths || []).some((g) => planned.some((p) => matchGuard(g, p)) && files.some((f) => matchGuard(g, f)));
}

export function detectPrConflicts(projectDir, allowedPaths, excludePrNumber = null, forge = "github", parkedPrDays = null, activos = null) {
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
  for (const { cortado, ...c } of raw.conflicts) {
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
      const asesor = !parked && advisorMaySettle(activos, allowed, allFiles, cortado);
      // All its other files: they close paths of this run.
      conflicts.push({ ...c, overlappingPaths: overlapping, otherPaths, ...(parked ? { parked } : {}), ...(asesor ? { asesor } : {}) });
    }
  }
  return { ...raw, status: conflicts.length > 0 ? "conflict" : "clear", conflicts };
}
