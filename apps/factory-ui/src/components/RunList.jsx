import React, { useMemo, useState } from "react";
import { Ban, ChevronDown, CircleCheck, CircleX, Clock, LoaderCircle, Plus, Search, Workflow } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  buildListModel,
  deadlineInfo,
  fmtDuration,
  routeHash,
  runChips,
  runDurationMs,
  runState,
  sectionsByDay,
  soonestDeadline,
  statusLine,
  stepLabel,
  timeOfDay,
  dayLabel,
} from "@/lib/runList.js";

const PAGE = 25;

function StateIcon({ state, className }) {
  const cls = cn("size-4 shrink-0", className);
  if (state === "running") return <LoaderCircle aria-label="En curso" className={cn(cls, "animate-spin text-sky-600 dark:text-sky-400")} />;
  if (state === "needs_you") return <Clock aria-label="Te espera" className={cn(cls, "text-amber-600 dark:text-amber-400")} />;
  if (state === "done") return <CircleCheck aria-label="Completado" className={cn(cls, "text-emerald-600 dark:text-emerald-400")} />;
  if (state === "failed") return <CircleX aria-label="Parado" className={cn(cls, "text-destructive")} />;
  return <Ban aria-label="Cancelado" className={cn(cls, "text-muted-foreground")} />;
}

function Chips({ run }) {
  return runChips(run).map((c) => (
    <Badge
      key={c.label}
      variant="outline"
      className={cn(c.tone === "warn" && "border-amber-500/50 text-amber-700 dark:text-amber-400")}
    >
      {c.label}
    </Badge>
  ));
}

function WaitingRow({ run, nowMs }) {
  const deadline = deadlineInfo(soonestDeadline(run), nowMs);
  const wait = run.waits?.[0];
  const what =
    wait?.name === "revision-humana" && wait.decisions
      ? `Revisión humana · ${wait.decisions} ${wait.decisions === 1 ? "decisión" : "decisiones"}`
      : stepLabel(wait?.name) || "Necesita tu respuesta";
  return (
    <li className="relative flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 hover:bg-muted/50">
      <StateIcon state="needs_you" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <a href={routeHash({ view: "run", runId: run.runId, step: wait?.name })} className="font-medium after:absolute after:inset-0">
          {run.title}
        </a>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono">{run.taskId || run.key}</span>
          <Chips run={run} />
          <span>{what}</span>
        </div>
      </div>
      <div className="flex w-full shrink-0 items-center justify-between gap-3 pl-7 sm:w-auto sm:pl-0">
        {deadline && (
          <span className={cn("text-xs", deadline.urgent ? "font-medium text-destructive" : "text-muted-foreground")}>
            {deadline.label}
          </span>
        )}
        <a
          href={routeHash({ view: "run", runId: run.runId, step: wait?.name })}
          className={cn(buttonVariants({ size: "sm" }), "relative z-10")}
        >
          Responder
        </a>
      </div>
    </li>
  );
}

