import React from "react";

// Just enough markdown for agent answers: bullets, **bold**, `code` and [label](target).
// Built from React elements, never innerHTML. Local file links show the label, path on hover.
const INLINE_RE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;

function inline(text, keyBase) {
  return text.split(INLINE_RE).map((part, i) => {
    const key = `${keyBase}-${i}`;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={key}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2)
      return (
        <code key={key} className="bg-muted px-1 font-mono text-[11px]">
          {part.slice(1, -1)}
        </code>
      );
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    if (link) {
      const [, label, target] = link;
      if (/^https?:\/\//.test(target))
        return (
          <a key={key} href={target} target="_blank" rel="noreferrer" className="underline underline-offset-2">
            {label}
          </a>
        );
      return (
        <span key={key} title={target} className="font-mono text-[11px] text-foreground">
          {label.replace(/^`|`$/g, "")}
        </span>
      );
    }
    return part;
  });
}

export function MiniMarkdown({ text }) {
  const blocks = [];
  let list = null;
  let fence = null;
  String(text || "")
    .split("\n")
    .forEach((raw, i) => {
      if (/^\s*```/.test(raw)) {
        if (fence) fence = null;
        else {
          fence = { type: "code", lines: [], key: i };
          blocks.push(fence);
          list = null;
        }
        return;
      }
      if (fence) {
        fence.lines.push(raw);
        return;
      }
      const bullet = /^(\s*)[-*] (.*)$/.exec(raw);
      if (bullet) {
        if (!list) {
          list = [];
          blocks.push({ type: "list", items: list });
        }
        list.push({ depth: bullet[1].length >= 2 ? 1 : 0, text: bullet[2], key: i });
        return;
      }
      list = null;
      if (raw.trim()) blocks.push({ type: "p", text: raw, key: i });
    });
  return (
    <div className="flex flex-col gap-2">
      {blocks.map((b, bi) =>
        b.type === "code" ? (
          <pre key={bi} className="overflow-x-auto bg-muted p-2 font-mono text-[11px] leading-snug">
            {b.lines.join("\n")}
          </pre>
        ) : b.type === "list" ? (
          <ul key={bi} className="flex list-disc flex-col gap-1 pl-4">
            {b.items.map((it) => (
              <li key={it.key} className={it.depth ? "ml-4 list-[circle]" : undefined}>
                {inline(it.text, it.key)}
              </li>
            ))}
          </ul>
        ) : (
          <p key={bi}>{inline(b.text, b.key)}</p>
        ),
      )}
    </div>
  );
}
