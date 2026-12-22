// 3a'. Limpieza: one agent trims the change before the checks (policy `cleanup`, off without it). It may
// only make the change smaller, in the code files the change already touches, and never decides anything:
// what it leaves is measured, and the worktree goes back to its photo when it oversteps or a check fails.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { dropGitOperation, git, gitBuf, gitTry, splitNullPaths } from "../../shared/git.ts";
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

// The files as they are, as a git tree. The worktree and its index are not touched. `indice` (a photo's):
// start from what was tracked then, so that a later `git add -f` does not bring ignored files in.
export function treeOf(cwd, indice = null) {
  return withIndex(cwd, (run, file) => {
    // From a copy of the real index: git already knows which files did not change.
    const index = resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]));
    if (existsSync(index)) {
      copyFileSync(index, file);
      // Git looks again at files as new as the index. A copy dated now would hide a same-size edit made in
      // the same second, so it keeps the original's date, a little earlier.
      const date = Math.floor(statSync(index).mtimeMs / 1000) - 1;
      utimesSync(file, date, date);
    }
    if (indice) run(["read-tree", "--reset", indice]);
    run(["add", "-A"]);
    return run(["write-tree"]).toString("utf8").trim();
  });
}

const branchOf = (cwd) => git(cwd, ["branch", "--show-current"]);

// Ignored files (`.env`, `node_modules/`) are in no tree: nothing could bring them back, so the photo lists
// them and undoing never deletes them. A folder a rule ignores is one entry, ending in "/". Git also names
// the folders that only happen to hold ignored files, next to those files: a new file there is not ignored.
// Asked without the "/", or `tmp/*` would take `tmp/` itself for ignored.
function ignoredIn(cwd) {
  const listed = splitNullPaths(gitBuf(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], 60000));
  if (!listed.length) return [];
  const bare = (p) => p.replace(/\/$/, "");
  const byRule = matchedByRule(cwd, listed.map(bare));
  return listed.filter((p) => byRule.has(bare(p)));
}
function matchedByRule(cwd, paths) {
  try {
    return new Set(splitNullPaths(execFileSync("git", ["check-ignore", "-z", "--stdin"], { cwd, input: `${paths.join("\0")}\0`, timeout: 60000, maxBuffer: 50 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] })));
  } catch (err) {
    if (err?.status === 1) return new Set(); // none
    throw err;
  }
}
const wasIgnored = (photo) => {
  const all = new Set(photo.ignorados);
  return (p) => all.has(p) || p.split("/").some((_, i, parts) => i > 0 && all.has(`${parts.slice(0, i).join("/")}/`));
};

// Every `.git` below the root (a repo, a submodule, a linked worktree), wherever it is: git does not list
// one inside a folder it already tracks. What hangs from one is that repo's.
function gitEntries(cwd, ignorados) {
  const skip = new Set(ignorados);
  const found = [];
  const walk = (rel) => {
    const entries = readdirSync(join(cwd, rel), { withFileTypes: true });
    if (rel && entries.some((e) => e.name === ".git")) return void found.push(`${rel}.git`);
    for (const e of entries) if (e.isDirectory() && e.name !== ".git" && !skip.has(`${rel}${e.name}/`)) walk(`${rel}${e.name}/`);
  };
  walk("");
  return found;
}
const newRepos = (cwd, photo) => gitEntries(cwd, photo.ignorados).filter((p) => !photo.repos.includes(p));

export function photoOf(cwd) {
  const ignorados = ignoredIn(cwd);
  return { arbol: treeOf(cwd), indice: git(cwd, ["write-tree"]), head: git(cwd, ["rev-parse", "HEAD"]), rama: branchOf(cwd), ignorados, repos: gitEntries(cwd, ignorados) };
}

const restoreIndex = (cwd, photo) => void git(cwd, ["read-tree", "--reset", photo.indice]);

