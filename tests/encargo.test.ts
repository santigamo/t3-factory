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

  test("launchedBy is shown only when it is a non-empty string", () => {
    expect(extractEncargo({ input: { task: "a", launchedBy: "  supervisor " } }).launchedBy).toBe("supervisor");
    expect(extractEncargo({ input: { task: "a", launchedBy: "" } }).launchedBy).toBeNull();
    expect(extractEncargo({ input: { task: "a", launchedBy: 3 } }).launchedBy).toBeNull();
  });
});

describe("the run detail shows the brief before the Tech Lead's reading", () => {
  test("Encargo renders above Ficha, and the Ficha no longer hides a copy of the task", () => {
    const src = read("apps/factory-ui/src/components/RunDetail.jsx");
    expect(src.indexOf("<Encargo run={run} />")).toBeGreaterThan(0);
    expect(src.indexOf("<Encargo run={run} />")).toBeLessThan(src.indexOf("<Ficha run={run} />"));
    const ficha = src.slice(src.indexOf("function Ficha("), src.indexOf("function StepLine("));
    expect(ficha).not.toContain("input?.task");
    // Encargo does not wait for the ficha: its only guard is having a task.
    const encargo = src.slice(src.indexOf("function Encargo("), src.indexOf("function Ficha("));
    expect(encargo).toContain("if (!enc) return null;");
    expect(encargo).not.toContain("extractFicha");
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
});
