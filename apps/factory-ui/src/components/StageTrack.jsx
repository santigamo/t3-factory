import React, { memo } from "react";
import { CircleDashed, CirclePause, ClipboardList, Clock, FlaskConical, Hammer, LoaderCircle, Undo2, X } from "lucide-react";
import { Stepper, StepperIndicator, StepperItem } from "@/components/reui/stepper";
import { cn } from "@/lib/utils";
import { fmtDuration, stageTrack } from "@/lib/runList.js";

// Read-only stage track for a list row, after ReUI's c-stepper-33 chevrons: one icon per
// station, and only the station that needs attention expands with its name.
// It uses the Stepper primitive without StepperTrigger or StepperNav, so it adds no tab
// stops, no duplicate tab ids and no <nav> per row. The visible track sits above the row's
// link overlay (so the chips keep their tooltips) and opens the run on click itself; it is
// hidden from AT and never focusable, and screen readers get the summary as text instead.

// Each station has its own icon; collapsed chips show only that, coloured by state.
const STAGE_ICON = { preflight: ClipboardList, implementation: Hammer, validation: FlaskConical };

// The open station shows its state glyph and its name.
const STATE_ICON = {
  running: LoaderCircle,
  waiting: Clock,
  paused: CirclePause,
  failed: X,
  queued: CircleDashed,
  returned: Undo2,
};

// Translucent fills so the chevrons sit on the card (and its hover) in light and dark.
const FILL = {
  done: "bg-emerald-500/15",
  running: "bg-sky-500/15",
  waiting: "bg-amber-500/25",
  paused: "bg-amber-500/15",
  failed: "bg-destructive/15",
  queued: "bg-muted-foreground/15",
  returned: "bg-amber-500/15",
  cancelled: "bg-muted-foreground/15",
  pending: "bg-muted-foreground/10",
  skipped: "bg-muted-foreground/10",
  notneeded: "bg-muted-foreground/10",
};
const TEXT = {
  done: "text-emerald-700 dark:text-emerald-400",
  running: "text-sky-700 dark:text-sky-300",
  waiting: "text-amber-800 dark:text-amber-300",
  paused: "text-amber-700 dark:text-amber-400",
  failed: "text-destructive",
  queued: "text-muted-foreground",
  returned: "text-amber-700 dark:text-amber-400",
  cancelled: "text-muted-foreground",
  pending: "text-muted-foreground/80",
  skipped: "text-muted-foreground/70",
  notneeded: "text-muted-foreground/70",
};

// A chevron cut from its box (from ReUI c-stepper-33): --notch bites into the start edge
// and --arrow points out of the end edge; the first item has no notch, the last no arrow.
const CHEVRON_CLIP =
  "[clip-path:polygon(calc(var(--notch)*0.26)_0,calc(100%_-_var(--arrow)*1.29)_0,calc(100%_-_var(--arrow)*1.04)_calc(var(--arrow)*0.07),calc(100%_-_var(--arrow)*0.86)_calc(var(--arrow)*0.25),calc(100%_-_var(--arrow)*0.14)_calc(50%_-_var(--arrow)*0.25),calc(100%_-_var(--arrow)*0.08)_50%,calc(100%_-_var(--arrow)*0.14)_calc(50%_+_var(--arrow)*0.25),calc(100%_-_var(--arrow)*0.86)_calc(100%_-_var(--arrow)*0.25),calc(100%_-_var(--arrow)*1.04)_calc(100%_-_var(--arrow)*0.07),calc(100%_-_var(--arrow)*1.29)_100%,calc(var(--notch)*0.26)_100%,calc(var(--notch)*0.13)_calc(100%_-_var(--notch)*0.07),calc(var(--notch)*0.13)_calc(100%_-_var(--notch)*0.22),calc(var(--notch)*0.86)_calc(50%_+_var(--notch)*0.25),calc(var(--notch)*0.92)_50%,calc(var(--notch)*0.86)_calc(50%_-_var(--notch)*0.25),calc(var(--notch)*0.13)_calc(var(--notch)*0.22),calc(var(--notch)*0.13)_calc(var(--notch)*0.07))]";

function StageTrack({ run, href, className }) {
  const track = stageTrack(run);
  if (!track) return null;
  const firstOpen = track.findIndex((s) => s.state !== "done");
  const current = firstOpen === -1 ? track.length + 1 : firstOpen + 1;
  const summary = track
    .map((s) => `${s.label} ${s.word}${s.durationMs != null ? ` ${fmtDuration(s.durationMs)}` : ""}`)
    .join(", ");
  const open = (e) => {
    if (!href) return;
    if (e.metaKey || e.ctrlKey) window.open(href, "_blank", "noopener");
    else window.location.hash = href.replace(/^#/, "");
  };
  // Only the middle button opens a new tab; right and side buttons keep their usual meaning.
  const openAux = (e) => {
    if (!href || e.button !== 1) return;
    e.preventDefault();
    window.open(href, "_blank", "noopener");
  };
  return (
    <>
      <span className="sr-only">Etapas: {summary}.</span>
      <div aria-hidden="true" className={cn("relative z-10 cursor-pointer", className)} onClick={open} onAuxClick={openAux}>
        <Stepper value={current} role="presentation" aria-orientation={undefined} className="w-auto">
          <div data-orientation="horizontal" className="group/stepper-nav inline-flex flex-row gap-0.5">
            {track.map((s, i) => {
              const Icon = s.expanded ? STATE_ICON[s.state] : STAGE_ICON[s.id];
              const last = i === track.length - 1;
              return (
                <StepperItem key={s.id} step={i + 1} completed={s.state === "done"} className="flex-none not-last:flex-none" data-track={s.state}>
                  <div
                    title={s.title}
                    className={cn(
                      "relative isolate inline-flex h-5 items-center gap-1 ps-1.5 pe-3 text-[11px] leading-none [--arrow:--spacing(1.5)] [--notch:--spacing(1.5)]",
                      i === 0 && "[--notch:0px]",
                      last && "pe-2 [--arrow:0px]",
                      TEXT[s.state],
                    )}
                  >
                    <div
                      className={cn(
                        "absolute inset-y-0 -start-(--notch) end-0 -z-10",
                        FILL[s.state],
                        i === 0 && "start-0 rounded-l-sm",
                        last && "rounded-r-sm",
                        CHEVRON_CLIP,
                      )}
                    />
                    <StepperIndicator className="size-3 overflow-visible rounded-none bg-transparent text-current data-[state=active]:bg-transparent data-[state=active]:text-current data-[state=completed]:bg-transparent data-[state=completed]:text-current">
                      <Icon
                        className={cn("size-3", s.expanded && s.state === "running" && "motion-safe:animate-spin")}
                        strokeWidth={s.expanded ? 2.5 : 2}
                      />
                    </StepperIndicator>
                    {s.expanded && <span className="whitespace-nowrap">{s.label}</span>}
                  </div>
                </StepperItem>
              );
            })}
          </div>
        </Stepper>
      </div>
    </>
  );
}

// Rows re-render every second while something runs (the clock) and on every poll; the track
// only depends on these fields.
const trackKey = (run) =>
  JSON.stringify([run.status, run.needsYou, run.current?.stage, run.reason, run.stages?.map((s) => [s.id, s.status, s.durationMs])]);

export default memo(StageTrack, (a, b) => a.href === b.href && a.className === b.className && trackKey(a.run) === trackKey(b.run));
