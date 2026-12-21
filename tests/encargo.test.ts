import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createElement } from "../apps/factory-ui/node_modules/react";
import { renderToStaticMarkup } from "../apps/factory-ui/node_modules/react-dom/server";
import { ENCARGO_PREVIEW_CHARS, ENCARGO_PREVIEW_LINES, extractEncargo } from "../apps/factory-ui/src/lib/format.js";
import { MiniMarkdown } from "../apps/factory-ui/src/lib/miniMarkdown.jsx";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const brief = ["# Regla de pureza del motor", "", "Qué y por qué: el motor no importa nada de fuera.", "Origen: diseño §14", "Criterios:", "- prueba negativa por vía", "- import relativo pasa", "Alcance: tools/checks"].join("\n");

describe("extractEncargo: the brief as it was sent", () => {
  test("no task, no block", () => {
    expect(extractEncargo({ input: {} })).toBeNull();
    expect(extractEncargo({ input: { task: "   " } })).toBeNull();
  });

  test("keeps the whole text and previews the first non-empty lines without heading marks", () => {
    const enc = extractEncargo({ input: { task: `\n${brief}\n` } });
    expect(enc.text).toBe(brief);
    expect(enc.preview.split("\n")).toHaveLength(ENCARGO_PREVIEW_LINES);
    expect(enc.preview.startsWith("Regla de pureza del motor\nQué y por qué")).toBe(true);
    expect(enc.cut).toBe(true);
    expect(enc.lineCount).toBe(8);
  });

  test("a short brief is not cut", () => {
    const enc = extractEncargo({ input: { task: "Arregla el título\n\nEn la cabecera." } });
    expect(enc.cut).toBe(false);
    expect(enc.preview).toBe("Arregla el título\nEn la cabecera.");
  });

  test("a long single line is cut at the character limit", () => {
    const enc = extractEncargo({ input: { task: "x".repeat(ENCARGO_PREVIEW_CHARS + 50) } });
    expect(enc.preview).toHaveLength(ENCARGO_PREVIEW_CHARS + 1);
    expect(enc.preview.endsWith("…")).toBe(true);
    expect(enc.cut).toBe(true);
  });

  test("a short brief that ends in an ellipsis is not taken as cut", () => {
    expect(extractEncargo({ input: { task: "Revisa esto…" } }).cut).toBe(false);
  });

  test("a long launchedBy is capped", () => {
    expect(extractEncargo({ input: { task: "a", launchedBy: "x".repeat(200) } }).launchedBy).toHaveLength(80);
  });

  test("launchedBy is shown only when it is a non-empty string", () => {
    expect(extractEncargo({ input: { task: "a", launchedBy: "  supervisor " } }).launchedBy).toBe("supervisor");
    expect(extractEncargo({ input: { task: "a", launchedBy: "" } }).launchedBy).toBeNull();
    expect(extractEncargo({ input: { task: "a", launchedBy: 3 } }).launchedBy).toBeNull();
  });
});

describe("the run detail shows the brief before the Tech Lead's reading", () => {
  test("Encargo renders above Ficha, and the Ficha no longer hides a copy of the task", () => {
    const src = read("apps/factory-ui/src/components/RunDetail.jsx");
    expect(src.indexOf("<Encargo key={run.runId} run={run} />")).toBeGreaterThan(0);
    expect(src.indexOf("<Encargo key={run.runId} run={run} />")).toBeLessThan(src.indexOf("<Ficha run={run} />"));
    const ficha = src.slice(src.indexOf("function Ficha("), src.indexOf("function StepLine("));
    expect(ficha).not.toContain("input?.task");
    // Encargo does not wait for the ficha: its only guard is having a task.
    const encargo = src.slice(src.indexOf("function Encargo("), src.indexOf("function Ficha("));
    expect(encargo).toContain("if (!enc) return null;");
    expect(encargo).not.toContain("extractFicha");
    // Nothing clips the preview behind the button's back, and the format toggle is not part of the
    // dialog's accessible description.
    expect(encargo).not.toContain("line-clamp");
    expect(encargo).toContain("{enc.cut && (");
    const desc = encargo.slice(encargo.indexOf("<SheetDescription>"), encargo.indexOf("</SheetDescription>"));
    expect(desc).not.toContain("<button");
    expect(desc).not.toContain("<Button");
  });

  test("UI launches say who launched them, and the payload accepts it", () => {
    expect(read("apps/factory-ui/server.py")).toContain('"launchedBy": "UI de la factory"');
    expect(read("workflows/factory/shared/schemas.ts")).toContain("launchedBy: Schema.optional(Schema.String)");
  });
});

describe("MiniMarkdown for briefs", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(MiniMarkdown, { text }));

  test("headings render as bold lines without their marks", () => {
    const out = html("# Título\n## Criterios\ntexto");
    expect(out).toContain('<p class="pt-1 font-semibold text-foreground">Título</p>');
    expect(out).toContain(">Criterios</p>");
    expect(out).not.toContain("#");
  });

  test("numbered items make an ordered list, separate from a bullet list", () => {
    const out = html("1. uno\n2. dos\n- viñeta");
    expect(out).toContain('<ol class="flex flex-col gap-1 pl-4 list-decimal"><li>uno</li><li>dos</li></ol>');
    expect(out).toContain('<ul class="flex flex-col gap-1 pl-4 list-disc"><li>viñeta</li></ul>');
  });

  test("a numbered list split by a blank line or a nested bullet keeps its numbers", () => {
    const out = html("1. uno\n\n2. dos\n  - detalle\n3) tres");
    expect(out).toContain('<ol class="flex flex-col gap-1 pl-4 list-decimal"><li>uno</li></ol>');
    expect(out).toContain('<ol class="flex flex-col gap-1 pl-4 list-decimal" start="2"><li>dos</li></ol>');
    expect(out).toContain('start="3"><li>tres</li></ol>');
  });

  test("a # inside a fenced block stays code", () => {
    const out = html("```\n# no es título\n```");
    expect(out).toContain("# no es título</pre>");
    expect(out).not.toContain("font-semibold");
  });
});
