import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FUERA_DE_ALCANCE_MOTIVOS as UI_MOTIVOS, buildRunTrace, stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";
import { runChips, runState, stageTrack, statusLine } from "../apps/factory-ui/src/lib/runList.js";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { buildRunsIndex } from "../workflows/factory/shared/runs-index.ts";
import { FUERA_DE_ALCANCE_MOTIVOS, MAX_PARTES, MOTIVO_IDS, formatFueraDeAlcance } from "../workflows/factory/shared/out-of-scope.ts";
import { verifyFeasibility } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildTechLeadPrompt, makeTechLeadNode } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyFicha, verifyFueraDeAlcance, verifyHandoff, verifyPr } from "../workflows/factory/stages/preflight/verify-handoff.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const ficha = { tipo: "feature", impacto: "cliente", objetivo: "Rehacer el panel de facturación", porQue: null, origen: null };
const epica = {
  motivo: "epica",
  explicacion: "Son tres cambios independientes: exportar, filtrar y avisar por correo.",
  siguientePaso: "Partirla en tres tareas y lanzarlas en orden.",
  partes: ["Exportar facturas a CSV", "Filtrar facturas por estado", "Avisar por correo de facturas vencidas"],
};
const plan = (over: any = {}) => ({
  veredicto: "fueraDeAlcance",
  riskSuggested: 1,
  allowedPaths: [],
  stayClearPaths: [],
  bloqueantes: [],
  confirmables: [],
  notas: [],
  fuentesConsultadas: [],
  ficha,
  fueraDeAlcance: epica,
  ...over,
});

