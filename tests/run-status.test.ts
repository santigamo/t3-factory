// What the supervisor's command says of a run, from what `t3 workflow show --json` answers.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runStatus, waitForAttention } from "../workflows/factory/shared/run-status.ts";
import { writeArtifact } from "../workflows/factory/shared/telemetry.ts";

const OLD = process.env.T3_HOME;
let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-home-"));
  process.env.T3_HOME = home;
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (OLD === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = OLD;
});

const at = (n: number) => `2026-01-01T00:0${n}:00Z`;
const run = (runId: string, workflow: string, status: string, over = {}) => ({ runId, workflow, status, title: "T", detail: null, pauses: 0, parentRunId: workflow === "factory" ? null : "root", startedAt: at(0), ...over });
const start = (name: string, child: string, n: number) => ({ name: `${name}/start`, kind: "step", status: "completed", result: child, startedAt: at(n) });
const step = (name: string, status: string, kind = "step", over = {}) => ({ name, kind, status, detail: null, startedAt: at(5), endedAt: null, ...over });
const shower = (runs: Record<string, any>) => (id: string) => {
  if (!runs[id]) throw new Error(`Workflow run ${id} was not found.`);
  return runs[id];
};
const root = (status: string, ...children: [string, string][]) => ({ run: run("root", "factory", status), steps: children.map(([n, id], i) => start(n, id, i + 1)) });

