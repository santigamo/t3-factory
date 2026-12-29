// What do the tests of a change really protect? Every part of it is undone, one at a time and in copies of the
// worktree, and the tests of the change run each time (0 tokens). A part nobody misses goes to the reviewers: it is
// normal in a refactor, and a finding when it guards something. It never stops a run: what cannot be looked at is said.
import { randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDependencyFile } from "../../shared/dependencies.ts";
import { gitBuf, splitNullPaths } from "../../shared/git.ts";
import { matchGuard, normalizeRelPath } from "../../shared/glob.ts";
import { runSingleCommand } from "./checks.ts";
import { TEST_FILE_RE } from "./verify-diff.ts";

export const PROTECTION_DEFAULTS = { minutes: 3, parallel: 2 };
const KEYS = new Set(["runners", "minutes", "parallel"]);
const RUNNER_KEYS = new Set(["match", "cwd", "argv"]);
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "cmd", "cmd.exe", "powershell", "pwsh"]);

export function validateProtection(p, source) {
  const bad = (why) => new Error(`Política inválida en ${source}: protection ${why}.`);
  if (!p || typeof p !== "object" || Array.isArray(p)) throw bad("debe ser un objeto");
  for (const k of Object.keys(p)) if (!KEYS.has(k)) throw bad(`no admite la clave "${k}"`);
  if (!Array.isArray(p.runners) || p.runners.length === 0) throw bad("necesita runners: cómo se pasan unos archivos de test concretos");
  for (const r of p.runners) {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw bad("runners: cada uno es { match, cwd?, argv }");
    for (const k of Object.keys(r)) if (!RUNNER_KEYS.has(k)) throw bad(`runners no admite la clave "${k}"`);
    if (!Array.isArray(r.match) || r.match.length === 0 || r.match.some((g) => typeof g !== "string" || !normalizeRelPath(g).ok)) throw bad("runners.match debe ser una lista de patrones relativos");
    if (r.cwd !== undefined && (typeof r.cwd !== "string" || !normalizeRelPath(r.cwd).ok)) throw bad("runners.cwd debe ser una carpeta relativa del repo");
    if (!Array.isArray(r.argv) || r.argv.length === 0 || r.argv.some((a) => typeof a !== "string" || !a || a.includes("\0"))) throw bad("runners.argv debe ser una lista de strings no vacíos; los archivos de test van detrás");
    if (SHELLS.has(basename(r.argv[0]).toLowerCase())) throw bad(`runners.argv[0] no puede ser un shell ("${r.argv[0]}")`);
  }
  if (p.minutes !== undefined && (!Number.isInteger(p.minutes) || p.minutes < 1 || p.minutes > 20)) throw bad("minutes debe ser un entero entre 1 y 20");
  if (p.parallel !== undefined && (!Number.isInteger(p.parallel) || p.parallel < 1 || p.parallel > 8)) throw bad("parallel debe ser un entero entre 1 y 8");
}

// --- the parts ------------------------------------------------------------------------------------

const CODE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|php|cs|c|cc|cpp|h|hpp|vue|svelte|sql)$/i;
const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures|testing)\//i;
export const isProductionCode = (p) => CODE_RE.test(p) && !/\.d\.[cm]?ts$/i.test(p) && !TEST_FILE_RE.test(p) && !TEST_DIR_RE.test(p) && !isDependencyFile(p);