describe("the Tech Lead can return a task as out of scope", () => {
  test("the prompt offers the verdict and every reason of the closed list", () => {
    const prompt = buildTechLeadPrompt("tarea");
    expect(prompt).toContain("`fueraDeAlcance`");
    for (const id of MOTIVO_IDS) expect(prompt).toContain(`\`${id}\``);
    expect(prompt).toContain("si basta con decidir, usa `revisar`");
    expect(prompt).toContain("`allowedPaths: []`, sin `pr`");
    expect(prompt).toContain("vacío `[]` solo si `yaResuelto` o `fueraDeAlcance`");
    expect(prompt).toContain("obligatoria salvo con `fueraDeAlcance`");
  });

  test("the single fix turn is told what a verdict change requires", () => {
    const node = makeTechLeadNode({ T3: { agent: (_name: string, opts: any) => opts }, schemas: { ValidacionSchema: {} }, defaultModels: {} } as any);
    const brief = (node.fix("thread", ["x"]) as any).brief;
    expect(brief).toContain("Si para corregirlos cambias de `veredicto`");
    expect(brief).toContain("`fueraDeAlcance` lleva `allowedPaths: []` y no lleva `bloqueantes` ni `pr`");
  });

  test("every broken rule is reported at once, so the one fix turn can fix them all", () => {
    const b = { id: "b1", pregunta: "¿?", consecuenciaSiFalla: "x", opciones: ["a", "b"], recomendada: "a", contexto: "c" };
    const errs = verifyFueraDeAlcance(plan({ fueraDeAlcance: undefined, bloqueantes: [b], allowedPaths: ["src/a.ts"] })).join(" | ");
    expect(errs).toMatch(/no lleva bloqueantes/);
    expect(errs).toMatch(/deja allowedPaths vacío/);
    expect(errs).toMatch(/requiere `fueraDeAlcance`/);
    expect(errs).toMatch(/con pr, allowedPaths y ficha, sin fueraDeAlcance/);
  });

  test("no plan is needed: a stray PR is ignored and the ficha is optional", () => {
    expect(verifyPr(plan({ pr: { titulo: "", resumen: "" } }), { prTitlePattern: "^feat" }).errores).toEqual([]);
    expect(verifyFicha(plan({ ficha: undefined }))).toEqual([]);
    expect(verifyFicha(plan({ ficha: { ...ficha, objetivo: " " } }))[0]).toMatch(/objetivo vacío/);
    expect(verifyFicha({ veredicto: "implementar" })[0]).toMatch(/Falta `ficha`/);
  });

  test("a well-formed out-of-scope plan passes the lint without a PR", () => {
    const res = verifyHandoff(ROOT, plan());
    expect(res.errores).toEqual([]);
    expect(res.ok).toBe(true);
    expect(verifyPr(plan()).errores).toEqual([]);
    // And a malformed one fails it (the lint runs these rules).
    const bad = verifyHandoff(ROOT, plan({ fueraDeAlcance: { ...epica, partes: [] } }));
    expect(bad.ok).toBe(false);
    expect(bad.errores.join(" ")).toMatch(/2-6 tareas/);
    // Any other verdict still needs the PR texts.
    expect(verifyPr(plan({ veredicto: "implementar" })).errores[0]).toMatch(/Falta `pr`/);
  });

  test("it must say why, what would make it doable, and split an epic", () => {
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: undefined }))[0]).toMatch(/requiere `fueraDeAlcance`/);
    expect(verifyFueraDeAlcance(plan({ veredicto: "implementar" }))[0]).toMatch(/solo va con veredicto/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, motivo: "pereza" } }))[0]).toMatch(/motivo inválido/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, explicacion: " " } }))[0]).toMatch(/explicacion vacío/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, siguientePaso: "" } }))[0]).toMatch(/siguientePaso vacío/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, explicacion: "x".repeat(361) } }))[0]).toMatch(/demasiado largo/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, siguientePaso: "x".repeat(301) } }))[0]).toMatch(/demasiado largo/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, partes: ["solo una"] } }))[0]).toMatch(/2-6 tareas/);
    const many = Array.from({ length: MAX_PARTES + 1 }, (_, i) => `parte ${i}`);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, partes: many } }))[0]).toMatch(/2-6 tareas/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, partes: ["a", " "] } }))[0]).toMatch(/partes\[1\] vacía/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, partes: ["a", "x".repeat(151)] } }))[0]).toMatch(/demasiado larga/);
    // Parts belong to an epic only; the other reasons go without them.
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { ...epica, motivo: "consulta" } }))[0]).toMatch(/solo va con motivo "epica"/);
    expect(verifyFueraDeAlcance(plan({ fueraDeAlcance: { motivo: "consulta", explicacion: "Pide medir, no cambiar.", siguientePaso: "Responderla fuera de la factory." } }))).toEqual([]);
  });

  test("blockers mean a decision is enough: that is `revisar`, not out of scope", () => {
    const b = { id: "b1", pregunta: "¿?", consecuenciaSiFalla: "x", opciones: ["a", "b"], recomendada: "a", contexto: "c" };
    expect(verifyFueraDeAlcance(plan({ bloqueantes: [b] })).join(" ")).toMatch(/usa "revisar"/);
  });

  test("an out-of-scope plan never fails the feasibility gate (it is not going to the Taller)", () => {
    const politica = { allowedPaths: [], requiresNegativeTest: true, riskReasons: ["contratos"] };
    expect(verifyFeasibility(politica, plan()).ok).toBe(true);
    expect(verifyFeasibility(politica, plan({ veredicto: "implementar" })).ok).toBe(false);
  });
});

