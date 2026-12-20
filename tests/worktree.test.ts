import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareWorktree } from "../workflows/factory/stages/implementation/worktree.ts";

describe("prepareWorktree", () => {
  test("creates worktree owned by rootRunId and resumes cleanly across rework", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-wt-repo-"));
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-wt-root-"));
    try {
      const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      fs.writeFileSync(path.join(repo, "README.md"), "# test\n");
      git("add", ".");
      git("commit", "-m", "init");

      const politica = { branch: "feat/demo", baseBranch: "main" };
      const first = prepareWorktree(repo, politica, "root-run-1", { worktreesRoot: wtRoot, skipInstall: true });
      expect(first.reused).toBe(false);
      expect(fs.existsSync(first.path)).toBe(true);

      const resumed = prepareWorktree(repo, politica, "root-run-1", {
        worktreesRoot: wtRoot,
        skipInstall: true,
        resume: true,
      });
      expect(resumed.reused).toBe(true);
      expect(resumed.path).toBe(first.path);

      expect(() =>
        prepareWorktree(repo, politica, "other-run", { worktreesRoot: wtRoot, skipInstall: true }),
      ).toThrow(/ya existe/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });
});