// Lines no test could miss: blanks, comments and imports.
const IDLE_RE = /^(?:$|\/\/|\/\*|\*|#(?!\[)|--|\{\/\*|<!--|import\b|from\s+\S+\s+import\b|use\s+[\w:]+|export\s+(?:type\s+)?(?:\{[^}]*\}|\*)\s+from\b)/;
const idle = (lines) => lines.every((l) => IDLE_RE.test(l.trim()));

const indentOf = (l) => l.length - l.trimStart().length;
const EXIT_RE = /\b(?:return|throw|raise|continue|break|fail|panic)\b/;
const MAX_GUARD = 12;

// An `if` that leaves (return, throw…), whole: `if (x) return;`, a block closed at its own indentation, or Python's.
// `from` is where it starts; answers where it ends (exclusive), or null when it is not one, or has an `else`.
export function guardEnd(lines, from) {
  const first = lines[from];
  if (!/^\s*if\b/.test(first)) return null;
  const ind = indentOf(first);
  const elseAt = (i) => /^\s*(?:\}\s*)?(?:else|elif)\b/.test(lines[i] ?? "");
  if (/^\s*if\b.*\)\s*(?:return|throw|continue|break)\b.*;?\s*$/.test(first) && !/\{\s*$/.test(first)) return elseAt(from + 1) ? null : from + 1;
  if (/^\s*if\b.*:\s*(?:return|raise|continue|break)\b/.test(first) && !first.includes("{")) return elseAt(from + 1) ? null : from + 1;
  const python = /:\s*(?:#.*)?$/.test(first);
  let end = null;
  let last = from;
  let i = from + 1;
  for (; i < lines.length && i <= from + MAX_GUARD; i++) {
    if (!lines[i].trim()) continue;
    if (python ? indentOf(lines[i]) <= ind : indentOf(lines[i]) === ind && /^\s*\}/.test(lines[i])) {
      end = python ? last + 1 : /^\s*\}\s*;?\s*$/.test(lines[i]) ? i + 1 : null;
      break;
    }
    if (!python && indentOf(lines[i]) < ind) return null;
    last = i;
  }
  if (python && end === null && i >= lines.length) end = last + 1;
  const next = python ? i : end;
  if (end === null || elseAt(next) || !lines.slice(from, end).some((l) => EXIT_RE.test(l))) return null;
  return end;
}

// The change of one file as `-U0` hunks: where it is now, and what was there before.
export function parseHunks(patch) {
  const out = [];
  let cur = null;
  for (const l of patch.split("\n")) {
    const m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      const count = m[4] === undefined ? 1 : Number(m[4]);
      // With nothing added git names the line before.
      cur = { from: count === 0 ? Number(m[3]) : Number(m[3]) - 1, count, old: [], added: [] };
      out.push(cur);
    } else if (cur && l.startsWith("-")) cur.old.push(l.slice(1));
    else if (cur && l.startsWith("+")) cur.added.push(l.slice(1));
  }
  return out;
}

// What to undo, one at a time. `kind`: "trozo" (a hunk goes back to what it was) or "guarda" (an added `if` that
// leaves is taken out: in a new file there is nothing to go back to). The guards go first: they are what matters.
export function changeParts(cwd, base, head, paths) {
  const guards = [];
  const hunks = [];
  let nuevos = 0;
  for (const path of paths.filter(isProductionCode)) {
    const full = join(cwd, path);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink()) continue;
    const patch = gitBuf(cwd, ["-c", "core.quotepath=off", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", base, head, "--", path]).toString("utf8");
    const isNew = /^new file mode/m.test(patch.split("\n@@")[0]);
    if (isNew) nuevos++;
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    // Python has no empty blocks: without its only line a function would not even load.
    const nothing = (i) => (/\.py$/i.test(path) ? [`${lines[i].slice(0, indentOf(lines[i]))}pass`] : []);
    for (const h of parseHunks(patch)) {
      const inside = [];
      for (let i = h.from; i < h.from + h.count; i++) {
        const end = guardEnd(lines, i);
        if (end === null || end > h.from + h.count) continue;
        inside.push({ kind: "guarda", path, from: i, to: end, put: nothing(i) });
        i = end - 1;
      }
      const whole = inside.length === 1 && h.old.length === 0 && idle([...lines.slice(h.from, inside[0].from), ...lines.slice(inside[0].to, h.from + h.count)]);
      guards.push(...inside);
      if (!isNew && !whole && !idle([...h.old, ...h.added])) hunks.push({ kind: "trozo", path, from: h.from, to: h.from + h.count, put: h.old });
    }
  }
  return { parts: [...guards, ...hunks], nuevos };
}

// --- the copies -----------------------------------------------------------------------------------

const CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest", ".tmp"]);
const VENV_RE = /(?:^|\/)\.?venv\/$/;

// `node_modules` by links. One that leads to somewhere in the repo leads to the same place of the copy: a package of
// the repo itself, or its command in `.bin`, would go on being the code nobody touched.
function linkModules(src, dst, root, rootCopy) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (CACHES.has(e.name)) continue;
    const from = join(src, e.name);
    const to = join(dst, e.name);
    if (e.isDirectory() && (e.name.startsWith("@") || e.name === ".bin")) {
      linkModules(from, to, root, rootCopy);
      continue;
    }
    let target = from;
    if (e.isSymbolicLink()) {
      target = resolve(src, readlinkSync(from));
      const rel = relative(root, target);
      if (!rel.startsWith("..") && !isAbsolute(rel)) target = join(rootCopy, rel);
    }
    symlinkSync(target, to);
  }
}