describe("the reason reaches the supervisor", () => {
  test("the run's stop reason names the reason and why", () => {
    expect(formatFueraDeAlcance(epica)).toBe(`fuera de alcance (épica sin partir): ${epica.explicacion}`);
    expect(formatFueraDeAlcance({ motivo: "ambigua" })).toBe("fuera de alcance (petición ambigua)");
  });

  test("final.json carries it whole, and the run is not ready to merge", () => {
    const r = buildFinalReport({
      rootRunId: "r",
      estado: "stopped",
      stopStage: "preflight",
      stopReason: formatFueraDeAlcance(epica),
      preflight: { politica: { approvalRules: [] }, fueraDeAlcance: epica },
    });
    expect(r.fueraDeAlcance).toEqual(epica);
    expect(r.listoParaMerge).toBe(false);
    // No plan: no risk and no worker, whatever the policy computed.
    const withPolicy = buildFinalReport({
      rootRunId: "r",
      estado: "stopped",
      preflight: { politica: { approvalRules: [], riskLevel: 2, riskSuggested: 2, riskFloor: 2, worker: { instanceId: "w", model: "m" } }, fueraDeAlcance: epica },
    });
    expect([withPolicy.riesgo, withPolicy.riesgoSugerido, withPolicy.riesgoSuelo, withPolicy.worker]).toEqual([null, null, null, null]);
    const planned = buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: { politica: { riskLevel: 2, worker: { instanceId: "w", model: "m" } } } });
    expect([planned.riesgo, planned.worker?.model]).toEqual([2, "m"]);
    expect(buildFinalReport({ rootRunId: "r", estado: "stopped", preflight: { politica: {} } }).fueraDeAlcance).toBeNull();
  });

  test("the global index counts runs by reason", () => {
    const runsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oos-"));
    try {
      fs.mkdirSync(path.join(runsRoot, "r", "artifacts"), { recursive: true });
      fs.writeFileSync(path.join(runsRoot, "r", "artifacts", "final.json"), JSON.stringify({ iteration: 1, estado: "stopped", fueraDeAlcance: epica }));
      expect(buildRunsIndex(runsRoot)[0].fueraDeAlcance).toBe("epica");
    } finally {
      fs.rmSync(runsRoot, { recursive: true, force: true });
    }
  });

  test("the factory and the Encargo are wired for it", () => {
    const factory = fs.readFileSync(path.join(ROOT, "workflows/factory.ts"), "utf8");
    expect(factory).toContain('res.value.accionFinal === "fuera_de_alcance"');
    expect(factory).toContain("formatFueraDeAlcance(res.value.fueraDeAlcance)");
    // A stage that completed but was not accepted hands its result to the final report.
    expect(factory).toContain('value: res.outcome === "completed" ? res.value : undefined');
    const pre = fs.readFileSync(path.join(ROOT, "workflows/factory/stages/preflight/workflow.ts"), "utf8");
    const out = pre.indexOf('accionFinal: "fuera_de_alcance"');
    // Returned before PR conflicts, the advisor and the human review: nobody is asked.
    expect(out).toBeGreaterThan(pre.indexOf('"aplicar-politica"'));
    expect(out).toBeLessThan(pre.indexOf('"detectar-conflictos"'));
    expect(out).toBeLessThan(pre.indexOf("humanReview(bloqueantes,"));
    // No branch or risk recorded for a task without plan; empty parts dropped; no fake PR question.
    expect(pre).toContain("branch: devuelta ? null : politicaInicial.branch");
    expect(pre).toContain("riskLevel: devuelta ? null : politicaInicial.riskLevel");
    expect(pre).toContain('"policy.json", devuelta ? { ...politicaInicial, branch: null, riskLevel: null, worker: null } : politicaInicial');
    // The verified event too (manifest and event: two occurrences).
    expect(pre.split("riskLevel: devuelta ? null : politicaInicial.riskLevel").length - 1).toBe(2);
    expect(pre).toContain("partes.length ? { ...rest, partes } : rest");
    expect(pre).toContain('conflictosPr: { status: "clear", error: "no comprobado: fuera de alcance"');
  });
});