function GroupRow({ group, total, nowMs }) {
  const [open, setOpen] = useState(false);
  const { head, attempts } = group;
  const state = runState(head);
  const line = statusLine(head);
  const others = attempts.slice(1);
  const count = Math.max(total || 0, attempts.length);
  return (
    <li className="px-4 py-3 hover:bg-muted/50">
      <div className="relative flex items-start gap-3">
        <StateIcon state={state} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <a href={routeHash({ view: "run", runId: head.runId })} className="font-medium after:absolute after:inset-0">
            {head.title}
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-mono">{head.taskId || head.key}</span>
            <Chips run={head} />
            {line && (
              <span className={cn("min-w-0 truncate", state === "failed" && "text-destructive")} title={line}>
                {line}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
          <span className="font-medium tabular-nums text-foreground">{fmtDuration(runDurationMs(head, nowMs))}</span>
          <span>{timeOfDay(head.startedAt)}</span>
        </div>
      </div>
      {count > 1 && (
        <div className="ml-7 mt-1">
          <button
            type="button"
            className="relative z-10 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            disabled={others.length === 0}
          >
            Intento {count} de {count}
            {others.length > 0 && <ChevronDown className={cn("size-3 transition-transform", open && "rotate-180")} />}
          </button>
          {open && (
            <ul className="mt-1 space-y-1 border-l pl-3">
              {others.map((r) => (
                <li key={r.runId} className="flex items-center gap-2 text-xs">
                  <StateIcon state={runState(r)} className="size-3.5" />
                  <a href={routeHash({ view: "run", runId: r.runId })} className="hover:underline">
                    {dayLabel(r.startedAt, nowMs)} {timeOfDay(r.startedAt)}
                  </a>
                  <span className="min-w-0 truncate text-muted-foreground" title={statusLine(r)}>
                    {statusLine(r)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export default function RunList({ runs, nowMs, error, loaded, onNewTask }) {
  // The tab lives in the URL (#/?tab=finished) so a view can be linked and survives reloads.
  const [tab, setTabState] = useState(() => {
    const t = new URLSearchParams(window.location.hash.split("?")[1] || "").get("tab");
    return ["active", "finished", "all"].includes(t) ? t : "active";
  });
  const setTab = (t) => {
    setTabState(t);
    window.history.replaceState(null, "", t === "active" ? "#/" : `#/?tab=${t}`);
  };
  const [query, setQuery] = useState("");
  const [showCancelled, setShowCancelled] = useState(false);
  const [limit, setLimit] = useState(PAGE);

  const model = useMemo(() => buildListModel(runs, { tab, query, showCancelled }), [runs, tab, query, showCancelled]);
  const shown = model.groups.slice(0, limit);
  const sections = tab === "active" ? [{ label: null, groups: shown }] : sectionsByDay(shown, nowMs);

  if (loaded && runs.length === 0 && !error) {
    return (
      <Empty className="border py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon"><Workflow /></EmptyMedia>
          <EmptyTitle>Todavía no hay runs</EmptyTitle>
          <EmptyDescription>Lanza una tarea para verla pasar por las etapas.</EmptyDescription>
        </EmptyHeader>
        <Button onClick={onNewTask}><Plus />Nueva tarea</Button>
      </Empty>
    );
  }

  return (
    <div className={cn("space-y-6", error && "opacity-60")}>
      {model.waiting.length > 0 && (
        <section aria-labelledby="te-esperan">
          <h2 id="te-esperan" className="mb-2 flex items-center gap-2 text-sm font-semibold">
            Te esperan
            <Badge className="bg-amber-500 text-white">{model.waiting.length}</Badge>
          </h2>
          <ul className="divide-y border border-amber-500/40 bg-card">
            {model.waiting.map((r) => (
              <WaitingRow key={r.runId} run={r} nowMs={nowMs} />
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Runs">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Tabs value={tab} onValueChange={(v) => { setTab(v); setLimit(PAGE); }}>
            <TabsList>
              <TabsTrigger value="active">En curso <span className="tabular-nums text-muted-foreground">{model.counts.active}</span></TabsTrigger>
              <TabsTrigger value="finished">Terminados <span className="tabular-nums text-muted-foreground">{model.counts.finished}</span></TabsTrigger>
              <TabsTrigger value="all">Todos <span className="tabular-nums text-muted-foreground">{model.counts.all}</span></TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="relative w-full sm:ml-auto sm:w-auto">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar por id o título"
              aria-label="Buscar runs"
              className="h-8 w-full pl-7 sm:w-56"
            />
          </div>
          <Button variant={showCancelled ? "secondary" : "ghost"} size="sm" onClick={() => setShowCancelled(!showCancelled)} aria-pressed={showCancelled}>
            {showCancelled ? "Ocultar cancelados" : "Mostrar cancelados"}
          </Button>
        </div>

        {model.groups.length === 0 ? (
          <Empty className="border py-10">
            <EmptyHeader>
              <EmptyTitle>{query ? "Nada coincide con la búsqueda" : tab === "active" ? "Nada en curso ahora mismo" : "Nada en esta vista"}</EmptyTitle>
              {tab === "active" && !query && <EmptyDescription>Lo que espera tu respuesta aparece arriba, en "Te esperan".</EmptyDescription>}
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="space-y-4">
            {sections.map((s) => (
              <div key={s.label || "all"}>
                {s.label && <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{s.label}</h3>}
                <ul className="divide-y border bg-card">
                  {s.groups.map((g) => (
                    <GroupRow key={g.key} group={g} total={g.head.taskId ? model.totalByTask.get(g.head.taskId) : 1} nowMs={nowMs} />
                  ))}
                </ul>
              </div>
            ))}
            {model.groups.length > limit && (
              <div className="flex justify-center">
                <Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE)}>
                  Ver {Math.min(PAGE, model.groups.length - limit)} más
                </Button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