const MAX_IGNORED = 1024 * 1024;

// The files git knows, the small ignored ones next to them (generated types, local settings) and the dependencies.
export function copyTree(cwd, dst) {
  const root = realpathSync(cwd);
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true, mode: 0o700 });
  const copy = realpathSync(dst);
  const files = splitNullPaths(gitBuf(root, ["ls-files", "-z"], 30000, 50 * 1024 * 1024));
  const ignored = splitNullPaths(gitBuf(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], 30000, 50 * 1024 * 1024));
  const small = new Set(ignored.filter((p) => !p.endsWith("/")));
  for (const p of [...files, ...small]) {
    const from = join(root, p);
    let st;
    try {
      st = lstatSync(from);
    } catch {
      continue;
    }
    if (st.isDirectory() || (small.has(p) && st.size > MAX_IGNORED)) continue;
    const to = join(copy, p);
    mkdirSync(dirname(to), { recursive: true });
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (st.isFile()) copyFileSync(from, to, constants.COPYFILE_FICLONE);
  }
  for (const p of ignored.filter((x) => VENV_RE.test(x))) {
    const to = join(copy, p.slice(0, -1));
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(join(root, p.slice(0, -1)), to);
  }
  for (const dir of new Set(["", ...files.filter((p) => basename(p) === "package.json").map((p) => dirname(p)).filter((d) => d !== ".")])) {
    const mods = join(root, dir, "node_modules");
    if (existsSync(mods) && !lstatSync(mods).isSymbolicLink()) linkModules(mods, join(copy, dir, "node_modules"), root, copy);
  }
  return copy;
}

