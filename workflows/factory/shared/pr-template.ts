// The repo's pull request template, when its policy asks the factory to follow it (`prTemplate: true`).
// The Tech Lead fills every `##` section of the template, in order; draft-pr writes them as the PR body
// and adds the checks it ran under the section the Tech Lead names. Meant for private repos: the
// sections may carry decisions that the default body leaves out.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitTry } from "./git.ts";

// GitHub's own lookup places for a single default template.
export const PR_TEMPLATE_PATHS = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];
export const PR_TEMPLATE_MAX_CHARS = 4000;
// The Tech Lead's whole JSON must stay under 6800 bytes (verify-handoff): the sections get ~1.9 KB.
export const PR_SECTION_MAX_CHARS = 450;
export const PR_SECTIONS_MAX_CHARS = 1800;
export const PR_SUMMARY_MAX_CHARS = 600;

// `##` headings outside fenced code, in order, without trailing `#`s.
// Lines outside fenced code (``` or ~~~) and HTML comments, which GitHub does not render.
export function visibleLines(text) {
  const out = [];
  let fence = null;
  const src = String(text || "").replace(/<!--[\s\S]*?-->/g, "");
  for (const line of src.split("\n")) {
    const f = /^\s{0,3}(```|~~~)/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (fence === f[1]) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out;
}

// A section or a summary cannot open one of its own: it would break the body in two.
export const hasHeading = (text) => visibleLines(text).some((l) => /^ {0,3}#{1,2}\s/.test(l));

// `##` headings in order; a closing run of `#` counts only after a space (so "## C#" stays "C#").
// `###` never matches: after `##` comes `#`, not a space.
export function templateHeadings(text) {
  const out = [];
  for (const line of visibleLines(text)) {
    const m = /^ {0,3}##\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}

// The template as it is on the base branch (what the PR will target), else in the checkout.
// Every place on origin/<base> first, then on <base>, and the checkout last: a local file (another
// branch, uncommitted, or a case-insensitive disk matching another name) never hides the base's.
export function readPrTemplate(projectDir, baseBranch = "main", { run = gitTry } = {}) {
  const sources = [
    ...[`origin/${baseBranch}`, baseBranch].map((ref) => (rel) => {
      const res = run(projectDir, ["show", `${ref}:${rel}`], 15000);
      return res.ok ? res.stdout : null;
    }),
    (rel) => {
      const p = join(projectDir, rel);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    },
  ];
  for (const source of sources) {
    for (const rel of PR_TEMPLATE_PATHS) {
      const text = source(rel);
      if (text === null) continue;
      const headings = templateHeadings(text);
      if (headings.length === 0) continue;
      return { path: rel, text: text.slice(0, PR_TEMPLATE_MAX_CHARS), headings };
    }
  }
  return null;
}

// The PR body from the Tech Lead's sections, with the checks the factory ran under `seccionChecks`.
export function buildTemplateBody({ secciones, seccionChecks, checkLines, negative, tests = "", footer }) {
  const target = String(seccionChecks || "").trim();
  const blocks = secciones.map(({ titulo: raw, texto }) => {
    const titulo = String(raw || "").trim();
    let body = String(texto || "").trim();
    if (titulo === target) {
      body = `${body}\n\nChecked locally by the factory:\n\n${checkLines.join("\n") || "- (no checks)"}${negative}${tests ? `\n\n${tests}` : ""}`.trim();
    }
    return `## ${titulo}\n\n${body}`;
  });
  return [...blocks, footer].join("\n\n");
}
