// A change of dependencies alone has nothing of ours a negative test could assert on. The plan only names files, so
// it says "maybe"; the diff has the last word, because `package.json` also holds scripts and tool settings.
import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gitTry } from "./git.ts";

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "poetry.lock", "Cargo.lock", "go.sum"]);
// Left out on purpose: `pnpm` (it also says which packages may run scripts), `packageManager`, `engines`.
export const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"];

const isManifest = (p) => basename(String(p || "")) === "package.json";

export function isDependencyFile(p) {
  return isManifest(p) || LOCKFILES.has(basename(String(p || "")));
}

function parseManifest(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function manifestAt(cwd, ref, path) {
  if (ref) {
    const res = gitTry(cwd, ["cat-file", "blob", `${ref}:${path}`]);
    return res.ok ? parseManifest(res.stdout) : null;
  }
  const abs = join(cwd, path);
  return lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? parseManifest(readFileSync(abs, "utf8")) : null;
}

// What the manifests among `paths` change besides dependencies, from `base` to `head` (the worktree when there is
// none). One that is new, gone or unreadable counts: nobody can tell it is only dependencies.
export function beyondDependencies(cwd, base, paths, head = null) {
  const out = [];
  for (const p of paths.filter(isManifest)) {
    const [antes, ahora] = [manifestAt(cwd, base, p), manifestAt(cwd, head, p)];
    if (!antes || !ahora) {
      out.push(`\`${p}\` es nuevo, se borra o no se puede leer`);
      continue;
    }
    const campos = [...new Set([...Object.keys(antes), ...Object.keys(ahora)])].filter((k) => !DEPENDENCY_FIELDS.includes(k) && !isDeepStrictEqual(antes[k], ahora[k]));
    if (campos.length) out.push(`\`${p}\` cambia ${campos.map((k) => `\`${k}\``).join(", ")}`);
  }
  return out;
}
