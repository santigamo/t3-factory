// A parked PR on the same files: the real pre-check with a fake `gh`, the agents played here.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSchemas } from "../workflows/factory/schemas.ts";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { isParked } from "../workflows/factory/stages/preflight/detect-pr-conflicts.ts";
import { decidedAtLaunch, definePreflightWorkflow, PR_CONFLICT_OPTIONS, settledByAdvisor } from "../workflows/factory/stages/preflight/workflow.ts";
import { buildWorkerPrompt } from "../workflows/factory/stages/implementation/worker.ts";
import { Effect, makeT3, Option, StrictSchema } from "./t3-double.ts";

const OLD = { home: process.env.T3_HOME, path: process.env.PATH };
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  if (OLD.home === undefined) delete process.env.T3_HOME;
  else process.env.T3_HOME = OLD.home;
  process.env.PATH = OLD.path;
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
const PARALLEL = PR_CONFLICT_OPTIONS.find((o) => o.id === "parallel")!.label;
const pr = (over = {}) => ({ number: 198, title: "Old draft", headRefName: "feat/old", files: [{ path: "src/a.ts" }, { path: "src/shared.ts" }], isDraft: true, updatedAt: ago(5), ...over });
const HANDOFF = {
  veredicto: "implementar", riskSuggested: 1, allowedPaths: ["src/a.ts"], stayClearPaths: [], bloqueantes: [], confirmables: [], notas: ["NOTE"], fuentesConsultadas: [],
  ficha: { tipo: "fix", impacto: "interno", objetivo: "Fix a", porQue: null, origen: null }, pr: { titulo: "fix: a", resumen: "Fixes a." },
};
const advice = (over = {}) => ({ blockerId: "pr-conflict", veredicto: "sobrebloqueo", opcionRecomendada: PARALLEL, confianza: "alta", explicacion: "WHY", contextoClave: "c", respuestaSugerida: "r", evidencias: [], ...over });
const PERSON = { value: { accion: "implementar", decisiones: [{ id: "pr-conflict", pregunta: "p", respuesta: PARALLEL, optionId: "parallel", nota: "" }] } };

function check({ prs = [pr()], policy = { parkedPrDays: 3 }, adv = advice(), handoff = HANDOFF, previas, person = PERSON, journal = new Map() }: any = {}) {
  process.env.T3_HOME = tmp("t3f-home-");
  const dir = tmp("t3f-park-");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(dir, "src"));
  fs.mkdirSync(path.join(dir, ".t3"));
  fs.writeFileSync(path.join(dir, "src/a.ts"), "x\n");
  fs.writeFileSync(path.join(dir, ".t3/factory.policy.json"), JSON.stringify({ allowNoChecks: true, ...policy }));
  const bin = tmp("t3f-bin-");
  fs.writeFileSync(path.join(bin, "prs.json"), JSON.stringify(prs));
  // Only the fields it was asked for, as the real one.
  fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const want = process.argv[process.argv.indexOf("--json") + 1].split(",");
