import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeFindings, diffFindings, sensitivePathFindings, textFindings } from "../workflows/factory/shared/publish-guard.ts";
import { buildPrBody, commitVerifiedChange, ensureDraftPr, pushBranch, remoteBranchSha, trailersOf } from "../workflows/factory/stages/validation/publish.ts";
import { prepareWorktree } from "../workflows/factory/stages/implementation/worktree.ts";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function repoWithOrigin() {
  const origin = tmp("t3f-origin-");
  execFileSync("git", ["init", "--bare", "-b", "main", origin]);
  const repo = tmp("t3f-repo-");
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, "gone.txt"), "bye\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored/\n");
  git("add", ".");
  git("commit", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "feat/x");
  // A hook that would fail every commit and push: the factory must not run repo hooks.
  const hooks = tmp("t3f-hooks-");
  for (const h of ["pre-commit", "prepare-commit-msg", "commit-msg", "pre-push"]) {
    fs.writeFileSync(path.join(hooks, h), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  git("config", "core.hooksPath", hooks);
  return { repo, origin, git, base: git("rev-parse", "HEAD") };
}

function change(repo: string) {
  fs.writeFileSync(path.join(repo, "a.txt"), "a2\n");
  fs.rmSync(path.join(repo, "gone.txt"));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src/new.ts"), "export const x = 1;\n");
  return ["a.txt", "gone.txt", "src/new.ts"];
}

const args = (repo: string, base: string, changedPaths: string[], over: any = {}) => ({
  cwd: repo,
  expectedHead: base,
  changedPaths,
  title: "feat(core): add x",
  summary: "Adds x.",
  rootRunId: "run-1",
  iteration: 1,
  fingerprint: "fp",
  currentFingerprint: () => "fp",
  ...over,
});

describe("publish guard", () => {
  test("sensitive files and secret shapes are found, prose-only rules stay out of code", () => {
    expect(sensitivePathFindings(["apps/.env.local", "src/a.ts", ".beads/x.jsonl", "certs/k.pem"]).map((f) => f.where)).toEqual([
      "apps/.env.local",
      ".beads/x.jsonl",
      "certs/k.pem",
    ]);
    expect(textFindings("key ghp_" + "a".repeat(30), "x")).toHaveLength(1);
    expect(textFindings("see /Users/alice/project/file", "x")).toHaveLength(1);
    expect(textFindings("token: process.env.TOKEN_VALUE", "x")).toHaveLength(0);
    expect(textFindings("token: abcdefgh1234", "x", { prose: true })).toHaveLength(1);
  });
  test("only added lines of a diff are scanned", () => {
    const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const k = 'sk_live_" + "a".repeat(20) + "';\n+const k = process.env.K;\ndiff --git a/src/b.ts b/src/b.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1 @@\n+const t = 'sk_live_" + "b".repeat(20) + "';\n";
    const f = diffFindings(diff);
    expect(f).toEqual([{ where: "src/b.ts", kind: "clave live de pagos" }]);
    expect(describeFindings(f)).toBe("clave live de pagos en src/b.ts");
    // Inside a hunk, an added line that starts with "++" is content, not a file header.
    expect(diffFindings("diff --git a/x.md b/x.md\n--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n--- old\n+++ token ghp_" + "c".repeat(30) + "\n")).toEqual([{ where: "x.md", kind: "token de GitHub" }]);
  });
  test("env templates are publishable, real env files are not", () => {
    expect(sensitivePathFindings([".env.example", "apps/mcp/.dev.vars.example", "a/.env.sample"])).toEqual([]);
    expect(sensitivePathFindings([".env.example.local", "apps/.dev.vars"]).map((f) => f.kind)).toEqual(["fichero .env", "fichero .dev.vars"]);
  });
});

describe("draft-pr: commit", () => {
  test("commits exactly the verified paths (edits, deletions, new files) without running hooks", () => {
    const { repo, git, base } = repoWithOrigin();
    const paths = change(repo);
    const res = commitVerifiedChange(args(repo, base, paths));
    expect(res.reused).toBe(false);
    expect(git("rev-parse", "HEAD^")).toBe(base);
    expect(git("diff", "--name-only", base, "HEAD").split("\n").sort()).toEqual(paths.sort());
    expect(git("status", "--porcelain")).toBe("");
    const t = trailersOf(git("log", "-1", "--format=%B"));
    expect(t).toEqual({ "Factory-Run": "run-1", "Factory-Iteration": "1" });
    expect(git("log", "-1", "--format=%s")).toBe("feat(core): add x");
  });
  test("a replay after the commit reuses it instead of failing or committing twice", () => {
    const { repo, git, base } = repoWithOrigin();
    const paths = change(repo);
    const first = commitVerifiedChange(args(repo, base, paths));
    const again = commitVerifiedChange(args(repo, base, paths, { currentFingerprint: () => "changed-by-commit" }));
    expect(again).toEqual({ commitSha: first.commitSha, reused: true });
    expect(git("rev-list", "--count", `${base}..HEAD`)).toBe("1");
  });
  test("another run's commit, a moved HEAD or a changed tree is never published", () => {
    const { repo, base } = repoWithOrigin();
    const paths = change(repo);
    commitVerifiedChange(args(repo, base, paths));
    expect(() => commitVerifiedChange(args(repo, base, paths, { rootRunId: "run-2" }))).toThrow(/HEAD se movió/);
    expect(() => commitVerifiedChange(args(repo, base, paths, { iteration: 2 }))).toThrow(/HEAD se movió/);
    const other = repoWithOrigin();
    const p2 = change(other.repo);
    expect(() => commitVerifiedChange(args(other.repo, other.base, p2, { currentFingerprint: () => "other" }))).toThrow(/no se publica lo que no se probó/);
  });
  test("a secret in the diff or a sensitive file stops before anything is committed", () => {
    const { repo, git, base } = repoWithOrigin();
    fs.writeFileSync(path.join(repo, "a.txt"), "const k = 'ghp_" + "x".repeat(30) + "';\n");
    expect(() => commitVerifiedChange(args(repo, base, ["a.txt"]))).toThrow(/token de GitHub en a\.txt/);
    expect(git("rev-parse", "HEAD")).toBe(base);
    fs.writeFileSync(path.join(repo, "a.txt"), "fine\n");
    fs.writeFileSync(path.join(repo, ".env"), "X=1\n");
    expect(() => commitVerifiedChange(args(repo, base, ["a.txt", ".env"]))).toThrow(/fichero \.env/);
    expect(git("rev-parse", "HEAD")).toBe(base);
  });
  test("a move (delete + same content elsewhere) is committed, not mistaken for a loose change", () => {
    const { repo, git, base } = repoWithOrigin();
    fs.mkdirSync(path.join(repo, "docs"));
    fs.renameSync(path.join(repo, "gone.txt"), path.join(repo, "docs/gone.txt"));
    commitVerifiedChange(args(repo, base, ["gone.txt", "docs/gone.txt"]));
    expect(git("rev-list", "--count", `${base}..HEAD`)).toBe("1");
  });
  test("a leak in the title, summary, branch or body stops before the first commit", () => {
    const { repo, git, base } = repoWithOrigin();
    const paths = change(repo);
    for (const over of [
      { title: "fix(x): see /Users/alice/app" },
      { summary: "Reproduced with token=abcdefgh12345" },
      { branch: "feat/ghp_" + "z".repeat(30) },
      { body: "log at /home/bob/run.txt" },
    ]) {
      expect(() => commitVerifiedChange(args(repo, base, paths, over))).toThrow(/No se publica/);
      expect(git("rev-parse", "HEAD")).toBe(base);
    }
  });
  test("a stop after staging leaves the worktree's own index untouched (the replay sees the same tree)", () => {
    const { repo, git, base } = repoWithOrigin();
    change(repo);
    fs.writeFileSync(path.join(repo, "src/new.ts"), "export const k = 'ghp_" + "y".repeat(30) + "';\n");
    const before = git("status", "--porcelain");
    expect(() => commitVerifiedChange(args(repo, base, ["a.txt", "gone.txt", "src/new.ts"]))).toThrow(/token de GitHub/);
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(git("status", "--porcelain")).toBe(before);
    const indexFiles = fs.readdirSync(path.join(repo, ".git")).filter((f) => f.startsWith("factory-index"));
    expect(indexFiles).toEqual([]);
  });
  test("a lock left by a killed attempt does not block the next one", () => {
    const { repo, git, base } = repoWithOrigin();
    const paths = change(repo);
    fs.writeFileSync(path.join(repo, ".git", "factory-index-run-1-1.lock"), "");
    commitVerifiedChange(args(repo, base, paths));
    expect(git("rev-list", "--count", `${base}..HEAD`)).toBe("1");
  });
  test("a crash right after the commit (index left behind) is reused on replay", () => {
    const { repo, git, base } = repoWithOrigin();
    const paths = change(repo);
    const first = commitVerifiedChange(args(repo, base, paths));
    git("read-tree", base); // the worktree's index still at the base, as if killed before the reset
    expect(commitVerifiedChange(args(repo, base, paths))).toEqual({ commitSha: first.commitSha, reused: true });
    expect(git("status", "--porcelain")).toBe("");
  });
  test("files outside the verified set are not swept into the commit", () => {
    const { repo, base } = repoWithOrigin();
    const paths = change(repo);
    fs.writeFileSync(path.join(repo, "extra.txt"), "not verified\n");
    expect(() => commitVerifiedChange(args(repo, base, paths))).toThrow(/fuera de lo verificado: extra\.txt/);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe(base);
  });
});

describe("draft-pr: push", () => {
  test("pushes without hooks, is idempotent, and refuses a branch someone else moved", () => {
    const { repo, origin, base } = repoWithOrigin();
    const { commitSha } = commitVerifiedChange(args(repo, base, change(repo)));
    expect(pushBranch({ cwd: repo, branch: "feat/x", commitSha }).pushed).toBe(true);
    expect(remoteBranchSha(repo, "feat/x")).toBe(commitSha);
    expect(pushBranch({ cwd: repo, branch: "feat/x", commitSha })).toEqual({ pushed: true });
    // Someone pushes another commit to the branch on origin.
    const other = tmp("t3f-other-");
    execFileSync("git", ["clone", "-q", "-b", "feat/x", origin, other]);
    const g = (...a: string[]) => execFileSync("git", a, { cwd: other, encoding: "utf8" });
    g("-c", "user.email=o@e.com", "-c", "user.name=O", "commit", "-q", "--allow-empty", "-m", "theirs");
    g("push", "-q", "origin", "feat/x");
    expect(() => pushBranch({ cwd: repo, branch: "feat/x", commitSha })).toThrow(/git push falló/);
  });
});

describe("draft-pr: PR", () => {
  const fakeGh = (open: any[] = []) => {
    const calls: { args: string[]; input?: string }[] = [];
    const gh = (a: string[], input?: string) => {
      calls.push({ args: a, input });
      if (a[1] === "list") return JSON.stringify(open);
      if (a[1] === "create") return "https://github.com/o/r/pull/42\n";
      throw new Error("unexpected");
    };
    return { gh, calls };
  };
  const base = { branch: "feat/x", base: "main", commitSha: "abc", title: "feat(core): add x", body: "Adds x.", remoteSha: () => "abc", wait: () => {} };

  test("opens a draft when there is no open PR on the branch", () => {
    const { gh, calls } = fakeGh();
    expect(ensureDraftPr({ ...base, gh })).toEqual({ number: 42, url: "https://github.com/o/r/pull/42", draft: true, reused: false });
    const create = calls.find((c) => c.args[1] === "create")!;
    expect(create.args).toContain("--draft");
    expect(create.args.slice(create.args.indexOf("--base"), create.args.indexOf("--base") + 2)).toEqual(["--base", "main"]);
    expect(create.input).toBe("Adds x.");
    expect(calls[0].args).toEqual(expect.arrayContaining(["--head", "feat/x", "--base", "main", "--state", "open"]));
  });
  test("reuses the open PR on the branch and never creates a second one", () => {
    const { gh, calls } = fakeGh([{ number: 7, url: "u7", headRefOid: "abc", isDraft: false }]);
    expect(ensureDraftPr({ ...base, gh })).toEqual({ number: 7, url: "u7", draft: false, reused: true });
    expect(calls.some((c) => c.args[1] === "create")).toBe(false);
  });
  test("an open PR on someone else's commit stops the run", () => {
    const { gh } = fakeGh([{ number: 7, url: "u7", headRefOid: "zzz", isDraft: true }]);
    expect(() => ensureDraftPr({ ...base, gh, remoteSha: () => "zzz" })).toThrow(/alguien empujó/);
  });
  test("a title or body that leaks is not published, even when a PR is already open", () => {
    const { gh, calls } = fakeGh();
    expect(() => ensureDraftPr({ ...base, gh, body: "see /Users/alice/x/y" })).toThrow(/ruta local/);
    expect(calls.some((c) => c.args[1] === "create")).toBe(false);
    const open = fakeGh([{ number: 7, url: "u7", headRefOid: "abc", isDraft: true }]);
    expect(() => ensureDraftPr({ ...base, gh: open.gh, title: "fix: /Users/alice/x" })).toThrow(/ruta local/);
  });
  test("the body carries the summary, files and checks, never the task", () => {
    const body = buildPrBody({
      summary: "Adds x.",
      changedPaths: ["a.ts", "b.test.ts"],
      checks: { results: [{ command: "bun test", ok: true, durationMs: 4200 }] },
      negativeTestStatus: "present",
      riskLevel: 2,
      rootRunId: "run-1",
      iteration: 1,
    });
    expect(body).toContain("Adds x.");
    expect(body).toContain("`b.test.ts`");
    expect(body).toContain("✅ `bun test` (4 s)");
    expect(body).toContain("negative test");
    expect(body).toContain("run `run-1`");
  });
});

describe("prepare-worktree", () => {
  test("a branch that already exists on origin fails before the Taller", () => {
    const { repo, git } = repoWithOrigin();
    git("checkout", "-q", "main");
    git("push", "-q", "--no-verify", "origin", "main:refs/heads/feat/taken");
    const wtRoot = tmp("t3f-wt-");
    expect(() => prepareWorktree(repo, { branch: "feat/taken", baseBranch: "main" }, "run-9", { worktreesRoot: wtRoot, skipInstall: true })).toThrow(/ya existe en origin/);
    // The same task under the other prefix is the same work, unless it is meant to fix that PR.
    const twin = (over = {}) => prepareWorktree(repo, { branch: "fix/taken", baseBranch: "main", ...over }, "run-8", { worktreesRoot: wtRoot, skipInstall: true });
    expect(() => twin()).toThrow(/"feat\/taken" ya existe en origin/);
    execFileSync("git", ["branch", "feat/taken"], { cwd: repo });
    expect(() => twin({ kind: "review-fixes" })).not.toThrow();
    expect(() => prepareWorktree(repo, { branch: "feat/free", baseBranch: "main" }, "run-9", { worktreesRoot: wtRoot, skipInstall: true })).not.toThrow();
  });
});

test("gh reads the repo of the folder, whatever GH_REPO says", async () => {
  const { ghRunner } = await import("../workflows/factory/stages/validation/publish.ts");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-gh-"));
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\necho "repo=[$GH_REPO]"\n', { mode: 0o755 });
  const old = { PATH: process.env.PATH, GH_REPO: process.env.GH_REPO };
  process.env.PATH = `${bin}:${old.PATH}`;
  process.env.GH_REPO = "other/repo";
  try {
    expect(ghRunner(bin)(["x"]).trim()).toBe("repo=[]");
  } finally {
    process.env.PATH = old.PATH;
    if (old.GH_REPO === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = old.GH_REPO;
  }
});
