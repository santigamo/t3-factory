// Minimal Forge port (GitHub via `gh`, or `none` for local/non-GitHub repos).
import { execFileSync } from "node:child_process";

export function detectOpenPrConflicts({ projectDir, allowedPaths, excludePrNumber = null, forge = "github" }) {
  if (forge === "none") {
    return { status: "clear", error: null, openPrCount: 0, conflicts: [] };
  }
  const allowed = new Set(Array.isArray(allowedPaths) ? allowedPaths : []);
  if (allowed.size === 0) {
    return { status: "clear", error: null, openPrCount: 0, conflicts: [] };
  }

  let raw = "";
  try {
    raw = execFileSync(
      "gh",
      ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,headRefName,files"],
      { cwd: projectDir, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    return {
      status: "unknown",
      error: String(err?.stderr || err?.message || "gh pr list falló").trim().slice(0, 300),
      openPrCount: null,
      conflicts: [],
    };
  }

  let prs;
  try {
    prs = JSON.parse(raw);
    if (!Array.isArray(prs)) throw new Error("salida no es un array");
  } catch (err) {
    return {
      status: "unknown",
      error: `JSON inválido de gh pr list: ${err?.message || err}`,
      openPrCount: null,
      conflicts: [],
    };
  }

  if (prs.length >= 200) {
    return {
      status: "unknown",
      error: "Límite de 200 PRs abiertos alcanzado; no se garantiza ausencia de conflictos.",
      openPrCount: prs.length,
      conflicts: [],
    };
  }

  const conflicts = [];
  for (const pr of prs) {
    if (excludePrNumber !== null && pr.number === excludePrNumber) continue;
    const files = Array.isArray(pr.files) ? pr.files.map((f) => f?.path).filter(Boolean) : [];
    const overlapping = files.filter((p) => allowed.has(p));
    if (overlapping.length > 0) {
      const otherPaths = files.filter((p) => !allowed.has(p)).slice(0, 30);
      conflicts.push({
        number: pr.number,
        title: String(pr.title || ""),
        branch: String(pr.headRefName || ""),
        overlappingPaths: overlapping,
        otherPaths,
      });
    }
  }

  return {
    status: conflicts.length > 0 ? "conflict" : "clear",
    error: null,
    openPrCount: prs.length,
    conflicts,
  };
}
