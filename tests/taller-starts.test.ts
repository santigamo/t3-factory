import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineImplementationWorkflow } from "../workflows/factory/stages/implementation/workflow.ts";

// Runs the real stage: a name shadowed inside it once stopped every run before the worker started.
test("the Taller starts its worker and returns its report", () => {
  const old = process.env.T3_HOME;
  process.env.T3_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-home-"));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-repo-"));
    const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    g("init", "-q", "-b", "main");
    g("-c", "user.email=a@b.c", "-c", "user.name=n", "commit", "-q", "--allow-empty", "-m", "base");
    const op = (f: any) => ({ *[Symbol.iterator]() { return f(); }, run: f }) as any;
    const Effect = { fn: (x: any) => x, sync: op, try: ({ try: t }: any) => op(t) };
    let value: any = { estado: "implementado", resumen: "ok", bloqueos: [] };
    const T3 = {
      workflow: (_n: string, _o: any, body: any) => body, title: () => op(() => null), tags: () => op(() => null),
      step: (_n: string, _o: any, eff: any) => op(eff.run), stop: (why: string) => op(() => { throw new Error(why); }),
      agent: { try: () => op(() => ({ outcome: "done", value, thread: { threadId: "th" } })) },
    };
    const body = defineImplementationWorkflow({ T3, Effect, schemas: {}, Option: {}, Schema: {} }) as any;
    const politica = { taskId: "t-1", branch: "feat/t-1", baseBranch: "main", forge: "none", riskLevel: 1, allowedPaths: ["a.ts"], stayClearPaths: [], worker: { instanceId: "p", model: "m" } };
    const run = (extra = {}) => body({ project: dir, task: "t", rootRunId: "root1", politica, validacion: {}, revision: null, resumeWorktree: true, ...extra }, { id: "c" }).next().value;
    expect(run().worker).toEqual(value);
    // On a check-fix pass "not my doing" goes on even if it also said blocked; otherwise blocked stops.
    value = { estado: "bloqueado", resumen: "r", bloqueos: ["b"], checkAjeno: true };
    expect(run({ attempt: 2 }).worker).toMatchObject({ estado: "implementado", bloqueos: [], checkAjeno: true });
    expect(() => run()).toThrow(/Worker bloqueado/);
  } finally {
    if (old === undefined) delete process.env.T3_HOME;
    else process.env.T3_HOME = old;
  }
});