// The index of a cleanup that stays: as the Taller left it, except for the files it changed. Those go in as
// they are now, or one the Taller had staged and the cleanup removed would still count as part of the change.
export function settleIndex(cwd, photo, files) {
  dropGitOperation(cwd);
  restoreIndex(cwd, photo);
  if (files.length) execFileSync("git", ["update-index", "--add", "--remove", "-z", "--stdin"], { cwd, input: `${files.join("\0")}\0`, timeout: 60000, stdio: ["pipe", "pipe", "pipe"] });
}

const changedBetween = (cwd, a, b) => splitNullPaths(gitBuf(cwd, ["diff-tree", "-r", "--name-only", "-z", "--no-renames", a, b], 30000));

function changedSince(cwd, photo, now = treeOf(cwd, photo.indice)) {
  const ignored = wasIgnored(photo);
  return changedBetween(cwd, photo.arbol, now).filter((p) => !ignored(p));
}

// Files, index, branch and HEAD back to the photo: also what an agent created, deleted, staged, committed,
// checked out or left half merged. It deletes single files that were not there, never a folder. A branch it
// created is left alone: nothing uses it.
export function restorePhoto(cwd, photo) {
  dropGitOperation(cwd);
  // Only what makes it a repo: its files are then like any other.
  for (const p of newRepos(cwd, photo)) rmSync(join(cwd, p), { recursive: true, force: true });
  const changed = changedSince(cwd, photo);
  const branch = `refs/heads/${photo.rama}`;
  if (gitTry(cwd, ["rev-parse", branch]).stdout !== photo.head) git(cwd, ["update-ref", branch, photo.head]);
  if (branchOf(cwd) !== photo.rama) git(cwd, ["symbolic-ref", "HEAD", branch]);
  restoreIndex(cwd, photo);
  if (changed.length) {
    withIndex(cwd, (run) => {
      run(["read-tree", photo.arbol]);
      const there = new Set(splitNullPaths(run(["ls-files", "-z"])));
      for (const p of changed) if (!there.has(p)) rmSync(join(cwd, p), { force: true });
      const back = changed.filter((p) => there.has(p));
      if (back.length) run(["checkout-index", "-f", "-z", "--stdin"], `${back.join("\0")}\0`);
    });
  }
  const now = treeOf(cwd, photo.indice);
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
const TEST_RE = /(?:^|\/)(?:__tests__|tests?|specs?|testing|__mocks__|fixtures)\/|(?:_test|_spec|\.test|\.spec)\.\w+$|(?:^|\/)(?:test_[^/]+|conftest\.py)$/i;
// Their capital letter is what tells `AuthTest.kt` from `Latest.kt`.
const TEST_CLASS_RE = /(?:Tests?|Spec)\.(?:java|kt|cs|swift|php)$/;
const isTest = (p) => TEST_FILE_RE.test(p) || TEST_RE.test(p) || TEST_CLASS_RE.test(p);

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
  if (gitTry(cwd, ["rev-parse", "HEAD"]).stdout.trim() !== foto.head) return "movió la rama (un commit o un reset)";
  if (newRepos(cwd, foto).length) return "creó un repositorio dentro del worktree";
  const now = treeOf(cwd, foto.indice);
  const own = new Set(archivos);
  const outside = changedSince(cwd, foto, now).filter((p) => !own.has(p));
  // Git does not see an empty folder where a file was.
  const folder = archivos.find((p) => statSync(join(cwd, p), { throwIfNoEntry: false })?.isDirectory());
  if (folder) return `cambió un archivo por una carpeta: ${folder}`;
  if (outside.length) return `tocó archivos que no le tocaban: ${outside.slice(0, 5).join(", ")}`;
  const before = churn(cwd, diffBase, foto.arbol).total;
  const after = churn(cwd, diffBase, now).total;
  return after > before ? `hizo crecer el cambio (de ${before} a ${after} líneas)` : null;
}

// What it touched, for the record. A tree cannot tell a new repo's files: only the repo.
export const cleanedFiles = (cwd, foto) => {
  const repos = newRepos(cwd, foto);
  return repos.length ? repos : changedSince(cwd, foto);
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