// Never throws: a test may leave folders nobody can write in, or a process that still does.
export function discard(dir) {
  // Never through a link, and what goes away meanwhile does not stop the rest.
  const open = (d) => {
    try {
      if (!lstatSync(d).isDirectory()) return;
      chmodSync(d, 0o700);
      for (const e of readdirSync(d)) open(join(d, e));
    } catch {
      // gone, or not ours
    }
  };
  for (const before of [() => {}, open]) {
    try {
      before(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      return;
    } catch {
      // opened up and tried once more; what is left goes with the next sweep
    }
  }
}

const DAY = 24 * 60 * 60 * 1000;
// What a cancelled run, or a restart of T3 in the middle, left behind.
function sweep(copiesRoot) {
  for (const name of existsSync(copiesRoot) ? readdirSync(copiesRoot) : []) {
    const dir = join(copiesRoot, name);
    if (Date.now() - (lstatSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > DAY) discard(dir);
  }
}

// --- running it -----------------------------------------------------------------------------------

// The tests of the change, each with the first runner that takes it. The declared negative test goes first.
export function testCommands(protection, tests, first = null) {
  const by = new Map();
  const sinRunner = [];
  for (const t of [...tests].sort((a, b) => Number(b === first) - Number(a === first))) {
    const i = protection.runners.findIndex((r) => r.match.some((g) => matchGuard(g, t)));
    if (i < 0) {
      sinRunner.push(t);
      continue;
    }
    const cwd = protection.runners[i].cwd || ".";
    if (!by.has(i)) by.set(i, { cwd, argv: [...protection.runners[i].argv] });
    const file = relative(cwd, t);
    by.get(i).argv.push(file.startsWith("-") ? `./${file}` : file);
  }
  return { commands: [...by.values()], sinRunner };
}

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
// A title as it is printed: what comes from `%s`, `$name` or `${x}` changes from case to case.
const titleRe = (name) => {
  const fixed = String(name || "").split(/%[sdifjop#%]|\$\{[^}]*\}|\$\w+/).map((x) => x.trim()).filter((x) => x.length >= 4);
  return fixed.length ? new RegExp(fixed.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")) : null;
};
// The lines with the title that do not say it passed, without what changes from one run to the next.
const PASSED_RE = /^\s*(?:[✓✔√]|ok\b|\(pass\)|PASS\b)|\b(?:PASSED|ok)\s*(?:\[\s*\d+%\])?\s*$/;
const TIME_RE = /\(?\b\d+(?:\.\d+)?\s?m?s\b\)?/g;
const linesOf = (out, re) => plain(out).split("\n").filter((l) => re.test(l) && !PASSED_RE.test(l.replace(TIME_RE, ""))).map((l) => l.replace(TIME_RE, "").replace(/\d+/g, "N").trim());

// All the commands share the time there is. `late`: it ran out before they ended.
async function runTests(root, commands, until, now) {
  let out = "";
  for (const c of commands) {
    const left = until - now();
    if (left <= 0) return { ok: false, out, late: true };
    // Python would go on using what it compiled of a file changed within the same second.
    const r = await runSingleCommand(join(root, c.cwd), c.argv[0], c.argv.slice(1), left, true, { NO_COLOR: "1", FORCE_COLOR: "0", CI: "1", PYTHONDONTWRITEBYTECODE: "1" });
    out += `${r.stdoutFull}\n${r.stderrFull}\n`;
    if (!r.ok) return { ok: false, out, spawnError: r.spawnError, late: r.timedOut };
  }
  return { ok: true, out };
}

const SHOWN = 160;
const LISTED = 20;
const describePart = (lines, p) => {
  const now = lines.slice(p.from, p.to).map((l) => l.trim()).filter((l) => l && !IDLE_RE.test(l));
  const was = p.put.map((l) => l.trim()).filter((l) => l && !IDLE_RE.test(l));
  return { tipo: p.kind, archivo: p.path, linea: Math.min(p.from + 1, Math.max(lines.length, 1)), codigo: (now.length ? now.join(" ") : `(quitado) ${was.join(" ")}`).slice(0, SHOWN) };
};

const NOTHING = { estado: "no_comprobada", motivo: null, partes: 0, detectadas: 0, sinDetectar: [], sinDetectarTotal: 0, sinCargar: [], sinProbar: 0, archivosNuevos: 0, negativa: null };
const cannot = (motivo, extra = {}) => ({ ...NOTHING, ...extra, motivo });

const NO_START = "no se pudo arrancar el comando de los tests";
// Nobody can load this: not code, nor a template that takes any text (PHP, Svelte).
const BROKEN = "<?php )]} {#if\n";

export async function checkProtection({ copiesRoot, name, ...args }) {
  const dir = join(copiesRoot, name);
  try {
    sweep(copiesRoot);
    // A folder of its own each time: after a restart, tests of the time before may still be writing in the other.
    return await undoEach({ ...args, copiesDir: join(dir, randomBytes(4).toString("hex")) });
  } catch (err) {
    return cannot(String(err?.message || err).replace(/\s+/g, " ").slice(0, 200));
  } finally {
    discard(dir);
  }
}

async function undoEach({ cwd, base, head, changedPaths, protection, pruebaNegativa = null, copiesDir, now = Date.now }) {
  const conf = { ...PROTECTION_DEFAULTS, ...protection };
  const tests = changedPaths.filter((p) => TEST_FILE_RE.test(p) && existsSync(join(cwd, p)));
  if (!tests.length) return cannot("el cambio no toca ningún archivo de test");
  const { commands, sinRunner } = testCommands(conf, tests, pruebaNegativa?.path || null);
  if (!commands.length) return cannot(`la política no dice cómo pasar ${sinRunner.slice(0, 3).join(", ")}`);
  const { parts, nuevos } = changeParts(cwd, base, head, changedPaths);
  if (!parts.length) return cannot("el cambio no tiene código que deshacer por partes", { archivosNuevos: nuevos });
  const stop = now() + conf.minutes * 60000;
  let copies = Array.from({ length: Math.min(conf.parallel, parts.length) }, (_, i) => copyTree(cwd, join(copiesDir, String(i + 1))));

  // Nothing undone yet, in every copy at once: tests that share a port or a file fail here, and then go one by one.
  let started = now();
  // Half the time at most, or copies that wait for each other would leave none for that.
  const half = copies.length > 1 ? started + (stop - started) / 2 : stop;
  let clean = await Promise.all(copies.map((c) => runTests(c, commands, half, now)));
  if (copies.length > 1 && !clean.every((r) => r.ok)) {
    copies = [copies[0]];
    started = now();
    clean = [await runTests(copies[0], commands, stop, now)];
  }
  if (!clean[0].ok) {
    const why = clean[0].spawnError ? NO_START : clean[0].late ? `los tests del cambio no acaban en ${conf.minutes} min` : "los tests del cambio no pasan en una copia del worktree, sin tocar nada";
    return cannot(why, { partes: parts.length, archivosNuevos: nuevos });
  }
  const each = Math.max(30000, (now() - started) * 4);

  // The tests with one file changed: null when the time ran out before they ended.
  const withFile = async (root, path, change) => {
    if (now() >= stop) return null;
    const file = join(root, path);
    const text = readFileSync(file, "utf8");
    writeFileSync(file, change(text));
    try {
      const own = now() + each;
      const r = await runTests(root, commands, Math.min(own, stop), now);
      if (r.spawnError) throw new Error(NO_START);
      return r.late && own > stop ? null : r;
    } finally {
      writeFileSync(file, text);
    }
  };
  // Shared out among the copies. Every one ends before they are deleted, and none goes on once one breaks.
  const shareOut = async (items, run) => {
    let next = 0;
    let broken = false;
    const work = async (root) => {
      while (!broken && next < items.length) {
        try {
          await run(root, items[next++]);
        } catch (err) {
          broken = true;
          throw err;
        }
      }
    };
    const failed = (await Promise.allSettled(copies.map(work))).find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  };

  // A file that can be broken whole without a test failing is not loaded by them, or they read it somewhere else:
  // its parts say nothing one by one.
  const unread = new Set();
  await shareOut([...new Set(parts.map((p) => p.path))], async (root, path) => {
    if ((await withFile(root, path, () => BROKEN))?.ok) unread.add(path);
  });

  const title = pruebaNegativa?.nombre ? titleRe(pruebaNegativa.nombre) : null;
  const usual = title ? new Set(linesOf(clean[0].out, title)) : null;
  const seen = new Map();
  let negativa = null;
  await shareOut(parts.filter((p) => !unread.has(p.path)), async (root, p) => {
    let part = null;
    const r = await withFile(root, p.path, (text) => {
      const lines = text.split("\n");
      part = describePart(lines, p);
      const eol = text.includes("\r\n") ? "\r" : "";
      return [...lines.slice(0, p.from), ...p.put.map((l) => l.replace(/\r$/, "") + eol), ...lines.slice(p.to)].join("\n");
    });
    if (!r) return;
    seen.set(p, { ok: !r.ok, part });
    if (!r.ok && !negativa && title && linesOf(r.out, title).some((l) => !usual.has(l))) negativa = `${p.path}:${part.linea}`;
  });

  const done = parts.map((p) => seen.get(p)).filter(Boolean);
  const lost = done.filter((r) => !r.ok).map((r) => r.part);
  const sinCargar = [...unread].map((archivo) => ({ archivo, partes: parts.filter((p) => p.path === archivo).length }));
  return {
    estado: "comprobada",
    motivo: sinRunner.length ? `sin pasar, porque la política no dice cómo: ${sinRunner.slice(0, 3).join(", ")}` : null,
    partes: parts.length,
    detectadas: done.length - lost.length,
    sinDetectar: lost.slice(0, LISTED),
    sinDetectarTotal: lost.length,
    sinCargar,
    sinProbar: parts.length - done.length - sinCargar.reduce((n, x) => n + x.partes, 0),
    archivosNuevos: nuevos,
    negativa: title ? { vistaFallar: Boolean(negativa), donde: negativa } : null,
  };
}
