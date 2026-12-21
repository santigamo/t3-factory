import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTemplateBody, PR_SECTION_MAX_CHARS, readPrTemplate, templateHeadings } from "../workflows/factory/shared/pr-template.ts";
import { validatePolicy } from "../workflows/factory/stages/preflight/apply-policy.ts";
import { buildTechLeadPrompt } from "../workflows/factory/stages/preflight/tech-lead.ts";
import { verifyPr } from "../workflows/factory/stages/preflight/verify-handoff.ts";
import { buildPrBody } from "../workflows/factory/stages/validation/publish.ts";
import { stepSummary } from "../apps/factory-ui/src/lib/runDetail.js";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const TEMPLATE = "## Risk\n\n**Business:** what a client would see.\n\n**Data:** which tables.\n\n## Decision\n\nWhat is decided.\n\n## Scope\n\n## Validation\n\n## Rollback\n";
const HEADINGS = ["Risk", "Decision", "Scope", "Validation", "Rollback"];
const spec = { path: ".github/pull_request_template.md", text: TEMPLATE, headings: HEADINGS };
const secciones = HEADINGS.map((h) => ({ titulo: h, texto: `${h} text.` }));
const validacion = (pr: object) => ({ veredicto: "implementar", pr: { titulo: "feat(checks): engine purity rule", resumen: "Adds the rule.", ...pr } });

describe("templateHeadings", () => {
  test("level-2 headings in order, outside code fences, without ### or trailing #", () => {
    expect(templateHeadings("# Title\n## Risk ##\n### Sub\n```\n## not a heading\n```\n## Scope")).toEqual(["Risk", "Scope"]);
  });
});

describe("readPrTemplate", () => {
  test("reads the base branch's template first, then the checkout", () => {
    const calls: string[] = [];
    const run = (_cwd: string, args: string[]) => {
      calls.push(args[1]);
      return args[1] === "origin/staging:.github/pull_request_template.md" ? { ok: true, stdout: TEMPLATE } : { ok: false };
    };
    const got = readPrTemplate("/nowhere", "staging", { run });
    expect(got?.path).toBe(".github/pull_request_template.md");
    expect(got?.headings).toEqual(HEADINGS);
    expect(calls[0]).toBe("origin/staging:.github/pull_request_template.md");
  });

  test("falls back to the file in the checkout, and to null without headings or file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prtpl-"));
    const none = () => ({ ok: false });
    expect(readPrTemplate(dir, "main", { run: none })).toBeNull();
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "docs/pull_request_template.md"), "no headings here");
    expect(readPrTemplate(dir, "main", { run: none })).toBeNull();
    fs.writeFileSync(path.join(dir, "pull_request_template.md"), "## Why\n## How\n");
    expect(readPrTemplate(dir, "main", { run: none })).toEqual({ path: "pull_request_template.md", text: "## Why\n## How\n", headings: ["Why", "How"] });
  });
});

describe("policy prTemplate", () => {
  test("only a boolean", () => {
    expect(() => validatePolicy({ baseBranch: "main", defaultChecks: ["pnpm run check"], prTemplate: true }, "t")).not.toThrow();
    expect(() => validatePolicy({ baseBranch: "main", defaultChecks: ["pnpm run check"], prTemplate: "yes" }, "t")).toThrow("prTemplate");
  });
});

describe("the Tech Lead fills the template", () => {
  test("the prompt carries the template, its headings and seccionChecks, and drops the public-repo rule", () => {
    const p = buildTechLeadPrompt("task", [], { prTemplateSpec: spec });
    expect(p).toContain('"Risk", "Decision", "Scope", "Validation", "Rollback"');
    expect(p).toContain("`seccionChecks`");
    expect(p).toContain(`PLANTILLA DEL PR:\n${TEMPLATE.trim()}`);
    expect(p).not.toContain("Aptos para público");
    expect(buildTechLeadPrompt("task", [], {})).toContain("Aptos para público");
  });
});

