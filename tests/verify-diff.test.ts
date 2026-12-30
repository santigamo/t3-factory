import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyDiff } from "../workflows/factory/stages/validation/verify-diff.ts";
import { capturePatch } from "../workflows/factory/stages/validation/workflow.ts";

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-vd-"));
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "feat/t");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "mod.ts"), "export const oldSym = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "py_test.py"), "# base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  return { repo, git, baseSha };
}

describe("verifyDiff & capturePatch", () => {
  test("accepts assert(...) in Python and rejects comment-only assertions", () => {
    const { repo, baseSha } = makeRepo();
    try {
      const co = { path: repo, branch: "feat/t", baseBranch: "main", baseSha };
      const pol = { allowedPaths: ["src/py_test.py"], stayClearPaths: [], requiresNegativeTest: true };

      fs.writeFileSync(path.join(repo, "src", "py_test.py"), "# assert 1 == 1\n");
      const bad = verifyDiff(co, pol, { estado: "implementado", bloqueos: [], pruebaNegativa: { path: "src/py_test.py", nombre: "t", comportamiento: "x" } });
      expect(bad.ok).toBe(false);

      fs.writeFileSync(path.join(repo, "src", "py_test.py"), "def test_neg():\n    assert(1 == 1)\n");
      const ok = verifyDiff(co, pol, { estado: "implementado", bloqueos: [], pruebaNegativa: { path: "src/py_test.py", nombre: "test_neg", comportamiento: "x" } });
      expect(ok.ok).toBe(true);
      expect(ok.negativeTestStatus).toBe("present");
      // One that nobody asked for is seen all the same (the review may ask later), and never stops the run.
      const free = { ...pol, requiresNegativeTest: false };
      const worker = (p) => ({ estado: "implementado", bloqueos: [], pruebaNegativa: p && { path: p, nombre: "test_neg", comportamiento: "x" } });
      expect(verifyDiff(co, free, worker("src/py_test.py"))).toMatchObject({ ok: true, negativeTestStatus: "present" });
      expect(verifyDiff(co, free, worker("src/none_test.py"))).toMatchObject({ ok: true, negativeTestStatus: "not-required" });
      expect(verifyDiff(co, free, worker(null))).toMatchObject({ ok: true, negativeTestStatus: "not-required" });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an expect with a type argument is an assertion, and a call to something else is not", () => {
    const { repo, baseSha } = makeRepo();
    try {
      const co = { path: repo, branch: "feat/t", baseBranch: "main", baseSha };
      const pol = { allowedPaths: ["src/a.test.ts"], stayClearPaths: [], requiresNegativeTest: true };
      const check = (line) => {
        fs.writeFileSync(path.join(repo, "src", "a.test.ts"), `${line}\n`);
        return verifyDiff(co, pol, { estado: "implementado", bloqueos: [], pruebaNegativa: { path: "src/a.test.ts", nombre: "a", comportamiento: "x" } }).negativeTestStatus;
      };
      for (const line of ["expect<string[]>(a).toEqual(b);", "expect<Map<string, number>>(a).toBe(b);", "expect(a).toBe(b);"]) expect(check(line)).toBe("present");
      for (const line of ["// expect<string[]>(a).toEqual(b);", "const expected = list<string>(a);", "expectTypeOf<string>();"]) expect(check(line)).toBe("missing");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("supports diffBase vs expectedHead for post-commit rework passes", () => {
    const { repo, git, baseSha } = makeRepo();
    try {
      fs.writeFileSync(path.join(repo, "src", "mod.ts"), "export const oldSym = 2;\n");
      git("add", ".");
      git("commit", "-m", "draft pr commit");
      const headSha = git("rev-parse", "HEAD");
      const co = { path: repo, branch: "feat/t", baseBranch: "main", baseSha };
      const pol = { allowedPaths: ["src/mod.ts"], stayClearPaths: [], requiresNegativeTest: false };

      const strict = verifyDiff(co, pol);
      expect(strict.ok).toBe(false);
      expect(strict.violations.join(" ")).toMatch(/HEAD se movió/);

      const rework = verifyDiff(co, pol, null, { diffBase: baseSha, expectedHead: headSha });
      expect(rework.ok).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("capturePatch includes untracked new files", () => {
    const { repo, baseSha } = makeRepo();
    try {
      fs.writeFileSync(path.join(repo, "src", "mod.ts"), "export const oldSym = 3;\n");
      fs.writeFileSync(path.join(repo, "src", "new.ts"), "export const brandNew = 42;\n");
      const { patch, warnings } = capturePatch(repo, baseSha, ["src/new.ts"]);
      expect(warnings).toEqual([]);
      expect(patch).toContain("src/mod.ts");
      expect(patch).toContain("src/new.ts");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
