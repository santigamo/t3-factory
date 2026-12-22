// 3a'. Limpieza: one agent trims the change before the checks (policy `cleanup`, off without it). It may
// only make the change smaller, in the code files the change already touches, and never decides anything:
// what it leaves is measured, and the worktree goes back to its photo when it oversteps or a check fails.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, rmSync, statSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitBuf, gitTry, listUntrackedPaths, splitNullPaths } from "../../shared/git.ts";
import { TEST_FILE_RE } from "./verify-diff.ts";

export const CLEANUP_DEFAULTS = { minLines: 30, timeout: "10 minutes" };
const CLEANUP_KEYS = new Set(["model", "minLines", "timeout"]);
const CODE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|php|c|h|cc|cpp|hpp|css|scss|vue|svelte|astro)$/i;

export function validateCleanup(c, source, isValidModelChoice) {
  const bad = (why) => new Error(`Política inválida en ${source}: cleanup ${why}.`);
  if (!c || typeof c !== "object" || Array.isArray(c)) throw bad("debe ser un objeto");
  for (const k of Object.keys(c)) if (!CLEANUP_KEYS.has(k)) throw bad(`no admite la clave "${k}"`);
  if (!isValidModelChoice(c.model)) throw bad("necesita model (instanceId y model)");
  if (c.minLines !== undefined && (!Number.isInteger(c.minLines) || c.minLines < 1 || c.minLines > 5000)) throw bad("minLines debe ser un entero entre 1 y 5000");
  if (c.timeout !== undefined && !/^[1-9]\d? minutes$/.test(c.timeout)) throw bad('timeout debe ser como "10 minutes" (máximo 99)');
}

// --- a photo of the worktree, untracked files included -------------------------------------------------

