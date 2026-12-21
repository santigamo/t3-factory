import { describe, expect, test } from "bun:test";
import { validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { prSection } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyPr } from "../workflows/factory/stages/preflight/verify-handoff.ts";
import { findStep } from "../apps/factory-ui/src/lib/format.js";
import { runLevelArtifacts, stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";
import { statusLine, stepLabel } from "../apps/factory-ui/src/lib/runList.js";

const CONVENTIONAL = "^(feat|fix|docs|refactor|chore|test|ci|build|perf|style|revert)\\([a-z0-9-]+\\)!?: \\S.*$";
const v = (pr: any, over: any = {}) => ({ veredicto: "implementar", pr, ...over });

describe("PR title and summary from the Tech Lead", () => {
  test("required to open a PR, not for an already-solved task or a repo without forge", () => {
    expect(verifyPr(v(undefined)).errores).toEqual(["Falta `pr` (titulo y resumen del PR que se abrirá)."]);
    expect(verifyPr(v(undefined, { veredicto: "yaResuelto" })).errores).toEqual([]);
    // Without a forge the texts still become the local commit, and are checked the same way.
    expect(verifyPr(v(undefined), { forge: "none" }).errores).toHaveLength(1);
    expect(verifyPr(v({ titulo: "fix: /Users/alice/x", resumen: "r" }, { veredicto: "yaResuelto" })).errores[0]).toMatch(/no es publicable/);
  });
  test("follows the repo's title pattern when it has one", () => {
    const policy = { prTitlePattern: CONVENTIONAL };
    expect(verifyPr(v({ titulo: "feat(gateway): alert when a number drops", resumen: "Adds an alert." }), policy).errores).toEqual([]);
    expect(verifyPr(v({ titulo: "Alert when a number drops", resumen: "Adds an alert." }), policy).errores[0]).toMatch(/no sigue la convención/);
  });
  test("a long title is a warning, a very long or multi-line one an error", () => {
    const long = "feat(x): " + "a".repeat(70);
    expect(verifyPr(v({ titulo: long, resumen: "r" })).avisos[0]).toMatch(/72/);
    expect(verifyPr(v({ titulo: long, resumen: "r" })).errores).toEqual([]);
    expect(verifyPr(v({ titulo: "a".repeat(101), resumen: "r" })).errores[0]).toMatch(/demasiado largo/);
    expect(verifyPr(v({ titulo: "a\nb", resumen: "r" })).errores[0]).toMatch(/una sola línea/);
  });
  test("texts that would leak are sent back before anything is published", () => {
    const res = verifyPr(v({ titulo: "fix(x): y", resumen: "Reproduced in /Users/alice/repo/app." }));
    expect(res.errores[0]).toMatch(/no es publicable: ruta local/);
  });
  test("the prompt passes the repo's pattern, and asks for public-safe texts", () => {
    expect(prSection({ prTitlePattern: CONVENTIONAL })).toContain(CONVENTIONAL);
    expect(prSection({})).toContain("Aptos para público");
    expect(prSection({ forge: "none" })).toContain("commit local");
  });
  test("policy keys are validated", () => {
    expect(() => validatePolicy({ prTitlePattern: "(" })).toThrow(/prTitlePattern/);
    expect(() => validatePolicy({ ciTimeout: "45m" })).toThrow(/ciTimeout/);
    expect(() => validatePolicy({ ciRequiredChecks: [""] })).toThrow(/ciRequiredChecks/);
    expect(() => validatePolicy({ prTitlePattern: CONVENTIONAL, ciTimeout: "45 minutes", ciRequiredChecks: ["tests"] })).not.toThrow();
  });
});

describe("UI: draft PR and CI", () => {
  const step = (name: string, status: string, result: any = null, t = "2026-12-21T10:00:00Z", e: string | null = "2026-12-21T10:01:00Z") => ({ name, status, result, startedAt: t, endedAt: e });

  test("the CI rounds show as one step: running while a round is open, then the last reading", () => {
    const run: any = { steps: [step("wait-ci", "completed"), step("ci-result", "completed", { verdict: "pending" }), step("ci-pausa", "completed"), step("wait-ci-2", "running", null, "2026-12-21T10:03:00Z", null)] };
    expect(findStep(run, "wait-ci").status).toBe("running");
    run.steps[3] = step("wait-ci-2", "completed", null, "2026-12-21T10:03:00Z", "2026-12-21T10:09:00Z");
    run.steps.push(step("ci-result-2", "completed", { verdict: "failing", failing: [{ name: "tests" }] }, "2026-12-21T10:09:00Z", "2026-12-21T10:09:01Z"));
    const s = findStep(run, "wait-ci");
    expect(s.status).toBe("failed");
    expect(s.attempts).toBe(1);
    expect(s.durationMs).toBe(9 * 60 * 1000 + 1000);
    expect(stepSummary("wait-ci", s.result, "failed")).toBe("CI en rojo: tests");
    expect(stepSummary("wait-ci", null, "running")).toBe("esperando a la CI");
    expect(findStep({ steps: [] }, "wait-ci")).toBeNull();
  });
  test("a CI wait that ended without a good reading is never shown green", () => {
    const run: any = { steps: [step("wait-ci", "completed"), step("ci-result", "completed", { verdict: "pending" }), step("ci-pausa", "cancelled")] };
    expect(findStep(run, "wait-ci").status).toBe("cancelled");
    run.steps[2] = step("ci-pausa", "completed");
    expect(findStep(run, "wait-ci").status).toBe("stopped");
    run.steps.push(step("ci-result-2", "completed", { verdict: "none" }));
    expect(findStep(run, "wait-ci").status).toBe("completed");
  });
  test("the run's final report is offered, newest iteration first", () => {
    const arts = ["artifacts/final.json", "artifacts/iter-2/final.json", "manifest.json", "artifacts/pr.json"].map((p) => ({ path: p }));
    expect(runLevelArtifacts(arts)).toEqual(["artifacts/iter-2/final.json", "manifest.json"]);
  });
  test("draft-pr says which PR, or why nothing was published", () => {
    expect(stepSummary("draft-pr", { ok: true, publish: { prNumber: 12 } }, "completed")).toBe("PR #12 en borrador");
    expect(stepSummary("draft-pr", { ok: false, error: "fichero .env en .env" }, "failed")).toBe("fichero .env en .env");
  });
  test("the list names the CI rounds and the new end states", () => {
    expect(stepLabel("ci-pausa-3")).toBe("CI");
    expect(stepLabel("draft-pr")).toBe("PR en borrador");
    const done = (estado: string) => statusLine({ status: "completed", outcome: { estado, changedFiles: 2, prNumber: 9 } } as any);
    expect(done("ci_passed")).toBe("PR #9 en borrador · CI en verde · 2 archivos");
    expect(done("pr_ready")).toBe("PR #9 en borrador · sin CI · 2 archivos");
    expect(done("committed_local")).toBe("Commit local, sin PR · 2 archivos");
  });
});
