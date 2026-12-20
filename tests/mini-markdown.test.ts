import { describe, expect, test } from "bun:test";
// React lives in the UI package; the component resolves the same copy.
import { createElement } from "../apps/factory-ui/node_modules/react";
import { renderToStaticMarkup } from "../apps/factory-ui/node_modules/react-dom/server";
import { MiniMarkdown } from "../apps/factory-ui/src/lib/miniMarkdown.jsx";

const html = (text: string) => renderToStaticMarkup(createElement(MiniMarkdown, { text }));

describe("MiniMarkdown", () => {
  test("bullets, bold, code and local links render; the path stays as a hover title", () => {
    const out = html("**Sí**, mira:\n- [held.ts:35](/Users/x/held.ts:35) usa `SUM(event_count)`\n  - anidado");
    expect(out).toContain("<strong>Sí</strong>");
    expect(out).toContain('title="/Users/x/held.ts:35"');
    expect(out).toContain(">held.ts:35</span>");
    expect(out).toContain("SUM(event_count)</code>");
    expect(out).toContain("list-[circle]");
    expect(out).not.toContain("<a ");
  });

  test("only http(s) targets become links; raw HTML and javascript: stay inert text", () => {
    const out = html("<img src=x onerror=alert(1)> [clic](javascript:alert(1)) [web](https://t3.codes)");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img");
    expect(out).not.toContain('href="javascript');
    expect(out).toContain('href="https://t3.codes"');
  });
});

describe("MiniMarkdown code fences", () => {
  test("a fenced block is one <pre>, its contents are not parsed as markdown", () => {
    const out = html("Mira:\n```ts\nconst a = **b**;\n- no es lista\n```\nfin");
    expect(out).toContain("<pre");
    expect(out).toContain("const a = **b**;\n- no es lista</pre>");
    expect(out).not.toContain("<strong>b</strong>");
    expect(out).not.toContain("```");
  });
});