function withIndex(cwd, fn) {
  const file = resolve(cwd, git(cwd, ["rev-parse", "--git-path", `factory-photo-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]));
  const run = (args, input) =>
    execFileSync("git", args, { cwd, input, timeout: 60000, maxBuffer: 50 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: file }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  try {
    return fn(run, file);
  } finally {
    rmSync(file, { force: true });
  }
}

// The files as they are, as a git tree. The worktree and its index are not touched.
export function treeOf(cwd) {
  return withIndex(cwd, (run, file) => {
    // From a copy of the real index: git already knows which files did not change.
    const index = resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]));
    copyFileSync(index, file);
    // Git looks again at files as new as the index. A copy dated now would hide a same-size edit made in
    // the same second, so it keeps the original's date, a little earlier.
    const date = Math.floor(statSync(index).mtimeMs / 1000) - 1;
    utimesSync(file, date, date);
    run(["add", "-A"]);
    return run(["write-tree"]).toString("utf8").trim();
  });
}

const branchOf = (cwd) => git(cwd, ["branch", "--show-current"]);
export const photoOf = (cwd) => ({ arbol: treeOf(cwd), indice: git(cwd, ["write-tree"]), head: git(cwd, ["rev-parse", "HEAD"]), rama: branchOf(cwd) });

// A repo created inside the worktree: git lists it as a folder, and cannot take a photo of it.
const nestedRepos = (cwd) => listUntrackedPaths(cwd).filter((p) => p.endsWith("/"));

// Only the index: an agent that ran `git add` leaves it as it was.
export const restoreIndex = (cwd, photo) => void git(cwd, ["read-tree", photo.indice]);

const changedBetween = (cwd, a, b) => splitNullPaths(gitBuf(cwd, ["diff-tree", "-r", "--name-only", "-z", "--no-renames", a, b], 30000));

// Files, index, branch and HEAD back to the photo: also what an agent created, deleted, staged, committed
// or checked out. A branch it created is left alone: nothing uses it.
export function restorePhoto(cwd, photo) {
  for (const p of nestedRepos(cwd)) rmSync(join(cwd, p), { recursive: true, force: true });
  const changed = changedBetween(cwd, photo.arbol, treeOf(cwd));
  const branch = `refs/heads/${photo.rama}`;
  if (gitTry(cwd, ["rev-parse", branch]).stdout !== photo.head) git(cwd, ["update-ref", branch, photo.head]);
  if (branchOf(cwd) !== photo.rama) git(cwd, ["symbolic-ref", "HEAD", branch]);
  restoreIndex(cwd, photo);
  if (changed.length) {
    withIndex(cwd, (run) => {
      run(["read-tree", photo.arbol]);
      const there = new Set(splitNullPaths(run(["ls-files", "-z"])));
      for (const p of changed) if (!there.has(p)) rmSync(join(cwd, p), { recursive: true, force: true });
      const back = changed.filter((p) => there.has(p));
      if (back.length) run(["checkout-index", "-f", "-z", "--stdin"], `${back.join("\0")}\0`);
    });
  }
  const now = treeOf(cwd);
  if (now !== photo.arbol) throw new Error(`No se pudo deshacer la limpieza (${changedBetween(cwd, photo.arbol, now).slice(0, 5).join(", ")}).`);
}

// Lines the change adds and removes against its base.
export function churn(cwd, base, tree, only = null) {
  let added = 0;
  let removed = 0;
  for (const l of gitBuf(cwd, ["diff-tree", "-r", "--numstat", "-z", "--no-renames", base, tree], 30000).toString("utf8").split("\0")) {
    const [a, r, ...p] = l.split("\t");
    if (!p.length || (only && !only.has(p.join("\t")))) continue;
    added += a === "-" ? 1 : Number(a);
    removed += r === "-" ? 1 : Number(r);
  }
  return { added, removed, total: added + removed };
}

// --- what it may touch, and what it may leave ----------------------------------------------------------

// Tests and their helpers, in any language, by name or by folder.
const TEST_RE = /(?:^|\/)(?:__tests__|tests?|specs?|testing|__mocks__|fixtures)\/|(?:_test|_spec|\.test|\.spec)\.\w+$|(?:^|\/)test_[^/]+$|(?:Tests?|Spec)\.(?:java|kt|cs|swift|php)$/;
const isTest = (p) => TEST_FILE_RE.test(p) || TEST_RE.test(p);

// Code the change touches. Not its tests (a "simpler" test can stop testing), nor files a judge approved
// during the run for an exact edit.
export function cleanableFiles(cwd, changedPaths, politica) {
  const widened = new Set((politica.scopeExpansions || []).map((e) => e.path));
  return changedPaths.filter((p) => CODE_RE.test(p) && !isTest(p) && !widened.has(p) && existsSync(join(cwd, p)));
}

export function planCleanup(cwd, { diffBase, changedPaths, politica }) {
  const foto = photoOf(cwd);
  const archivos = cleanableFiles(cwd, changedPaths, politica);
  const lineas = archivos.length ? churn(cwd, diffBase, foto.arbol, new Set(archivos)).added : 0;
  const { minLines } = politica.cleanup;
  const motivo = !archivos.length ? "no hay código propio que limpiar" : lineas < minLines ? `solo ${lineas} líneas de código nuevas (mínimo ${minLines})` : null;
  return { hacer: motivo === null, motivo, archivos, lineas, foto };
}

// Why what the agent left cannot stay. null: it can.
export function cleanupProblem(cwd, { diffBase, foto, archivos, answered }) {
  if (!answered) return "el agente no terminó";
  if (branchOf(cwd) !== foto.rama) return "cambió de rama";
  if (git(cwd, ["rev-parse", "HEAD"]) !== foto.head) return "hizo un commit";
  if (nestedRepos(cwd).length) return "creó un repositorio dentro del worktree";
  const now = treeOf(cwd);
  const own = new Set(archivos);
  const outside = changedBetween(cwd, foto.arbol, now).filter((p) => !own.has(p));
  if (outside.length) return `tocó archivos que no le tocaban: ${outside.slice(0, 5).join(", ")}`;
  const before = churn(cwd, diffBase, foto.arbol).total;
  const after = churn(cwd, diffBase, now).total;
  return after > before ? `hizo crecer el cambio (de ${before} a ${after} líneas)` : null;
}

// What it touched, for the record. A nested repo has no photo: only its folder.
export const cleanedFiles = (cwd, foto) => {
  const nested = nestedRepos(cwd);
  return nested.length ? nested : changedBetween(cwd, foto.arbol, treeOf(cwd));
};

export function buildCleanupPrompt({ task, checkout, diffBase, archivos }) {
  return (
    "Un cambio ya está implementado en este worktree. Quita lo que le sobra, sin cambiar lo que hace.\n\n" +
    `Worktree: \`${checkout.path}\`. El cambio es \`git diff ${diffBase}\` (los archivos nuevos salen en \`git status\`). Lee \`AGENTS.md\` y el código de alrededor antes de tocar.\n\n` +
    `Solo puedes editar estos archivos, y dentro de ellos solo líneas que el cambio añadió o modificó:\n${archivos.map((p) => `- ${p}`).join("\n")}\n\n` +
    "QUITA, si lo hay:\n" +
    "- comentarios que repiten lo que dice el código o cuentan el cambio («ahora se hace X», «añadido para Y»);\n" +
    "- comprobaciones, `try/catch` y valores por defecto para casos que no pueden darse ahí, según quien llama;\n" +
    "- código muerto, imports, variables y parámetros sin uso que trajo el cambio, trazas de depuración;\n" +
    "- conversiones de tipo (`any`, `as`) puestas para callar al compilador, cuando el tipo bueno existe;\n" +
    "- funciones y capas de un solo uso que no aclaran nada, y copias de algo que el repo ya tiene;\n" +
    "- lo que no sigue el estilo del propio archivo.\n\n" +
    "NO TOQUES: el comportamiento, los mensajes que ve el usuario, los nombres y tipos exportados, los comentarios que explican un porqué, las validaciones de entradas externas, los permisos, el manejo de errores que sí puede ocurrir, ni los tests.\n" +
    "Ante la duda, déjalo. No añadas nada: el cambio tiene que acabar igual o más corto, o se descarta entero. Que no haya nada que quitar es una respuesta válida.\n" +
    "Sin commits, sin cambiar de rama, sin formatear archivos enteros y sin instalar nada. Los checks corren después: si uno falla, tu limpieza se deshace.\n\n" +
    `TAREA QUE SE IMPLEMENTÓ (contexto, ya está hecha):\n${task}\n\n` +
    "Devuelve únicamente el objeto JSON estructurado solicitado: `resumen` (1-2 frases en español) y `cambios`, uno por archivo tocado (`path`, `que`)."
  );
}
