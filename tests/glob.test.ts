import { describe, expect, test } from "bun:test";
import { isGlobPattern, matchGlob, normalizeRelPath } from "../workflows/factory/shared/glob.ts";

describe("glob", () => {
  test("normalizeRelPath enforces relative normalized paths", () => {
    expect(normalizeRelPath("src/a/b.ts")).toEqual({ ok: true, path: "src/a/b.ts" });
    expect(normalizeRelPath("dir/")).toEqual({ ok: true, path: "dir/" });
    expect(normalizeRelPath("src/./a.ts").ok).toBe(false);
    expect(normalizeRelPath("../a.ts").ok).toBe(false);
    expect(normalizeRelPath("/abs/a.ts").ok).toBe(false);
    expect(normalizeRelPath("").ok).toBe(false);
  });

  test("isGlobPattern detects *, ? and trailing slash, and takes brackets as they are", () => {
    expect(isGlobPattern("src/")).toBe(true);
    expect(isGlobPattern("src/*.ts")).toBe(true);
    expect(isGlobPattern("src/a?.ts")).toBe(true);
    expect(isGlobPattern("src/[id].ts")).toBe(false);
    expect(isGlobPattern("src/a.ts")).toBe(false);
  });

  test("matchGlob handles **/, ?, and literal brackets safely", () => {
    expect(matchGlob("src/**/x.ts", "src/x.ts")).toBe(true);
    expect(matchGlob("src/**/x.ts", "src/a/b/x.ts")).toBe(true);
    expect(matchGlob("src/a?.ts", "src/ab.ts")).toBe(true);
    expect(matchGlob("src/a?.ts", "src/a.ts")).toBe(false);
    expect(matchGlob("src/a?.ts", "src/a/b.ts")).toBe(false);
    expect(matchGlob("app/[id]/page.ts", "app/[id]/page.ts")).toBe(true);
    expect(matchGlob("app/[id]/page.ts", "app/i/page.ts")).toBe(false);
    expect(matchGlob("packages/core/", "packages/core/src/index.ts")).toBe(true);
  });
});
