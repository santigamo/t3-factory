// Minimal Forge port (GitHub via `gh`, or `none` for local/non-GitHub repos).
import { execFileSync } from "node:child_process";

// GitHub's list gives no more files than this per PR.
const PR_FILES_MAX = 100;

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
      ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,headRefName,files,isDraft,updatedAt,isCrossRepository"],
      {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
        // The repo is always the one in `projectDir`, and the output plain JSON (as ghRunner).
        env: { ...process.env, GH_REPO: "", GH_PROMPT_DISABLED: "1", GH_FORCE_TTY: "", NO_COLOR: "1" },
      },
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
      const otherPaths = files.filter((p) => !allowed.has(p));
      conflicts.push({
        number: pr.number,
        title: String(pr.title || ""),
        branch: String(pr.headRefName || ""),
        overlappingPaths: overlapping,
        otherPaths,
        draft: pr.isDraft === true,
        updatedAt: typeof pr.updatedAt === "string" ? pr.updatedAt : null,
        // Its branch lives in another repo: nothing here can start from it.
        ...(typeof pr.isCrossRepository === "boolean" ? { fork: pr.isCrossRepository } : {}),
        ...(files.length >= PR_FILES_MAX ? { cortado: true } : {}),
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