describe("where a run is", () => {
  test("working: the latest stage and the step it is on", () => {
    const s = runStatus("root", shower({
      root: root("waiting", ["pre-check", "p"], ["implementation", "i"], ["validation", "v"], ["implementation-fix", "f"]),
      f: { run: run("f", "implementation", "running"), steps: [step("prepare-worktree", "completed"), step("implement", "running", "agent")] },
    }));
    expect(s).toMatchObject({ estado: "en_marcha", atencion: false, clave: null, etapa: "Taller", paso: "implement" });
  });
  test.each([
    ["revision-humana", "pre-check", "blockers.json", [{ id: "b1", pregunta: "Q?" }], { id: "b1", pregunta: "Q?" }, "root:revision", "sección 4 "],
    ["ampliar-alcance-2", "implementation", "ampliacion-pendiente.json", { archivos: [{ path: "a.ts", motivo: "WHY" }] }, { id: "a.ts", pregunta: "WHY" }, "root:ampliar-alcance-2:c", "sección 4b "],
    ["decidir-hallazgos", "review", "hallazgos-pendientes.json", { hallazgos: [{ id: "H1", titulo: "BAD" }] }, { id: "H1", pregunta: "BAD" }, "root:decidir-hallazgos:c", "sección 4c "],
  ])("%s asks a person: what, where to answer and with which file", (wait, workflow, file, content, item, signalId, section) => {
    writeArtifact("root", file, content as any);
    const asking = (status: string): any => runStatus("root", shower({ root: root("waiting", [workflow, "c"]), c: { run: run("c", workflow, "waiting"), steps: [step(wait, status, "wait")] } }));
    const s = asking("running");
    expect(asking("waiting").estado).toBe("espera_persona");
    expect(s).toMatchObject({ estado: "espera_persona", atencion: true, clave: `pregunta:c:${wait}`, paso: wait, pregunta: { wait, run: "c", signalId, dudas: [item] } });
    expect(s.pregunta.archivos).toEqual([path.join(home, "factory-runs/root/artifacts", file)]);
    expect(s.siguiente).toContain(section);
  });
  test("a file it edited without asking has no reason of its own: the question says why it is asked", () => {
    writeArtifact("root", "ampliacion-pendiente.json", { archivos: [{ path: "a.ts", motivo: "", razon: "ya editado sin pedirlo: R" }] } as any);
    const s: any = runStatus("root", shower({ root: root("waiting", ["implementation", "c"]), c: { run: run("c", "implementation", "waiting"), steps: [step("ampliar-alcance", "running", "wait")] } }));
    expect(s.pregunta.dudas).toEqual([{ id: "a.ts", pregunta: "ya editado sin pedirlo: R" }]);
  });
  test("a wait nobody answers by hand is just work", () => {
    const s = runStatus("root", shower({ root: root("waiting", ["validation", "v"]), v: { run: run("v", "validation", "waiting"), steps: [step("wait-ci", "running", "wait")] } }));
    expect(s).toMatchObject({ estado: "en_marcha", paso: "wait-ci" });
    const answered = runStatus("root", shower({ root: root("waiting", ["pre-check", "p"]), p: { run: run("p", "pre-check", "running"), steps: [step("revision-humana", "completed", "wait"), step("x", "running")] } }));
    expect(answered.estado).toBe("en_marcha");
  });
  test("a paused stage: which run to resume and why", () => {
    const paused = (pauses: number) => runStatus("root", shower({ root: root("waiting", ["validation", "v"]), v: { run: run("v", "validation", "paused", { detail: "LOCK", pauses }), steps: [step("checks", "failed", "step", { endedAt: at(6) })] } }));
    expect(paused(1)).toMatchObject({ estado: "pausado", atencion: true, etapa: "Pruebas", paso: "checks", detalle: "LOCK", reanudar: "t3 workflow resume v" });
    // Paused again is another moment.
    expect(paused(2).clave).not.toBe(paused(1).clave);
  });
  test("finished, stopped and cancelled, with what final.json says", () => {
    const end = (status: string) => runStatus("root", shower({ root: { run: run("root", "factory", status, { detail: "D" }), steps: [] } }));
    expect(end("completed")).toMatchObject({ estado: "terminado", atencion: true, final: null });
    expect(end("completed").siguiente).toContain("No dejó final.json");
    writeArtifact("root", "final.json", { estado: "ci_passed", listoParaMerge: false, bloqueosMerge: ["X"], motivosAprobacion: [], pr: { number: 5, url: "u", commitSha: "c", title: "t" }, inspeccion: { veredicto: "con_hallazgos", confirmados: [{}], sinComprobar: [] } });
    expect(end("completed")).toMatchObject({ final: { estado: "ci_passed", bloqueosMerge: ["X"], pr: { number: 5 }, inspeccion: { confirmados: 1 }, archivo: path.join(home, "factory-runs/root/artifacts/final.json") } });
    expect((end("completed") as any).final).not.toHaveProperty("sinSubir");
    const sinSubir = { worktree: "/w", archivos: ["a.ts"], total: 1 };
    writeArtifact("root", "final.json", { estado: "ci_passed", listoParaMerge: false, bloqueosMerge: [], motivosAprobacion: [], pr: null, vuelta: { estado: "fallida", motivo: "M", resueltos: [] }, sinSubir } as any);
    expect((end("completed") as any).final).toMatchObject({ vuelta: { estado: "fallida", motivo: "M" }, sinSubir });
    expect([end("stopped").estado, end("cancelled").estado]).toEqual(["detenido", "cancelado"]);
    // A state nobody foresaw is told, never waited on.
    for (const odd of ["failed", "whatever"]) expect(end(odd)).toMatchObject({ estado: "detenido", atencion: true });
  });
  test("a stage's id, or another workflow's, is not a run of the factory", () => {
    const show = shower({ c: { run: run("c", "review", "running"), steps: [] }, o: { run: run("o", "other", "running", { parentRunId: null }), steps: [] } });
    expect(() => runStatus("c", show)).toThrow(/es una etapa de root/);
    expect(() => runStatus("o", show)).toThrow(/no es un run de la factory/);
  });
});

