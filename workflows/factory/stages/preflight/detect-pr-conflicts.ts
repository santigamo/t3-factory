// Detect open PR file overlaps deterministically (0 tokens, single `gh pr list`).
import { execFileSync } from "node:child_process";
import { matchGlob, normalizeRelPath } from "../../shared/glob.ts";

const PR_LIMIT = 200;

export function detectPrConflicts(projectDir, allowedPaths, excludePrNumber = null) {
  const allowed = (Array.isArray(allowedPaths) ? allowedPaths : [])
    .map((p) => normalizeRelPath(p))
    .filter((n) => n.ok)
    .map((n) => n.path);
  if (allowed.length === 0) {
    return { status: "clear", error: null, openPrCount: 0, conflicts: [] };
  }
  try {
    const out = execFileSync(
      "gh",
      ["pr", "list", "--state", "open", "--limit", String(PR_LIMIT), "--json", "number,title,headRefName,files"],
      { cwd: projectDir, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
    );
    const prs = JSON.parse(out);
    if (!Array.isArray(prs)) {
      return {
        status: "unknown",
        error: "Respuesta inesperada de gh pr list",
        openPrCount: null,
        conflicts: [],
      };
    }
    if (prs.length >= PR_LIMIT) {
      return {
        status: "unknown",
        error: `gh pr list alcanzó el límite (${PR_LIMIT} PRs abiertos); resultado posiblemente truncado.`,
        openPrCount: prs.length,
        conflicts: [],
      };
    }
    const conflicts = [];
    for (const pr of prs) {
      const prNum = Number(pr.number);
      if (excludePrNumber != null && prNum === Number(excludePrNumber)) continue;
      const files = Array.isArray(pr.files)
        ? pr.files
            .map((f) => normalizeRelPath(f?.path))
            .filter((n) => n.ok)
            .map((n) => n.path)
        : [];
      const overlapping = [];
      const otherPaths = [];
      for (const fp of files) {
        if (allowed.some((ap) => matchGlob(ap, fp) || ap === fp)) {
          overlapping.push(fp);
        } else {
          otherPaths.push(fp);
        }
      }
      if (overlapping.length > 0) {
        conflicts.push({
          number: prNum,
          title: String(pr.title || ""),
          branch: String(pr.headRefName || ""),
          overlappingPaths: overlapping,
          otherPaths: otherPaths.slice(0, 30),
        });
      }
    }
    return {
      status: conflicts.length > 0 ? "conflict" : "clear",
      error: null,
      openPrCount: prs.length,
      conflicts,
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).trim().slice(0, 200);
    return { status: "unknown", error: msg || "gh pr list falló", openPrCount: null, conflicts: [] };
  }
}