describe("verifyPr with a template", () => {
  const policy = { prTemplateSpec: spec };
  test("all sections in order with seccionChecks pass", () => {
    expect(verifyPr(validacion({ secciones, seccionChecks: "Validation" }), policy).errores).toEqual([]);
  });

  test("missing, reordered, empty, too long, with headings or a wrong seccionChecks fail", () => {
    expect(verifyPr(validacion({}), policy).errores[0]).toContain("Falta `pr.secciones`");
    expect(verifyPr(validacion({ secciones: [...secciones].reverse(), seccionChecks: "Validation" }), policy).errores.join()).toContain("no sigue la plantilla");
    const empty = secciones.map((s, i) => (i === 1 ? { ...s, texto: " " } : s));
    expect(verifyPr(validacion({ secciones: empty, seccionChecks: "Validation" }), policy).errores.join()).toContain('"Decision": texto vacío');
    const long = secciones.map((s, i) => (i === 0 ? { ...s, texto: "x".repeat(PR_SECTION_MAX_CHARS + 101) } : s));
    expect(verifyPr(validacion({ secciones: long, seccionChecks: "Validation" }), policy).errores.join()).toContain('"Risk": demasiado largo');
    const nested = secciones.map((s, i) => (i === 2 ? { ...s, texto: "ok\n## Extra" } : s));
    expect(verifyPr(validacion({ secciones: nested, seccionChecks: "Validation" }), policy).errores.join()).toContain("encabezados");
    expect(verifyPr(validacion({ secciones, seccionChecks: "Tests" }), policy).errores.join()).toContain("seccionChecks");
  });

  test("a section with a secret or a local path is not publishable", () => {
    const leaky = secciones.map((s, i) => (i === 4 ? { ...s, texto: "Restore from /Users/santi/backup.sql" } : s));
    expect(verifyPr(validacion({ secciones: leaky, seccionChecks: "Validation" }), policy).errores.join()).toContain("no es publicable");
  });

  test("without a template, sections are not asked for", () => {
    expect(verifyPr(validacion({}), {}).errores).toEqual([]);
  });
});

describe("the PR body", () => {
  const base = { summary: "Adds the rule.", changedPaths: ["a.ts"], checks: { results: [{ ok: true, command: "pnpm run check:fast", durationMs: 2000 }] }, negativeTestStatus: "present", riskLevel: 2, rootRunId: "r1", iteration: 1 };

  test("follows the template: its sections, the checks under seccionChecks, no invented headings", () => {
    const body = buildPrBody({ ...base, secciones, seccionChecks: "Validation" });
    expect(body.match(/^## .+$/gm)).toEqual(HEADINGS.map((h) => `## ${h}`));
    expect(body).toContain("## Validation\n\nValidation text.\n\nChecked locally by the factory:\n\n- ✅ `pnpm run check:fast` (2 s)\n\nIncludes a negative test.\n\n## Rollback");
    expect(body.endsWith("---\nOpened as a draft by the factory · risk 2 · run `r1`")).toBe(true);
    expect(body).not.toContain("## Files");
  });

  test("without sections, the default body", () => {
    const body = buildPrBody(base);
    expect(body).toContain("## Files (1)");
    expect(body).toContain("## Checked locally");
  });

  test("buildTemplateBody leaves the other sections untouched", () => {
    const body = buildTemplateBody({ secciones: secciones.slice(0, 2), seccionChecks: "Decision", checkLines: [], negative: "", footer: "f" });
    expect(body).toBe("## Risk\n\nRisk text.\n\n## Decision\n\nDecision text.\n\nChecked locally by the factory:\n\n- (no checks)\n\nf");
  });
});

describe("wiring", () => {
  test("the template step only runs when the policy asks and the repo has a forge, and feeds the Tech Lead and the lint", () => {
    const wf = read("workflows/factory/stages/preflight/workflow.ts");
    expect(wf).toContain('if (repoPolicy.prTemplate === true && loadedPolicy.forge !== "none") {');
    expect(wf.indexOf('"leer-plantilla-pr"')).toBeLessThan(wf.indexOf("techLead.run(payload, repoPolicy)"));
    expect(wf).toContain("repoPolicy = { ...repoPolicy, prTemplateSpec: spec }");
  });

  test("the sections survive every schema the PR texts go through", () => {
    expect(read("workflows/factory/stages/preflight/schemas.ts").match(/pr: Schema\.optional\(shared\.PrTextSchema\)/g)).toHaveLength(2);
    expect(read("workflows/factory/stages/validation/schemas.ts")).toContain("pr: Schema.optional(shared.PrTextSchema)");
    expect(read("workflows/factory/stages/validation/workflow.ts")).toContain("secciones: prText.secciones || null,");
  });

  test("the UI says which template was read, or that there was none", () => {
    expect(stepSummary("leer-plantilla-pr", spec, "completed")).toBe(".github/pull_request_template.md · 5 secciones");
    expect(stepSummary("leer-plantilla-pr", null, "completed")).toBe("el repo no tiene plantilla: formato propio");
  });
});