describe("the UI shows it in plain words", () => {
  test("same closed list as the factory", () => {
    expect(UI_MOTIVOS).toEqual(FUERA_DE_ALCANCE_MOTIVOS);
  });
  test("a returned run reads devuelto, not parado, and its Encargo is not a green done", () => {
    const reason = formatFueraDeAlcance(epica);
    const listed = { status: "stopped", reason, needsYou: false, stages: [{ id: "preflight", status: "completed", startedAt: "2026-12-20T10:00:00Z", durationMs: 1000 }] };
    expect(runState(listed)).toBe("returned");
    expect(statusLine(listed).startsWith("Devuelto · épica sin partir: Son tres cambios")).toBe(true);
    expect(statusLine({ ...listed, reason: "fuera de alcance (solo consulta)" })).toBe("Devuelto · solo consulta");
    const track = stageTrack(listed)!;
    expect(track[0]).toMatchObject({ state: "returned", expanded: true });
    // An ordinary stop is still a failure, and a real queue is still a queue.
    expect(runState({ ...listed, reason: "verify-diff falló" })).toBe("failed");
    expect(runState({ ...listed, reason: "encolado tras revisión de conflictos PR" })).toBe("queued");
    // The Tech Lead's own words may say "encolado": still returned.
    expect(runState({ ...listed, reason: "fuera de alcance (solo consulta): explicar los runs encolados" })).toBe("returned");
    // No plan, no risk chip (the policy step computed one anyway); a real stop keeps it.
    expect(runChips({ ...listed, riskLevel: 2 })).toEqual([]);
    expect(runChips({ ...listed, reason: "verify-diff falló", riskLevel: 2 })).toEqual([{ label: "Riesgo 2", tone: "warn" }]);
    // Only the Encargo can be "returned".
    const two = { ...listed, stages: [...listed.stages, { id: "implementation", status: "completed", startedAt: "2026-12-20T10:00:00Z", durationMs: 1000 }] };
    // ...and, as in the run detail, not if a later stage ran.
    expect(stageTrack(two)!.map((x: any) => x.state).slice(0, 2)).toEqual(["done", "done"]);
    const topology = JSON.parse(fs.readFileSync(path.join(ROOT, "workflows/factory/topology.json"), "utf8"));
    const st = (name: string, result: any) => ({ name, kind: "step", status: "completed", attempts: 1, startedAt: "2026-12-20T10:00:00Z", endedAt: "2026-12-20T10:00:01Z", durationMs: 1000, result });
    const trace = buildRunTrace(
      {
        status: "stopped",
        detail: reason,
        openWaits: [],
        childSteps: [st("cargar-politica", { ok: true }), st("tech-lead", { veredicto: "fueraDeAlcance", fueraDeAlcance: epica, bloqueantes: [] }), st("verificar-handoff", { ok: true, errores: [] }), st("aplicar-politica", {})],
        children: [{ workflow: "pre-check", parentWait: "preflight", status: "completed" }],
      },
      topology,
    );
    expect(trace.stages[0].status).toBe("returned");
    expect(trace.focusStepId).toBe("tech-lead");
    // Only what ran: no pending PR-conflicts step in a returned Encargo.
    expect(trace.stages[0].steps.every((s: any) => s.live)).toBe(true);
    // If a later stage ran, the Encargo did not return the task: it is done.
    const later = buildRunTrace(
      {
        status: "stopped",
        detail: reason,
        openWaits: [],
        childSteps: [st("cargar-politica", { ok: true }), st("tech-lead", { veredicto: "implementar", bloqueantes: [] }), st("prepare-worktree", { branch: "b" })],
        children: [{ workflow: "pre-check", parentWait: "preflight", status: "completed" }],
      },
      topology,
    );
    expect(later.stages[0].status).toBe("done");
    // A later stage completed under a returned reason is never "returned" itself.
    const both = buildRunTrace(
      {
        status: "stopped",
        detail: reason,
        openWaits: [],
        childSteps: [st("cargar-politica", { ok: true }), st("tech-lead", { veredicto: "implementar", bloqueantes: [] }), st("prepare-worktree", { branch: "b" }), st("implement", {})],
        children: [{ workflow: "pre-check", parentWait: "preflight", status: "completed" }, { workflow: "implementation", parentWait: "implementation", status: "completed" }],
      },
      topology,
    );
    expect(both.stages.slice(0, 2).map((x: any) => x.status)).toEqual(["done", "done"]);
    expect(fs.readFileSync(path.join(ROOT, "apps/factory-ui/src/components/RunDetail.jsx"), "utf8")).toContain('pol?.riskLevel >= 2 && state !== "returned"');
  });

  test("the Tech Lead step says which reason", () => {
    expect(stepSummary("tech-lead", { veredicto: "fueraDeAlcance", fueraDeAlcance: { motivo: "no_verificable" } }, "completed")).toBe("fuera de alcance: no verificable");
    expect(stepSummary("tech-lead", { veredicto: "yaResuelto", bloqueantes: [] }, "completed")).toBe("ya estaba resuelto");
    expect(stepSummary("tech-lead", { veredicto: "revisar", bloqueantes: [{}, {}] }, "completed")).toBe("2 dudas por decidir");
  });
});