console.log(JSON.stringify(require(${JSON.stringify(path.join(bin, "prs.json"))}).map((p) => Object.fromEntries(want.map((k) => [k, p[k]])))));
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${OLD.path}`;
  const briefs: Record<string, string> = {};
  const t = makeT3({
    journal,
    agent: (name, spec) => {
      briefs[name] = spec.brief;
      if (name === "tech-lead") return { outcome: "done", value: handoff, thread: { threadId: "t" } };
      if (typeof adv === "function") return adv(spec);
      return adv.outcome ? adv : { outcome: "done", value: adv };
    },
    wait: () => person,
  });
  // The Tech Lead's node returns the agent's answer itself.
  definePreflightWorkflow({ T3: t.T3, Effect, Option, Schema: StrictSchema, schemas: makeSchemas(StrictSchema), defaultModels: { techLead: { instanceId: "p", model: "m" }, advisor: { instanceId: "p", model: "m" } } });
  return { ...t, briefs, dir, go: () => t.run("pre-check", { project: dir, task: "x", rootRunId: "root1", ...(previas ? { decisionesPrevias: previas } : {}) }) };
}

describe("a live PR on the same files", () => {
  const live = { prs: [pr({ isDraft: false, updatedAt: ago(0) })] };
  test("with the policy, the advisor settles it, and its other files stay closed", async () => {
    const c = check({ ...live, policy: { activePrConflicts: "advisor" } });
    const out = await c.go();
    expect(c.ran).not.toContain("revision-humana");
    expect(out.decisionesAsesor).toMatchObject([{ prs: [198], respuesta: PARALLEL }]);
    expect(out.validacion.notas.join()).toContain("El PR #198, abierto y en marcha, también cambia src/a.ts");
    expect(out.politica.hardStayClearPaths).toEqual(["src/shared.ts"]);
  });
  test.each([
    ["the policy says to ask", { policy: { activePrConflicts: "ask", parkedPrDays: 3 } }],
    ["the advisor thinks it was right to ask", { adv: advice({ veredicto: "bloqueante_real" }) }],
    ["the advisor doubts", { adv: advice({ confianza: "media" }) }],
    ["the advisor would wait", { adv: advice({ opcionRecomendada: PR_CONFLICT_OPTIONS[0].label }) }],
    ["the Tech Lead thinks it is already done", { handoff: { ...HANDOFF, veredicto: "yaResuelto" } }],
  ])("a person is asked when %s", async (_n, over) => {
    const c = check({ ...live, policy: { activePrConflicts: "advisor" }, ...over });
    await c.go();
    expect(c.ran).toContain("revision-humana");
  });
  const mig = { files: [{ path: "src/a.ts" }, ...Array.from({ length: 40 }, (_, i) => ({ path: `src/z${i}.ts` })), { path: "db/migrations/2.sql" }], isDraft: false, updatedAt: ago(0) };
  const planOf = (...allowedPaths: string[]) => ({ ...HANDOFF, allowedPaths });
  test.each([
    ["the same protected file", { prs: [pr({ isDraft: false })], ask: ["src/a.ts"] }, true],
    ["different files of one protected area, past the listed ones", { prs: [pr(mig)], handoff: planOf("src/a.ts", "db/migrations/1.sql"), ask: ["db/migrations/**"] }, true],
    ["a protected area only the PR touches", { prs: [pr(mig)], ask: ["db/migrations/**"] }, false],
    ["a different protected area each", { prs: [pr(mig)], handoff: planOf("src/a.ts", "ci/x.yml"), ask: ["db/migrations/**", "ci/**"] }, false],
    ["a PR with more files than GitHub lists", { prs: [pr({ ...mig, files: [{ path: "src/a.ts" }, ...Array.from({ length: 99 }, (_, i) => ({ path: `src/z${i}.ts` }))] })], ask: ["db/migrations/**"] }, true],
    ["a parked draft, which has its own rule", { prs: [pr()], ask: ["src/a.ts"] }, false],
  ])("activePrAskPaths with %s", async (_n, { ask, ...over }: any, asked) => {
    const c = check({ policy: { activePrConflicts: "advisor", parkedPrDays: 3, activePrAskPaths: ask }, ...over });
    await c.go();
    expect(c.ran.includes("revision-humana")).toBe(asked);
  });
  test("one live and one parked: the areas are about the live one", async () => {
    const c = check({ prs: [pr({ ...live.prs[0], number: 7, files: [{ path: "src/a.ts" }] }), pr({ files: [{ path: "src/a.ts" }, { path: "db/2.sql" }] })], handoff: planOf("src/a.ts", "db/1.sql"), policy: { activePrConflicts: "advisor", parkedPrDays: 3, activePrAskPaths: ["db/**"] } });
    await c.go();
    expect(c.ran).not.toContain("revision-humana");
  });
  test("a PR whose files GitHub cut is asked even without areas", async () => {
    const files = [{ path: "src/a.ts" }, ...Array.from({ length: 99 }, (_, i) => ({ path: `src/z${i}.ts` }))];
    const c = check({ prs: [pr({ isDraft: false, files })], policy: { activePrConflicts: "advisor" } });
    const out = await c.go();
    expect(c.ran).toContain("revision-humana");
    // All its other files are closed, not the first ones.
    expect(out.politica.hardStayClearPaths).toHaveLength(99);
  });
  test("a policy edited while a person decides changes nothing of what they decided", async () => {
    const journal = new Map();
    const c = check({ ...live, policy: { activePrConflicts: "ask" }, journal, person: { value: { accion: "parar", decisiones: [] } } });
    await expect(c.go()).rejects.toThrow(/parado por revisión humana/);
    fs.writeFileSync(path.join(c.dir, ".t3/factory.policy.json"), JSON.stringify({ allowNoChecks: true, activePrConflicts: "advisor" }));
    await expect(c.go()).rejects.toThrow(/parado por revisión humana/);
  });
  describe("a restart with other models named to take the advisor's place", () => {
    const model = (m: string) => ({ instanceId: "p", model: m });
    const stop = { value: { accion: "parar", decisiones: [] } };
    const names = (...list: string[]) => ({ allowNoChecks: true, models: { advisor: model("neon"), advisorFallbacks: list.map(model) } });
    const edit = (c: any, policy: any) => fs.writeFileSync(path.join(c.dir, ".t3/factory.policy.json"), JSON.stringify(policy));
    const again = (c: any) => expect(c.go()).rejects.toThrow(/parado por revisión humana/);
    test("a run that began before they existed, or without them, asks nobody new", async () => {
      for (const older of [true, false]) {
        const journal = new Map();
        const c = check({ ...live, policy: { models: { advisor: model("neon") } }, journal, adv: { outcome: "failed", reason: "quota" }, person: stop });
        await again(c);
        if (older) for (const k of ["asesor", "reservas"]) delete journal.get("cargar-politica")[k];
        edit(c, names("astra", "opus"));
        // Restarted while the advisor's step was not closed yet.
        journal.delete("advise-blockers");
        const before = c.ran.length;
        await again(c);
        expect(c.ran.slice(before)).toEqual(["advise-blockers"]);
        expect(journal.get("advise-blockers")).toMatchObject([{ ok: false }]);
      }
    });
    test("an answer already given keeps the name of who gave it", async () => {
      const journal = new Map();
      const c = check({ ...live, policy: names("astra", "opus"), journal, adv: (spec: any) => (spec.model.model === "astra" ? { outcome: "done", value: advice() } : { outcome: "failed", reason: "quota" }), person: stop });
      await again(c);
      expect(journal.get("advise-blockers")).toMatchObject([{ ok: true, asesor: "astra", sustituye: "neon" }]);
      edit(c, names("opus", "astra"));
      journal.delete("advise-blockers");
      await again(c);
      expect(journal.get("advise-blockers")).toMatchObject([{ ok: true, asesor: "astra", sustituye: "neon" }]);
    });
  });
  test("the policy takes only its two words", () => {
    for (const v of ["ask", "advisor"]) validatePolicy({ activePrConflicts: v as any });
    validatePolicy({ activePrAskPaths: ["db/**"] });
    for (const v of ["db/**", ["/abs/**"], [3]]) expect(() => validatePolicy({ activePrAskPaths: v as any })).toThrow(/activePrAskPaths/);
    for (const v of ["always", true, null]) expect(() => validatePolicy({ activePrConflicts: v as any })).toThrow(/activePrConflicts/);
  });
});

describe("a decision that came with the launch", () => {
  const previas = [{ id: "pr-conflict", prs: [198], opcion: "parallel", nota: "NOTA" }];
  const doubt = { id: "b1", pregunta: "Q?", consecuenciaSiFalla: "c", opciones: ["Sí", "No"], recomendada: "Sí", contexto: "x", hoy: "h", efectos: ["a", "b"] };
  const handoff = { ...HANDOFF, veredicto: "revisar", bloqueantes: [doubt] };
  const answer = (extra: any[] = []) => ({ value: { accion: "implementar", enviadaPor: "yo", decisiones: [{ id: "b1", pregunta: "Q?", respuesta: "No", nota: "" }, ...extra] } });

  test("nobody is asked again, no advisor runs, and it counts as the person's", async () => {
    const c = check({ prs: [pr({ isDraft: false })], policy: {}, previas });
    const out = await c.go();
    expect(c.ran).not.toContain("revision-humana");
    expect(Object.keys(c.briefs)).toEqual(["tech-lead"]);
    expect(out.revision).toMatchObject({ accion: "implementar", alLanzar: true, decisiones: [{ id: "pr-conflict", respuesta: PARALLEL, optionId: "parallel", nota: "NOTA", alLanzar: true }] });
    expect(out.revision.decisiones[0].pregunta).toContain("#198");
    expect(out.politica.hardStayClearPaths).toEqual(["src/shared.ts"]);
    const brief = buildWorkerPrompt({ task: "x", politica: out.politica, validacion: out.validacion, revision: out.revision }, { path: "/wt", branch: "b", baseBranch: "main", baseSha: "a".repeat(40) });
    expect(brief).toContain(`**${PARALLEL}** (nota: NOTA)`);
    const f = buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: out });
    expect(f.decisiones).toMatchObject([{ id: "pr-conflict", respuesta: PARALLEL, alLanzar: true }]);
    expect([f.senales.revisionHumana, f.decisionesAsesor]).toEqual([false, []]);
  });
  test("another PR nobody spoke about is asked, with the first one", async () => {
    const c = check({ prs: [pr(), pr({ number: 7 })], policy: {}, previas });
    const out = await c.go();
    expect(c.ran).toContain("revision-humana");
    expect(out.revision.alLanzar).toBeUndefined();
    // Named both: settled.
    expect((await check({ prs: [pr(), pr({ number: 7 })], policy: {}, previas: [{ ...previas[0], prs: [7, 198, 300] }] }).go()).revision.alLanzar).toBe(true);
  });
  test("the plan's own doubts are still asked, and both answers go on together", async () => {
    const c = check({ policy: {}, previas, handoff, person: answer() });
    const out = await c.go();
    expect(JSON.parse(fs.readFileSync(path.join(process.env.T3_HOME!, "factory-runs/root1/artifacts/blockers.json"), "utf8")).map((b: any) => b.id)).toEqual(["b1"]);
    expect(out.revision.decisiones.map((d: any) => [d.id, d.respuesta])).toEqual([["pr-conflict", PARALLEL], ["b1", "No"]]);
    expect([out.revision.enviadaPor, out.revision.alLanzar]).toEqual(["yo", undefined]);
    expect(buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: out }).senales.revisionHumana).toBe(true);
  });
  test("an answer to the same question given now wins", async () => {
    const wait = PR_CONFLICT_OPTIONS[0];
    const c = check({ policy: {}, previas, handoff, person: answer([{ id: "pr-conflict", pregunta: "p", respuesta: wait.label, optionId: wait.id, nota: "" }]) });
    await expect(c.go()).rejects.toThrow(/encolado/);
  });
  test("without a conflict it does nothing; stacking needs a single PR, of this repo", async () => {
    expect((await check({ prs: [], policy: {}, previas }).go()).revision).toBeNull();
    const both = { status: "conflict", conflicts: [{ number: 1 }, { number: 2 }] };
    const stack = [{ id: "pr-conflict", prs: [1, 2], opcion: "stack" }];
    expect(decidedAtLaunch(stack, both)).toEqual([]);
    expect(decidedAtLaunch(stack, { status: "conflict", conflicts: [{ number: 1, fork: false }] })).toMatchObject([{ optionId: "stack", nota: "" }]);
    // Where its branch lives is not known.
    expect(decidedAtLaunch(stack, { status: "conflict", conflicts: [{ number: 1 }] })).toEqual([]);
    expect(decidedAtLaunch(stack, { status: "conflict", conflicts: [{ number: 1, fork: true }] })).toEqual([]);
    expect(decidedAtLaunch(undefined, both)).toEqual([]);
    const c = check({ prs: [pr({ isCrossRepository: true })], policy: {}, previas: [{ ...previas[0], opcion: "stack" }] });
    await c.go();
    expect(c.ran).toContain("revision-humana");
  });
  test("a PR of this repo can be stacked on when it was said", async () => {
    const c = check({ prs: [pr({ isCrossRepository: false })], policy: {}, previas: [{ ...previas[0], opcion: "stack" }] });
    expect((await c.go()).politica.baseBranch).toBe("feat/old");
    expect(c.ran).not.toContain("revision-humana");
  });
  test("the last word about each PR counts, and two that do not agree are asked", () => {
    const both = { status: "conflict", conflicts: [{ number: 7 }, { number: 198 }] };
    const say = (prs: number[], opcion: string, nota = "") => ({ id: "pr-conflict", prs, opcion, nota });
    expect(decidedAtLaunch([say([198, 7], "parallel"), say([198], "enqueue")], both)).toEqual([]);
    expect(decidedAtLaunch([say([198, 7], "enqueue"), say([198], "parallel", "A"), say([7], "parallel", "B")], both)).toMatchObject([{ optionId: "parallel", nota: "B · A" }]);
  });
  test.each([
    ["live", { activePrConflicts: "advisor" }, { isDraft: false }],
    ["parked", { parkedPrDays: 3 }, {}],
  ])("the advisor never undoes a person's «wait» because another %s PR came up", async (_n, policy, over) => {
    const c = check({ prs: [pr(over), pr({ number: 7, ...over })], policy, previas: [{ ...previas[0], opcion: "enqueue" }] });
    await c.go();
    expect(c.ran).toContain("revision-humana");
    expect(JSON.parse(fs.readFileSync(path.join(process.env.T3_HOME!, "factory-runs/root1/artifacts/blockers.json"), "utf8"))[0].contexto).toContain(`al lanzar se decidió «${PR_CONFLICT_OPTIONS[0].label}»`);
  });
  test("with «in parallel» said for one, the advisor may settle the other, and the note still arrives", async () => {
    const prs = [pr({ isDraft: false }), pr({ number: 7, isDraft: false })];
    const out = await check({ prs, policy: { activePrConflicts: "advisor" }, previas }).go();
    expect(out.decisionesAsesor).toMatchObject([{ prs: [7] }]);
    expect(out.validacion.notas).toContain("Sobre el PR #198, dicho al lanzar: NOTA");
    const asked = check({ prs, policy: {}, previas });
    await asked.go();
    expect(asked.ran).toContain("revision-humana");
  });
  test("a wrong answer to what was already decided stops the run: it does not erase the decision", async () => {
    const bad = answer([{ id: "pr-conflict", pregunta: "p", respuesta: "error", nota: "" }]);
    await expect(check({ policy: {}, previas: [{ ...previas[0], opcion: "enqueue" }], handoff, person: bad }).go()).rejects.toThrow(/inválida para "pr-conflict"/);
  });
});

describe("a parked PR on the same files", () => {
  test("the run goes on in parallel without asking when the advisor is sure", async () => {
    const c = check();
    const out = await c.go();
    expect(c.ran).not.toContain("revision-humana");
    expect(out).toMatchObject({ accionFinal: "implementar", revision: null, decisionesAsesor: [{ id: "pr-conflict", respuesta: PARALLEL, prs: [198], explicacion: "WHY" }] });
    expect(out.validacion.bloqueantes).toEqual([]);
    // The advisor knows what it is judging, and the worker that somebody else has that file.
    expect(c.briefs["advise-blocker-1-pr-conflict"]).toContain(`borrador sin actividad desde ${ago(5).slice(0, 10)}`);
    const brief = buildWorkerPrompt({ task: "x", politica: out.politica, validacion: out.validacion, revision: null }, { path: "/wt", branch: "b", baseBranch: "main", baseSha: "a".repeat(40) });
    expect(brief).toContain("El PR #198, un borrador aparcado, también cambia src/a.ts");
    expect(brief).toContain("- NOTE");
    // Its other files are closed as any plan's, but opening one does not need a person.
    expect(out.politica.stayClearPaths).toContain("src/shared.ts");
    expect(out.politica.hardStayClearPaths).toBeUndefined();
    // Told apart from what a person decided.
    const f = buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: out });
    expect([f.decisiones, f.decisionesAsesor[0].prs, f.senales.revisionHumana]).toEqual([[], [198], false]);
  });

  test.each([
    ["without the policy", { policy: {} }],
    ["it is not a draft", { prs: [pr({ isDraft: false })] }],
    ["somebody touched it", { prs: [pr({ updatedAt: ago(1) })] }],
    ["its date is unknown", { prs: [pr({ updatedAt: null })] }],
    ["another live PR is on the same files", { prs: [pr(), pr({ number: 7, isDraft: false })] }],
    ["the advisor doubts", { adv: advice({ confianza: "media" }) }],
    ["the advisor would wait", { adv: advice({ opcionRecomendada: PR_CONFLICT_OPTIONS[0].label }) }],
    ["the advisor picked no option", { adv: advice({ opcionRecomendada: "whatever" }) }],
    ["the advisor failed", { adv: { outcome: "failed", reason: "x" } }],
    ["the Tech Lead thinks it is already done", { handoff: { ...HANDOFF, veredicto: "yaResuelto" } }],
  ])("a person is asked when %s", async (_n, over) => {
    const c = check(over);
    const out = await c.go();
    expect(c.ran).toContain("revision-humana");
    expect("decisionesAsesor" in out).toBe(false);
  });

  test("a live PR's other files still need a person to open", async () => {
    const out = await check({ prs: [pr({ isDraft: false })] }).go();
    expect(out.politica.hardStayClearPaths).toEqual(["src/shared.ts"]);
  });

  test("what an older version found is asked, as that version did, whatever the policy says now", () => {
    const old = { status: "conflict", conflicts: [{ number: 1, title: "t", branch: "b", overlappingPaths: ["a.ts"], otherPaths: [] }] };
    expect(settledByAdvisor({ veredicto: "implementar", bloqueantes: [{ id: "pr-conflict" }], conflictosPr: old, asesorias: [{ ...advice(), ok: true }] })).toBeNull();
    expect(decidedAtLaunch(undefined, old)).toEqual([]);
  });

  test("an opinion that is not the advisor's own settles nothing, whatever it says", () => {
    const own = { ...advice(), ok: true };
    const settle = (a: any) => settledByAdvisor({ veredicto: "implementar", bloqueantes: [{ id: "pr-conflict" }], conflictosPr: { status: "conflict", conflicts: [{ number: 1, parked: true }] }, asesorias: [a] });
    expect(settle(own)?.prs).toEqual([1]);
    expect([settle({ ...own, ok: false }), settle({ ...own, sustituida: true }), settle({ ...own, blockerId: "b1" })]).toEqual([null, null, null]);
  });

  test("the days are counted whole, and the policy takes a sane number", () => {
    const now = Date.parse("2026-01-10T12:00:00Z");
    const d = (updatedAt: string) => isParked({ draft: true, updatedAt }, 3, now);
    expect([d("2026-01-07T12:00:00Z"), d("2026-01-07T12:00:01Z")]).toEqual([true, false]);
    validatePolicy({ parkedPrDays: 3 });
    for (const n of [0, -1, 1.5, "3", 400]) expect(() => validatePolicy({ parkedPrDays: n as any })).toThrow(/parkedPrDays/);
  });
});
