import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runChecks } from "../workflows/factory/stages/validation/checks.ts";

describe("checks runner", () => {
  test("fails closed when no checks are configured unless allowNoChecks is true", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-chk-"));
    try {
      const closed = await runChecks(tmp, { requiredChecks: [] });
      expect(closed.ok).toBe(false);
      expect(closed.results[0].stderrTail).toMatch(/allowNoChecks/);

      const open = await runChecks(tmp, { requiredChecks: [], allowNoChecks: true });
      expect(open.ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects requiresFullCheck without fullCheck", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-chk-"));
    try {
      const res = await runChecks(tmp, { requiredChecks: ["pnpm run ok"], requiresFullCheck: true, fullCheck: null });
      expect(res.ok).toBe(false);
      expect(res.results[0].stderrTail).toMatch(/fullCheck/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("blocks shell binaries, traversal, symlink cwd, and dangling ancestor symlinks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-chk-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-out-"));
    try {
      fs.symlinkSync(outside, path.join(tmp, "symdir"));
      fs.symlinkSync(path.join(outside, "missing"), path.join(tmp, "dangling-dir"));
      fs.writeFileSync(path.join(tmp, "src.txt"), "ok");

      const sh = await runChecks(tmp, { requiredChecks: [], structuredChecks: [{ label: "sh", bin: "/bin/bash", args: ["-c", "echo hi"] }] });
      expect(sh.ok).toBe(false);

      const sym = await runChecks(tmp, { requiredChecks: [], structuredChecks: [{ label: "sym", bin: process.execPath, args: ["-v"], cwd: "symdir" }] });
      expect(sym.ok).toBe(false);

      const dang = await runChecks(tmp, {
        requiredChecks: [],
        structuredChecks: [{ label: "d", bin: process.execPath, args: ["-v"], copyIfMissing: [["src.txt", "dangling-dir/sub/dst.txt"]] }],
      });
      expect(dang.ok).toBe(false);

      const filterFlag = await runChecks(tmp, { requiredChecks: ["pnpm --filter --exec test"] });
      expect(filterFlag.ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("validates script names against baseSha package.json (worker cannot add fake script)", async () => {
    const repoNoPkg = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-nopkg-"));
    try {
      const git0 = (...a) => execFileSync("git", a, { cwd: repoNoPkg, encoding: "utf8" }).trim();
      git0("init", "-b", "feat/nopkg");
      git0("config", "user.email", "t@example.com");
      git0("config", "user.name", "T");
      fs.writeFileSync(path.join(repoNoPkg, "README.md"), "base\n");
      git0("add", ".");
      git0("commit", "-m", "base without package.json");
      const baseNoPkg = git0("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repoNoPkg, "package.json"), JSON.stringify({ name: "tmp", scripts: { test: "true" } }));

      const missingBase = await runChecks(repoNoPkg, { requiredChecks: ["bun run test"] }, { baseSha: baseNoPkg });
      expect(missingBase.ok).toBe(false);
      expect(missingBase.results[0].stderrTail).toMatch(/no se pudo leer/i);
    } finally {
      fs.rmSync(repoNoPkg, { recursive: true, force: true });
    }

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-git-"));
    try {
      const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-b", "feat/t");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "tmp", scripts: {} }));
      git("add", ".");
      git("commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "tmp", scripts: { injected: "true" } }));

      const res = await runChecks(repo, { requiredChecks: ["pnpm run injected"] }, { baseSha });
      expect(res.ok).toBe(false);
      expect(res.results[0].stderrTail).toMatch(/no existe/);

      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "tmp", scripts: { test: "vitest run" } }));
      git("add", "package.json");
      git("commit", "-m", "add test script");
      const baseSha2 = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "tmp", scripts: { test: "true" } }));

      const tampered = await runChecks(repo, { requiredChecks: ["pnpm run test"] }, { baseSha: baseSha2 });
      expect(tampered.ok).toBe(false);
      expect(tampered.results[0].stderrTail).toMatch(/modificada/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
