// Stage 03 · wait-ci: read the PR's checks on the exact commit and decide passing / failing /
// pending. T3's own PR wait only says "not pending any more" and may settle on the checks that
// exist so far (a 3-second title lint before the 90-second required job registers), so this reads
// GitHub directly, dedupes re-runs and requires the base branch's required checks to be there.

// Allowlists: a conclusion or state we do not know is not green.
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED"]);

// When a check entry happened. A run queued again (no time yet) is the newest one.
function stamp(c) {
  const t = Date.parse(c.completedAt || c.startedAt || c.createdAt || "");
  if (Number.isFinite(t)) return t;
  return String(c.status || "").toUpperCase() !== "COMPLETED" && c.name ? Number.MAX_SAFE_INTEGER : 0;
}

function stateOf(c, isContext) {
  if (isContext) {
    const st = String(c.state || "").toUpperCase();
    return st === "SUCCESS" ? "passing" : PENDING_STATES.has(st) ? "pending" : "failing";
  }
  if (String(c.status || "").toUpperCase() !== "COMPLETED") return "pending";
  return PASSING_CONCLUSIONS.has(String(c.conclusion || "").toUpperCase()) ? "passing" : "failing";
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
    if (!prev || stamp(c) >= prev.at) {
      byKey.set(key, { name, workflow: isContext ? null : c.workflowName || null, state: stateOf(c, isContext), url: c.detailsUrl || c.targetUrl || null, at: stamp(c) });
    }
  }
  return [...byKey.values()].map(({ at, ...rest }) => rest);
}

// verdict: passing | failing | pending | none | closed | moved. `repetidos`: the red checks whose jobs were sent to run
// again; GitHub gives each new try another URL, so one that still shows the old one has not started over yet.
export function evaluateCi({ pr, expectedSha, required = [], repetidos = [] }) {
  const state = String(pr?.state || "").toUpperCase();
  if (state !== "OPEN") return { verdict: "closed", state, checks: [], missing: [], failing: [] };
  if (pr.headRefOid !== expectedSha) return { verdict: "moved", headRefOid: pr.headRefOid, checks: [], missing: [], failing: [] };
  const old = new Set(repetidos.map((c) => c.url));
  const checks = latestChecks(pr.statusCheckRollup).map((c) => (c.state === "failing" && old.has(c.url) ? { ...c, state: "pending" } : c));
  const names = new Set(checks.map((c) => c.name));
  const missing = required.filter((r) => !names.has(r));
  // Any red check counts, required or not: the supervisor should not get a PR with red marks.
  const failing = checks.filter((c) => c.state === "failing");
  const pending = checks.filter((c) => c.state === "pending");
  // Red only once nothing is left to finish: what failed runs again together.
  const verdict = pending.length || missing.length ? "pending" : failing.length ? "failing" : checks.length ? "passing" : "none";
  return { verdict, checks, missing, failing };
}

// Required status checks of the base branch: rulesets plus classic branch protection.
export function requiredChecksOf(gh, base) {
  const out = new Set();
  // Throws when the repo or its rulesets cannot be read: unknown is not "nothing required".
  const repo = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
  let rules = [];
  try {
    rules = JSON.parse(gh(["api", `repos/${repo}/rules/branches/${encodeURIComponent(base)}`]) || "[]");
  } catch (err) {
    if (!/404/.test(String(err?.stderr || err?.message || err))) throw err;
  }
  for (const r of Array.isArray(rules) ? rules : []) {
    if (r?.type !== "required_status_checks") continue;
    for (const c of r.parameters?.required_status_checks || []) if (c?.context) out.add(c.context);
  }
  try {
    const prot = JSON.parse(gh(["api", `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`]) || "{}");
    for (const c of prot?.contexts || []) out.add(c);
    for (const c of prot?.checks || []) if (c?.context) out.add(c.context);
  } catch (err) {
    // 404 when the branch is not protected; 403 without admin rights (rulesets above still count).
    // Anything else (5xx, network) is unknown, not "nothing required".
    if (!/40[34]/.test(String(err?.stderr || err?.message || err))) throw err;
  }
  return [...out];
}

// Runs the failed jobs again, once: a red CI may be a flaky test and not the change. "repetido": they are running or
// ran again (also when T3 died after asking); "espera": the run has jobs left, ask later; "no": the red counts, because
// it already is a second try, some check is not from GitHub Actions or GitHub would not do it.
export function rerunFailed(gh, failing) {
  const ids = failing.map((c) => /\/actions\/runs\/(\d+)\//.exec(c.url || "")?.[1]);
  if (!ids.length || !ids.every(Boolean)) return "no";
  try {
    const runs = [...new Set(ids)].map((id) => ({ id, ...JSON.parse(gh(["run", "view", id, "--json", "status,attempt,jobs"])) }));
    const isRed = (url) => failing.some((c) => c.url === url);
    if (runs.some((r) => r.attempt > 1 && r.jobs.some((j) => isRed(j.url)))) return "no";
    const first = runs.filter((r) => r.attempt === 1);
    if (first.some((r) => r.status !== "completed")) return "espera";
    for (const r of first) gh(["run", "rerun", r.id, "--failed"]);
    return "repetido";
  } catch {
    return "no";
  }
}

export function readPr(gh, number) {
  return JSON.parse(gh(["pr", "view", String(number), "--json", "state,headRefOid,isDraft,url,statusCheckRollup"]));
}
