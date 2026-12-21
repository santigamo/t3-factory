// Stage 03 · wait-ci: read the PR's checks on the exact commit and decide passing / failing /
// pending. T3's own PR wait only says "not pending any more" and may settle on the checks that
// exist so far (a 3-second title lint before the 90-second required job registers), so this reads
// GitHub directly, dedupes re-runs and requires the base branch's required checks to be there.

const FAILED_CONCLUSIONS = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);
const FAILED_STATES = new Set(["FAILURE", "ERROR"]);

function stamp(c) {
  return Date.parse(c.completedAt || c.startedAt || "") || 0;
}

// One entry per check (latest run wins), from `gh pr view --json statusCheckRollup`.
export function latestChecks(rollup) {
  const byKey = new Map();
  for (const c of Array.isArray(rollup) ? rollup : []) {
    const isContext = c.__typename === "StatusContext" || (c.context && !c.name);
    const name = isContext ? c.context : c.name;
    if (!name) continue;
    const key = isContext ? `ctx:${name}` : `${c.workflowName || ""}/${name}`;
    const prev = byKey.get(key);
    if (!prev || stamp(c) >= stamp(prev.raw)) {
      const state = isContext
        ? String(c.state || "").toUpperCase() === "SUCCESS"
          ? "passing"
          : FAILED_STATES.has(String(c.state || "").toUpperCase())
            ? "failing"
            : "pending"
        : String(c.status || "").toUpperCase() !== "COMPLETED"
          ? "pending"
          : FAILED_CONCLUSIONS.has(String(c.conclusion || "").toUpperCase())
            ? "failing"
            : "passing";
      byKey.set(key, { name, workflow: isContext ? null : c.workflowName || null, state, url: c.detailsUrl || c.targetUrl || null, raw: c });
    }
  }
  return [...byKey.values()].map(({ raw, ...rest }) => rest);
}

// verdict: passing | failing | pending | none | closed | moved
export function evaluateCi({ pr, expectedSha, required = [] }) {
  const state = String(pr?.state || "").toUpperCase();
  if (state !== "OPEN") return { verdict: "closed", state, checks: [], missing: [], failing: [] };
  if (pr.headRefOid !== expectedSha) return { verdict: "moved", headRefOid: pr.headRefOid, checks: [], missing: [], failing: [] };
  const checks = latestChecks(pr.statusCheckRollup);
  const names = new Set(checks.map((c) => c.name));
  const missing = required.filter((r) => !names.has(r));
  // Any red check counts, required or not: the supervisor should not get a PR with red marks.
  const failing = checks.filter((c) => c.state === "failing");
  const pending = checks.filter((c) => c.state === "pending");
  const verdict = failing.length ? "failing" : pending.length || missing.length ? "pending" : checks.length ? "passing" : "none";
  return { verdict, checks, missing, failing };
}

// Required status checks of the base branch: rulesets plus classic branch protection.
export function requiredChecksOf(gh, base) {
  const out = new Set();
  let repo = "";
  try {
    repo = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
  } catch {
    return [];
  }
  try {
    const rules = JSON.parse(gh(["api", `repos/${repo}/rules/branches/${encodeURIComponent(base)}`]) || "[]");
    for (const r of Array.isArray(rules) ? rules : []) {
      if (r?.type !== "required_status_checks") continue;
      for (const c of r.parameters?.required_status_checks || []) if (c?.context) out.add(c.context);
    }
  } catch {
    // no rulesets readable
  }
  try {
    const prot = JSON.parse(gh(["api", `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`]) || "{}");
    for (const c of prot?.contexts || []) out.add(c);
    for (const c of prot?.checks || []) if (c?.context) out.add(c.context);
  } catch {
    // 404 when the branch is not protected
  }
  return [...out];
}

export function readPr(gh, number) {
  return JSON.parse(gh(["pr", "view", String(number), "--json", "state,headRefOid,isDraft,url,statusCheckRollup"]));
}
