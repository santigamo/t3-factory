import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FUERA_DE_ALCANCE_MOTIVOS as UI_MOTIVOS, stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";
import { buildFinalReport } from "../workflows/factory/shared/final.ts";
import { buildRunsIndex } from "../workflows/factory/shared/runs-index.ts";
import { FUERA_DE_ALCANCE_MOTIVOS, MAX_PARTES, MOTIVO_IDS, formatFueraDeAlcance } from "../workflows/factory/shared/out-of-scope.ts";
import { verifyFeasibility } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildTechLeadPrompt } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyFueraDeAlcance, verifyHandoff, verifyPr } from "../workflows/factory/stages/preflight/verify-handoff.ts";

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
    expect(out).toBeLessThan(pre.indexOf("humanReview(bloqueantes)"));
  });
});

describe("the UI shows it in plain words", () => {
  test("same closed list as the factory", () => {
    expect(UI_MOTIVOS).toEqual(FUERA_DE_ALCANCE_MOTIVOS);
  });
  test("the Tech Lead step says which reason", () => {
    expect(stepSummary("tech-lead", { veredicto: "fueraDeAlcance", fueraDeAlcance: { motivo: "no_verificable" } }, "completed")).toBe("fuera de alcance: no verificable");
    expect(stepSummary("tech-lead", { veredicto: "yaResuelto", bloqueantes: [] }, "completed")).toBe("ya resuelto");
    expect(stepSummary("tech-lead", { veredicto: "revisar", bloqueantes: [{}, {}] }, "completed")).toBe("revisar, 2 bloqueantes");
  });
});