describe("waiting for something to do", () => {
  const working = { root: root("waiting", ["implementation", "i"]), i: { run: run("i", "implementation", "running"), steps: [step("implement", "running", "agent")] } };
  const asking = { root: root("waiting", ["pre-check", "p"]), p: { run: run("p", "pre-check", "waiting"), steps: [step("revision-humana", "running", "wait")] } };
  const over = { root: { run: run("root", "factory", "completed"), steps: [] } };
  // Each reading of the root sees the next moment; the clock moves only when it sleeps.
  function clock(moments: any[], opts: any = {}) {
    let t = 0;
    let i = -1;
    const naps: number[] = [];
    const show = (id: string) => {
      if (id === "root") i++;
      const m = moments[Math.min(i, moments.length - 1)];
      if (m instanceof Error) throw m;
      return shower(m)(id);
    };
    return { naps, reads: () => i + 1, go: () => waitForAttention("root", { show, sleep: async (ms: number) => void (naps.push(ms), (t += ms)), now: () => t, timeoutMs: 100, everyMs: 30, ...opts }) };
  }
  const down = () => Object.assign(new Error("socket"), { transient: true });

  test("comes back as soon as there is something, not before", async () => {
    const c = clock([working, working, asking]);
    expect(await c.go()).toMatchObject({ estado: "espera_persona", agotado: false });
    expect(c.reads()).toBe(3);
  });
  test("says so when the time runs out, without sleeping past it", async () => {
    const c = clock([working]);
    expect(await c.go()).toMatchObject({ estado: "en_marcha", agotado: true });
    expect(c.naps).toEqual([30, 30, 30, 10]);
  });
  test("a question already answered can be skipped until it closes", async () => {
    const res = await clock([asking, asking, working, over], { skip: "pregunta:p:revision-humana" }).go();
    expect(res.estado).toBe("terminado");
    // Skipping one moment does not hide another.
    expect((await clock([asking], { skip: "pregunta:other:revision-humana" }).go()).estado).toBe("espera_persona");
  });
  test("a restart of T3 is waited out; a run that is not there, or a long silence, is an error", async () => {
    expect((await clock([working, down(), down(), over]).go()).estado).toBe("terminado");
    await expect(clock([new Error("not found")]).go()).rejects.toThrow("not found");
    await expect(clock([down()], { maxFailures: 3 }).go()).rejects.toThrow("socket");
    await expect(clock([down()], { maxFailures: 99 }).go()).rejects.toThrow(/no respondió/);
    // Never news from before the silence passed off as now.
    const c = clock([working, down()], { maxFailures: 99 });
    expect(await c.go()).toMatchObject({ agotado: true, sinRespuesta: true });
  });
});

describe("the command", () => {
  const cli = path.join(import.meta.dir, "../scripts/runs.ts");
  function call(args: string[], t3: string) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "t3f-bin-"));
    fs.writeFileSync(path.join(bin, "t3"), `#!/bin/sh\n${t3}\n`, { mode: 0o755 });
    const r = spawnSync("node", ["--experimental-strip-types", "--no-warnings", cli, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    fs.rmSync(bin, { recursive: true, force: true });
    return r;
  }
  test("prints one JSON and tells by its exit code", () => {
    const done = JSON.stringify({ run: run("root", "factory", "completed"), steps: [] });
    for (const cmd of ["status", "wait"]) {
      const r = call([cmd, "root"], `[ "$*" = "workflow show root --json" ] && echo '${done}'`);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ estado: "terminado" });
    }
    const gone = call(["wait", "root"], 'echo "Workflow run root was not found." >&2; exit 1');
    expect([gone.status, gone.stdout]).toEqual([1, ""]);
    expect(gone.stderr).toContain("not found");
  });
  test("a wrong call is told apart from a run that failed", () => {
    for (const args of [[], ["watch", "root"], ["wait"], ["wait", "a", "b"], ["wait", "a;b"], ["wait", "root", "--timeout", "0"], ["wait", "root", "--every"], ["status", "root", "--timeout", "5"]]) {
      expect(call(args, "echo no >&2; exit 1").status).toBe(2);
    }
  });
});
