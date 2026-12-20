// Deterministic git diff & scope verifier (0 tokens).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { matchGlob, normalizeRelPath } from "../../shared/glob.ts";

const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|\/test_[^/]+\.py$|^test_[^/]+\.py$)/i;
const CODE_FILE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const EXPORT_DECL_RE = /^[+-]\s*export\s+(?:default\s+)?(?:async\s+)?(?:const|let|function|class|type|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]{2,})/;
const ASSERTION_RE = /\b(?:expect\s*\(|assert(?:\.|_|\s|\()|assertEquals|pytest\.raises|toThrow|rejects\.)/;
const MD_LINK_RE = /\]\(([^)\s]+)\)/g;
const BACKTICK_PATH_RE = /`([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.(?:md|ts|tsx|js|jsx|mjs|cjs|py|sql|json|ya?ml|sh|toml|astro|html))`/gi;

function slugifyHeading(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function getFileDiffLines(worktreePath, baseSha, relPath) {
  try {
    return gitBuf(worktreePath, ["diff", "-U0", "--no-renames", baseSha, "--", relPath])
      .toString("utf8")
      .split(/\r?\n/);
  } catch {
    return [];
  }
}

function collectDeletedExports(worktreePath, baseSha, diffPaths) {
  const deleted = [];
  for (const rel of diffPaths) {
    if (!CODE_FILE_RE.test(rel) || TEST_FILE_RE.test(rel)) continue;
    const lines = getFileDiffLines(worktreePath, baseSha, rel);
    const removed = new Set();
    const added = new Set();
    for (const line of lines) {
      if (line.startsWith("---") || line.startsWith("+++")) continue;
      const m = line.match(EXPORT_DECL_RE);
      if (!m) continue;
      if (line.startsWith("-")) removed.add(m[1]);
      else if (line.startsWith("+")) added.add(m[1]);
    }
    for (const name of removed) {
      if (!added.has(name)) deleted.push({ file: rel, symbol: name });
    }
  }
  return deleted;
}

function checkDeletedExportRefs(worktreePath, deletedExports, warnings) {
  const seen = new Set();
  for (const { file, symbol } of deletedExports) {
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    let out = "";
    try {
      out = gitBuf(worktreePath, ["grep", "-n", "-w", "-F", "--", symbol], 10000).toString("utf8").trim();
    } catch {
      // exit code 1 = no matches
      continue;
    }
    if (!out) continue;
    const hits = out.split(/\r?\n/).slice(0, 5);
    const more = out.split(/\r?\n/).length > 5 ? "…" : "";
    warnings.push(
      `Símbolo exportado eliminado \`${symbol}\` (desde ${file}) aún aparece referenciado: ${hits.join(" ; ")}${more}`,
    );
  }
}

function checkMarkdownAdditions(worktreePath, rootReal, baseSha, changedPaths, untrackedSet, warnings) {
  for (const rel of changedPaths) {
    if (!/\.md$/i.test(rel)) continue;
    const abs = join(rootReal, rel);
    if (!existsSync(abs)) continue;
    const mdDir = dirname(abs);
    const isNew = untrackedSet.has(rel);
    const addedLines = isNew
      ? readFileSync(abs, "utf8").split(/\r?\n/)
      : getFileDiffLines(worktreePath, baseSha, rel)
          .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
          .map((l) => l.slice(1));

    const reported = new Set();
    let inFence = false;
    for (const line of addedLines) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      // Markdown links [text](target)
      MD_LINK_RE.lastIndex = 0;
      let lm;
      while ((lm = MD_LINK_RE.exec(line)) !== null) {
        const rawTarget = lm[1].trim();
        if (!rawTarget || /^(?:https?:|mailto:|tel:|data:)/i.test(rawTarget)) continue;
        if (/[*<>{}$]/.test(rawTarget)) continue;
        const hashIdx = rawTarget.indexOf("#");
        const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
        const anchor = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).toLowerCase() : "";
        const targetAbs = pathPart ? resolve(mdDir, pathPart) : abs;
        if (targetAbs !== rootReal && !targetAbs.startsWith(`${rootReal}/`)) continue;
        if (!existsSync(targetAbs)) {
          const key = `link:${rel}:${rawTarget}`;
          if (!reported.has(key)) {
            reported.add(key);
            warnings.push(`Enlace markdown roto en ${rel}: \`${rawTarget}\` no existe.`);
          }
          continue;
        }
        if (anchor && /\.md$/i.test(targetAbs)) {
          try {
            const targetText = readFileSync(targetAbs, "utf8");
            const headings = new Set(
              targetText
                .split(/\r?\n/)
                .map((h) => h.match(/^#{1,6}\s+(.+)$/))
                .filter(Boolean)
                .map((h) => slugifyHeading(h[1])),
            );
            if (!headings.has(anchor)) {
              const key = `anchor:${rel}:${rawTarget}`;
              if (!reported.has(key)) {
                reported.add(key);
                warnings.push(`Ancla markdown no encontrada en ${rel}: \`${rawTarget}\`.`);
              }
            }
          } catch {
            // ignore unreadable file
          }
        }
      }

      // Backticked repo-relative paths
      BACKTICK_PATH_RE.lastIndex = 0;
      let pm;
      while ((pm = BACKTICK_PATH_RE.exec(line)) !== null) {
        const cand = pm[1];
        if (cand.startsWith("/") || cand.includes("..") || /[*<>{}$]/.test(cand)) continue;
        const fromRoot = join(worktreePath, cand);
        const fromDir = resolve(mdDir, cand);
        if (!existsSync(fromRoot) && !existsSync(fromDir)) {
          const key = `path:${rel}:${cand}`;
          if (!reported.has(key)) {
            reported.add(key);
            warnings.push(`Ruta citada en ${rel} no existe en el repo: \`${cand}\`.`);
          }
        }
      }
    }
  }
}

function gitBuf(cwd, args, timeout = 15000) {
  return execFileSync("git", args, {
    cwd,
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function splitNullPaths(buf) {
  if (!buf || buf.length === 0) return [];
  return buf
    .toString("utf8")
    .split("\0")
    .filter((s) => s.length > 0);
}

export function computeWorkspaceFingerprint(worktreePath, baseSha, untrackedPaths) {
  const hash = createHash("sha256");
  hash.update("BASE:");
  hash.update(String(baseSha || ""));
  hash.update("\nDIFF:");
  hash.update(gitBuf(worktreePath, ["diff", "--binary", baseSha, "--"]));
  hash.update("\nCACHED:");
  hash.update(gitBuf(worktreePath, ["diff", "--cached", "--binary", baseSha, "--"]));
  const sortedUntracked = [...new Set(untrackedPaths || [])].sort();
  for (const rel of sortedUntracked) {
    hash.update("\nUNTRACKED:");
    hash.update(rel);
    hash.update(":");
    const abs = join(worktreePath, rel);
    if (!existsSync(abs)) {
      hash.update("MISSING");
      continue;
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      hash.update("SYMLINK");
    } else if (st.isFile()) {
      hash.update(readFileSync(abs));
    } else {
      hash.update(`OTHER:${st.size}`);
    }
  }
  return hash.digest("hex");
}

export function verifyDiff(checkout, politica, worker = null) {
  const worktreePath = checkout.path;
  const baseSha = checkout.baseSha;
  const violations = [];
  const warnings = [];

  // 1) Verify worktree identity (root, branch, HEAD)
  let topLevel = "";
  let currentBranch = "";
  try {
    topLevel = realpathSync(gitBuf(worktreePath, ["rev-parse", "--show-toplevel"]).toString("utf8").trim());
    const expectedRoot = realpathSync(worktreePath);
    if (topLevel !== expectedRoot) {
      violations.push(`Raíz git inesperada: ${topLevel} != ${expectedRoot}.`);
    }
    currentBranch = gitBuf(worktreePath, ["branch", "--show-current"]).toString("utf8").trim();
    if (currentBranch !== checkout.branch) {
      violations.push(`Rama inesperada: "${currentBranch}" != "${checkout.branch}".`);
    }
    const headSha = gitBuf(worktreePath, ["rev-parse", "HEAD"]).toString("utf8").trim();
    const expectedBase = String(baseSha || "").trim().toLowerCase();
    const headLow = headSha.toLowerCase();
    if (expectedBase && headLow !== expectedBase && !headLow.startsWith(expectedBase)) {
      violations.push(
        `HEAD se movió (${headSha.slice(0, 12)} != ${expectedBase.slice(0, 12)}); los commits locales están prohibidos.`,
      );
    }
  } catch (err) {
    return {
      ok: false,
      changedPaths: [],
      untrackedPaths: [],
      violations: [`Error inspeccionando worktree git: ${err?.message || err}`],
      warnings,
      negativeTestStatus: politica.requiresNegativeTest ? "missing" : "not-required",
      fingerprint: "",
    };
  }

  // 2) Collect all changed, staged, and untracked paths (renames expanded via --no-renames)
  const diffPaths = splitNullPaths(gitBuf(worktreePath, ["diff", "--name-only", "-z", "--no-renames", baseSha, "--"]));
  const stagedPaths = splitNullPaths(
    gitBuf(worktreePath, ["diff", "--cached", "--name-only", "-z", "--no-renames", baseSha, "--"]),
  );
  const untrackedPaths = splitNullPaths(
    gitBuf(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]),
  );

  const allSet = new Set([...diffPaths, ...stagedPaths, ...untrackedPaths]);
  const changedPaths = [...allSet].sort();

  if (changedPaths.length === 0) {
    violations.push("El diff está vacío (no hay archivos modificados ni nuevos).");
  }

  // 3) Validate every path against allowedPaths (exact) and stayClearPaths (glob/prefix/exact)
  const allowedNorm = new Set(
    (Array.isArray(politica.allowedPaths) ? politica.allowedPaths : [])
      .map((p) => normalizeRelPath(p))
      .filter((n) => n.ok)
      .map((n) => n.path),
  );
  const stayClear = (Array.isArray(politica.stayClearPaths) ? politica.stayClearPaths : [])
    .map((p) => normalizeRelPath(p))
    .filter((n) => n.ok)
    .map((n) => n.path);

  const rootReal = topLevel;
  for (const raw of changedPaths) {
    const n = normalizeRelPath(raw);
    if (!n.ok || n.path !== raw) {
      violations.push(`Ruta anormal en git diff: "${raw}".`);
      continue;
    }
    if (!allowedNorm.has(n.path)) {
      violations.push(`Archivo fuera de allowedPaths: "${n.path}".`);
    }
    for (const sc of stayClear) {
      if (matchGlob(sc, n.path) || sc === n.path) {
        violations.push(`Archivo prohibido por stayClearPaths ("${sc}"): "${n.path}".`);
      }
    }
    const abs = join(worktreePath, n.path);
    if (existsSync(abs)) {
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          const targetReal = realpathSync(abs);
          if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}/`)) {
            violations.push(`Symlink escapa del worktree: "${n.path}" -> "${targetReal}".`);
          }
        }
      } catch {
        violations.push(`Symlink roto o ilegible: "${n.path}".`);
      }
    }
  }

  // 4) Non-fatal whitespace / conflict marker warning via `git diff --check`
  try {
    gitBuf(worktreePath, ["diff", "--check", baseSha, "--"]);
  } catch (err) {
    const detail = String(err?.stdout || err?.message || "").trim().slice(0, 300);
    if (detail) warnings.push(`git diff --check: ${detail}`);
  }

  // 4b) Worker status <-> bloqueos contract (no spurious blockers when implemented)
  if (worker) {
    const bloqueos = Array.isArray(worker.bloqueos) ? worker.bloqueos : [];
    if (worker.estado === "implementado" && bloqueos.length > 0) {
      warnings.push(
        `worker.estado="implementado" pero worker.bloqueos no está vacío (${bloqueos.length}): ${bloqueos.join(" | ").slice(0, 200)}`,
      );
    } else if (worker.estado === "bloqueado" && bloqueos.length === 0) {
      violations.push('worker.estado="bloqueado" sin detallar motivos en worker.bloqueos.');
    }
  }

  // 5) Real negative test verification (when required by policy)
  const untrackedSet = new Set(untrackedPaths);
  let negativeTestStatus = "not-required";
  if (politica.requiresNegativeTest) {
    const negPath = worker?.pruebaNegativa?.path;
    const negName = String(worker?.pruebaNegativa?.nombre || "").trim();
    const negNorm = negPath ? normalizeRelPath(negPath) : { ok: false };
    const negAbs = negNorm.ok ? join(worktreePath, negNorm.path) : "";
    if (negNorm.ok && allSet.has(negNorm.path) && existsSync(negAbs)) {
      if (!TEST_FILE_RE.test(negNorm.path)) {
        negativeTestStatus = "missing";
        violations.push(
          `requiresNegativeTest es true, pero "${negNorm.path}" no parece un archivo de test (*.test.* / *.spec.* / test_*.py).`,
        );
      } else {
        const addedLines = untrackedSet.has(negNorm.path)
          ? readFileSync(negAbs, "utf8").split(/\r?\n/)
          : getFileDiffLines(worktreePath, baseSha, negNorm.path)
              .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
              .map((l) => l.slice(1));
        const hasAssertion = addedLines.some((l) => !/^\s*(?:\/\/|#)/.test(l) && ASSERTION_RE.test(l));
        if (!hasAssertion) {
          negativeTestStatus = "missing";
          violations.push(
            `requiresNegativeTest es true, pero no se añadió ninguna aserción (expect/assert) en "${negNorm.path}".`,
          );
        } else {
          negativeTestStatus = "present";
          if (negName.length >= 6) {
            const fullText = readFileSync(negAbs, "utf8");
            if (!fullText.includes(negName)) {
              warnings.push(
                `El nombre literal de pruebaNegativa ("${negName.slice(0, 80)}") no aparece textual en "${negNorm.path}".`,
              );
            }
          }
        }
      }
    } else {
      negativeTestStatus = "missing";
      violations.push(
        "requiresNegativeTest es true, pero falta un archivo de prueba negativa válido dentro del diff.",
      );
    }
  }

  // 6) Deleted exported symbols still referenced anywhere in the worktree (warning)
  const deletedExports = collectDeletedExports(worktreePath, baseSha, diffPaths);
  if (deletedExports.length > 0) {
    checkDeletedExportRefs(worktreePath, deletedExports, warnings);
  }

  // 7) Broken markdown links & cited repo paths (warnings)
  checkMarkdownAdditions(worktreePath, rootReal, baseSha, changedPaths, untrackedSet, warnings);

  let fingerprint = "";
  try {
    fingerprint = computeWorkspaceFingerprint(worktreePath, baseSha, untrackedPaths);
  } catch (err) {
    violations.push(`No se pudo calcular fingerprint: ${err?.message || err}`);
  }

  return {
    ok: violations.length === 0,
    changedPaths,
    untrackedPaths: [...new Set(untrackedPaths)].sort(),
    violations,
    warnings,
    negativeTestStatus,
    fingerprint,
  };
}
