// Stage 03 · draft-pr: commit exactly the verified change, push it without force and open a draft
// PR (0 tokens). Every part is idempotent so a replay after a crash between them redoes nothing:
// an existing commit of this run and iteration, a remote already at it, or an open PR on the branch
// are reused. Repo hooks never run here: the repo's own checks already ran in `checks`, and hooks
// (beads, husky, lefthook) may mutate the tree, prompt or take minutes.
import { execFileSync } from "node:child_process";
import { deliveryBlocks, HIDDEN } from "../../shared/delivery.ts";
import { buildTemplateBody } from "../../shared/pr-template.ts";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { dropGitOperation, git, gitBuf, gitTry, listUntrackedPaths, splitNullPaths } from "../../shared/git.ts";
import { describeFindings, diffFindings, sensitivePathFindings, textFindings } from "../../shared/publish-guard.ts";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };

function gitIn(cwd, args, { input, timeout = 30000, env = GIT_ENV } = {}) {
  return execFileSync("git", [...NO_HOOKS, ...args], {
    cwd,
    input,
    timeout,
    env,
    maxBuffer: 50 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function errText(err) {
  const s = err?.stderr;
  return (Buffer.isBuffer(s) ? s.toString("utf8") : String(s || err?.message || err)).trim().slice(0, 400);
}

export function trailersOf(message) {
  const out = {};
  for (const line of String(message || "").split("\n")) {
    const m = /^(Factory-[A-Za-z]+):\s*(.+)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

export function commitMessage({ title, summary, rootRunId, iteration }) {
  return `${title.trim()}\n\n${String(summary || "").trim()}\n\nFactory-Run: ${rootRunId}\nFactory-Iteration: ${iteration}\n`;
}

function sameSet(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

// Everything that leaves the machine as text: checked before the first commit, so a leak never
// reaches a commit message, a pushed branch or a PR.
export function publishedTextFindings({ title, summary, branch, body }) {
  return [
    ...textFindings(title, "título del PR", { prose: true }),
    ...textFindings(summary, "resumen del PR", { prose: true }),
    ...textFindings(body, "cuerpo del PR", { prose: true }),
    ...textFindings(branch, "nombre de la rama"),
  ];
}

// Paths that differ from `ref`, whether already committed on top of it (a replay) or still in the tree.
export function changedSince(cwd, ref) {
  return [...new Set([...splitNullPaths(gitBuf(cwd, ["diff", "--name-only", "-z", "--no-renames", ref, "--"], 30000)), ...listUntrackedPaths(cwd)])].sort();
}

const bodyHash = (text) => createHash("sha256").update(String(text || "").replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16);

// A fix round goes to the PR the run already opened: it must still be open and carry only our commits.
// Read before pushing, so nothing lands on a branch somebody merged, closed or continued.
export function assertSamePr({ gh, prNumber, branch, base, shas }) {
  const pr = JSON.parse(gh(["pr", "view", String(prNumber), "--json", "state,headRefOid,headRefName,baseRefName"]));
  if (String(pr.state).toUpperCase() !== "OPEN") throw new Error(`El PR #${prNumber} ya no está abierto (${String(pr.state).toLowerCase()}): no se publica el arreglo.`);
  if (pr.headRefName !== branch || pr.baseRefName !== base) throw new Error(`El PR #${prNumber} ya no va de ${branch} a ${base} (${pr.headRefName} a ${pr.baseRefName}): no se publica el arreglo.`);
  if (!shas.includes(pr.headRefOid)) throw new Error(`Alguien empujó al PR #${prNumber} (${String(pr.headRefOid).slice(0, 12)}): no se publica el arreglo.`);
}

// The description of a fix round replaces the previous one only if nobody edited it since. Best effort.
export function refreshPrBody({ gh, prNumber, previousHash, body }) {
  try {
    const now = bodyHash(JSON.parse(gh(["pr", "view", String(prNumber), "--json", "body"])).body);
    // A replay after the edit: it already says this.
    if (now === bodyHash(body)) return true;
    if (!previousHash || now !== previousHash) return false;
    gh(["pr", "edit", String(prNumber), "--body-file", "-"], body);
    return true;
  } catch {
    return false;
  }
}

export { bodyHash };

// Commit this iteration's verified change on top of `expectedHead`. Staging happens in a private
// index, so a failure or a crash before the commit leaves the worktree's own index as it was (the
// replay then sees the same fingerprint the checks saw).
// `currentFingerprint()` recomputes the workspace fingerprint (only meaningful before committing).
export function commitVerifiedChange({ cwd, expectedHead, changedPaths, title, summary, branch = "", body = "", rootRunId, iteration, fingerprint, currentFingerprint }) {
  const textLeaks = publishedTextFindings({ title, summary, branch, body });
  if (textLeaks.length) throw new Error(`No se publica: ${describeFindings(textLeaks)}.`);
  const head = git(cwd, ["rev-parse", "HEAD"]);
  if (head !== expectedHead) {
    // Replay after a crash: HEAD is already this run's commit for this iteration, on top of expectedHead.
    const parent = gitTry(cwd, ["rev-parse", "HEAD^"]).stdout;
    const t = trailersOf(git(cwd, ["log", "-1", "--format=%B", "HEAD"]));
    if (parent === expectedHead && t["Factory-Run"] === rootRunId && t["Factory-Iteration"] === String(iteration)
      && sameSet(splitNullPaths(gitBuf(cwd, ["diff", "--name-only", "-z", "--no-renames", expectedHead, "HEAD"], 30000)), changedPaths)) {
      // A crash right after the commit leaves the worktree's index behind it: catch it up.
      gitIn(cwd, ["reset", "-q"]);
      if (git(cwd, ["status", "--porcelain"]) === "") return { commitSha: head, reused: true };
    }
    throw new Error(`HEAD se movió (${head.slice(0, 12)}, se esperaba ${expectedHead.slice(0, 12)}): no se publica nada.`);
  }
  if (changedPaths.length === 0) throw new Error("No hay cambios que publicar.");
  if (currentFingerprint() !== fingerprint) {
    throw new Error("El árbol de trabajo cambió después de las pruebas: no se publica lo que no se probó.");
  }
  const sensitive = sensitivePathFindings(changedPaths);
  if (sensitive.length) throw new Error(`No se publica: ${describeFindings(sensitive)}.`);

  // One name per attempt: a process killed mid-way (no finally) leaves a .lock that must not block the replay.
  const indexFile = resolve(cwd, git(cwd, ["rev-parse", "--git-path", `factory-index-${rootRunId}-${iteration}-${process.pid}-${Date.now()}`]));
  const env = { ...GIT_ENV, GIT_INDEX_FILE: indexFile };
  const out = (args, timeout = 30000) => gitIn(cwd, args, { env, timeout });
  try {
    try {
      out(["read-tree", expectedHead]);
      gitIn(cwd, ["add", "-A", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: changedPaths.join("\0") + "\0" });
    } catch (err) {
      throw new Error(`git add falló: ${errText(err)}`);
    }
    const staged = splitNullPaths(out(["diff", "--cached", "--name-only", "-z", "--no-renames", expectedHead]));
    if (!sameSet(staged, changedPaths)) {
      throw new Error(`Lo preparado para commit no coincide con lo verificado (${staged.length} frente a ${changedPaths.length} rutas).`);
    }
    // Anything not staged (an unverified new file, an edit outside the plan) would stay out: stop first.
    const loose = splitNullPaths(out(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]))
      .filter((e) => /^(\?\?|.[^ ])/.test(e))
      .map((e) => e.slice(3));
    if (loose.length) throw new Error(`Hay cambios fuera de lo verificado: ${loose.slice(0, 5).join(", ")}`);
    const raw = out(["diff", "--cached", "--raw", "--no-renames", expectedHead]).toString("utf8");
    if (/^:\d{6} 160000 |^:160000 /m.test(raw)) throw new Error("El cambio toca un submódulo: no se publica.");
    const leaks = diffFindings(out(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", expectedHead], 60000).toString("utf8"));
    if (leaks.length) throw new Error(`No se publica: ${describeFindings(leaks)}.`);
    // One parent, always: a merge an agent left open would add its branch to the PR.
    dropGitOperation(cwd);
    try {
      gitIn(cwd, ["commit", "--no-verify", "-F", "-"], { env, input: commitMessage({ title, summary, rootRunId, iteration }) });
    } catch (err) {
      throw new Error(`git commit falló: ${errText(err)}`);
    }
  } finally {
    rmSync(indexFile, { force: true });
  }
  // The worktree's own index still describes the base: bring it to the new commit (files untouched).
  gitIn(cwd, ["reset", "-q"]);
  const commitSha = git(cwd, ["rev-parse", "HEAD"]);
  const left = git(cwd, ["status", "--porcelain"]);
  if (left) throw new Error(`Quedaron cambios fuera del commit: ${left.split("\n").slice(0, 5).join(", ")}`);
  return { commitSha, reused: false };
}

export function remoteBranchSha(cwd, branch) {
  const r = gitTry(cwd, ["ls-remote", "origin", `refs/heads/${branch}`], 30000);
  if (!r.ok) throw new Error(`No se pudo leer origin: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout.split(/\s+/)[0] || null;
}

// Push without force. A rejected push is fine only when the remote already points at our commit.
export function pushBranch({ cwd, branch, commitSha }) {
  try {
    gitIn(cwd, ["push", "--no-verify", "origin", `${commitSha}:refs/heads/${branch}`], { timeout: 120000 });
    return { pushed: true };
  } catch (err) {
    const remote = remoteBranchSha(cwd, branch);
    if (remote === commitSha) return { pushed: false };
    // Read afterwards: it is certain that nothing got there.
    throw Object.assign(new Error(`git push falló (origin/${branch} en ${remote ? remote.slice(0, 12) : "nada"}): ${errText(err)}`), { notPushed: true });
  }
}

export function ghRunner(cwd) {
  return (args, input) =>
    execFileSync("gh", args, {
      cwd,
      input,
      timeout: 60000,
      // Plain, one-JSON-per-line output even if the caller forces a TTY.
      // GH_REPO would win over the folder: the repo is always the one in `cwd`.
      env: { ...process.env, GH_REPO: "", GH_PROMPT_DISABLED: "1", GH_FORCE_TTY: "", NO_COLOR: "1" },
      maxBuffer: 10 * 1024 * 1024,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    }).toString("utf8");
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function prNumberOf(url) {
  const m = /\/pull\/(\d+)/.exec(url || "");
  return m ? Number(m[1]) : null;
}

// The open PR from `branch` into `base`, or a new draft. Never creates a second PR on the branch.
export function ensureDraftPr({ branch, base, commitSha, title, body, gh, remoteSha, wait = sleepMs, mustExist = null }) {
  const findOpen = () => {
    const list = JSON.parse(gh(["pr", "list", "--head", branch, "--base", base, "--state", "open", "--json", "number,url,headRefOid,isDraft"]) || "[]");
    if (!Array.isArray(list)) return null;
    return (mustExist ? list.find((p) => p.number === mustExist) : list[0]) || null;
  };
  const leaks = publishedTextFindings({ title, body, branch });
  if (leaks.length) throw new Error(`No se publica: ${describeFindings(leaks)}.`);
  let pr = findOpen();
  if (pr) {
    // GitHub can take a moment to see a fresh push.
    for (let i = 0; i < 3 && pr.headRefOid !== commitSha; i++) {
      wait(2000);
      pr = findOpen() || pr;
    }
    if (pr.headRefOid !== commitSha && remoteSha() !== commitSha) {
      throw new Error(`El PR #${pr.number} apunta a otro commit (${String(pr.headRefOid).slice(0, 12)}): alguien empujó a ${branch}.`);
    }
    return { number: pr.number, url: pr.url, draft: Boolean(pr.isDraft), reused: true };
  }
  if (mustExist) throw new Error(`El PR #${mustExist} dejó de estar abierto: no se abre otro.`);
  const url = gh(["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", "-"], body).trim().split("\n").pop();
  const number = prNumberOf(url);
  if (!number) throw new Error(`gh pr create no devolvió la URL del PR: ${url.slice(0, 200)}`);
  return { number, url, draft: true, reused: false };
}

// What the PR says. The repo may be public: no task text, tracker ids, decisions or notes, only the
// Tech Lead's public summary, the files and what was checked.
export function buildPrBody({ summary, changedPaths, checks, negativeTestStatus, riskLevel, rootRunId, iteration, secciones = null, seccionChecks = null, ampliaciones = [], entrega = null }) {
  const files = changedPaths.slice(0, 60).map((p) => `- \`${p}\``);
  if (changedPaths.length > 60) files.push(`- … ${changedPaths.length - 60} more`);
  const checkLines = (checks?.results || []).map(
    (r) => `- ${r.ok ? "✅" : "❌"} \`${String(r.command).slice(0, 120)}\` (${Math.round((r.durationMs || 0) / 1000)} s)`,
  );
  const negative = negativeTestStatus === "present" ? "\n\nIncludes a negative test." : "";
  const footer = `---\nOpened as a draft by the factory · risk ${riskLevel} · run \`${rootRunId}\`${iteration > 1 ? ` · iteration ${iteration}` : ""}`;
  // Files the plan did not have. The worker's reason goes only where the body may carry decisions (template).
  const by = { juez: "automatic rule", asesor: "advisor", humano: "a person" };
  const conMotivo = Array.isArray(secciones) && secciones.length > 0;
  const widened = (ampliaciones || []).map((e) => {
    const entero = String(e.motivo || "").replace(/\s+/g, " ").trim();
    const motivo = entero.slice(0, 300);
    // A reason with a local path or a secret is left out: it must not stop the whole PR (final.json has it).
    const publicable = conMotivo && motivo && !entero.includes(HIDDEN) && textFindings(entero, "", { prose: true }).length === 0;
    return `- \`${e.path}\` (approved by ${by[e.por]})${publicable ? `: ${motivo}` : ""}`;
  });
  const widenedBlock = widened.length ? `**Added to the plan during the work**\n\n${widened.join("\n")}` : "";
  // The repo's own template (policy `prTemplate: true`): its sections as the Tech Lead filled them.
  if (Array.isArray(secciones) && secciones.length > 0) {
    const { desvios, pruebas } = deliveryBlocks(entrega || {});
    return buildTemplateBody({ secciones, seccionChecks, checkLines, negative, tests: pruebas, footer: [desvios, widenedBlock, footer].filter(Boolean).join("\n\n") });
  }
  return [
    String(summary || "").trim(),
    `## Files (${changedPaths.length})\n\n${files.join("\n")}`,
    widenedBlock,
    `## Checked locally\n\n${checkLines.join("\n") || "- (no checks)"}${negative}`,
    footer,
  ]
    .filter(Boolean)
    .join("\n\n");
}
