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
export const PR_SECTION_MAX_CHARS = 700;
export const PR_SECTIONS_MAX_CHARS = 2600;

// `##` headings outside fenced code, in order, without trailing `#`s.
export function templateHeadings(text) {
  const out = [];
  let fence = false;
  for (const line of String(text || "").split("\n")) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    // `###` never matches: after `##` comes `#`, not a space.
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}

// The template as it is on the base branch (what the PR will target), else in the checkout.
export function readPrTemplate(projectDir, baseBranch = "main", { run = gitTry } = {}) {
  for (const rel of PR_TEMPLATE_PATHS) {
    let text = null;
    for (const ref of [`origin/${baseBranch}`, baseBranch]) {
      const res = run(projectDir, ["show", `${ref}:${rel}`], 15000);
      if (res.ok) {
        text = res.stdout;
        break;
      }
    }
    if (text === null) {
      const p = join(projectDir, rel);
      if (existsSync(p)) text = readFileSync(p, "utf8");
    }
    if (text === null) continue;
    const headings = templateHeadings(text);
    if (headings.length === 0) continue;
    return { path: rel, text: text.slice(0, PR_TEMPLATE_MAX_CHARS), headings };
  }
  return null;
}

// The PR body from the Tech Lead's sections, with the checks the factory ran under `seccionChecks`.
export function buildTemplateBody({ secciones, seccionChecks, checkLines, negative, footer }) {
  const blocks = secciones.map(({ titulo, texto }) => {
    let body = String(texto || "").trim();
    if (titulo === seccionChecks) {
      body = `${body}\n\nChecked locally by the factory:\n\n${checkLines.join("\n") || "- (no checks)"}${negative}`.trim();
    }
    return `## ${titulo}\n\n${body}`;
  });
  return [...blocks, footer].join("\n\n");
}
