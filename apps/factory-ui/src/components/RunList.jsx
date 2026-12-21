import React, { useEffect, useMemo, useState } from "react";
import {
  Ban,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock,
  LoaderCircle,
  Plus,
  Search,
  Undo2,
  Workflow,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { reviewSummary } from "@/lib/review.js";
import StageTrack from "@/components/StageTrack.jsx";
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
  tabFromHash,
  statusLine,
  stepLabel,
  timeOfDay,
  dayLabel,
  usageLine,
} from "@/lib/runList.js";

const PAGE = 25;

export function StateIcon({ state, className }) {
  const cls = cn("size-4 shrink-0", className);
  if (state === "running") return <LoaderCircle aria-label="En curso" className={cn(cls, "animate-spin text-sky-600 dark:text-sky-400")} />;
  if (state === "needs_you") return <Clock aria-label="Te espera" className={cn(cls, "text-amber-600 dark:text-amber-400")} />;
  if (state === "done") return <CircleCheck aria-label="Completado" className={cn(cls, "text-emerald-600 dark:text-emerald-400")} />;
  if (state === "failed") return <CircleX aria-label="Parado" className={cn(cls, "text-destructive")} />;
  if (state === "paused") return <CirclePause aria-label="Pausado" className={cn(cls, "text-amber-600 dark:text-amber-400")} />;
  if (state === "queued") return <CircleDashed aria-label="Encolado" className={cn(cls, "text-muted-foreground")} />;
  if (state === "returned") return <Undo2 aria-label="Devuelto" className={cn(cls, "text-amber-600 dark:text-amber-400")} />;
  return <Ban aria-label="Cancelado" className={cn(cls, "text-muted-foreground")} />;
}

function UsageLine({ usage }) {
  const u = usageLine(usage);
  if (!u) return null;
  return (
    // Above the row's full-size link overlay (like StageTrack), or the tooltip never shows.
    <p className="relative z-10 mt-1 w-fit cursor-default font-mono text-[11px] text-muted-foreground tabular-nums" title={u.title || undefined}>
      {u.text}
    </p>
  );
}

function Chips({ run }) {
  return runChips(run).map((c) => (
    <Badge key={c.label} variant="outline" className={cn(c.tone === "warn" && "border-amber-500/50 text-amber-700 dark:text-amber-400")}>
      {c.label}
    </Badge>
  ));
}

function WaitingRow({ run, nowMs, attempt, total, showRepo }) {
  const deadline = deadlineInfo(soonestDeadline(run), nowMs);
  const wait = run.waits?.[0];
  const what =
    wait?.name === "revision-humana" && wait.decisions
      ? `${wait.decisions} ${wait.decisions === 1 ? "decisión" : "decisiones"}`
      : stepLabel(wait?.name) || "Necesita tu respuesta";
  // What you will decide, so the list is enough to triage.
  const blockers = wait?.blockers || [];
  const summary = reviewSummary(blockers, wait?.advice);
  return (
    <li className="relative flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 hover:bg-muted/50">
      <StateIcon state="needs_you" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <a href={routeHash({ view: "run", runId: run.runId, step: wait?.name })} className="font-medium after:absolute after:inset-0">
          {run.title}
        </a>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono">{run.taskId || run.key}</span>
          {showRepo && run.repo && <span>{run.repo}</span>}
          <Chips run={run} />
          <span>{what}</span>
          {summary && (
            <span className={cn(summary.tone === "warn" && "font-medium text-amber-700 dark:text-amber-400")}>{summary.label}</span>
          )}
          <span>
            {timeOfDay(run.startedAt)}
            {total > 1 ? ` · intento ${attempt} de ${total}` : ""}
          </span>
        </div>
        <UsageLine usage={run.usage} />
        {blockers[0]?.pregunta && (
          <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-foreground/80">
            {blockers[0].pregunta}
            {blockers.length > 1 && <span className="text-muted-foreground"> (y {blockers.length - 1} más)</span>}
          </p>
        )}
      </div>
      <div className="flex w-full shrink-0 items-center justify-between gap-3 pl-7 sm:w-auto sm:pl-0">
        <StageTrack run={run} href={routeHash({ view: "run", runId: run.runId, step: wait?.name })} className="hidden md:block" />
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

function GroupRow({ group, attempt, total, hiddenCancelled, nowMs, showRepo }) {
  const [open, setOpen] = useState(false);
  const { head, attempts } = group;
  const state = runState(head);
  const line = statusLine(head);
  const others = attempts.slice(1);
  const count = Math.max(total || 0, attempts.length);
  const hidden = hiddenCancelled || 0;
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
            {showRepo && head.repo && <span>{head.repo}</span>}
            <Chips run={head} />
            {line && (
              <span className={cn("min-w-0 truncate", state === "failed" && "text-destructive")} title={line}>
                {line}
              </span>
            )}
          </div>
          <UsageLine usage={head.usage} />
        </div>
        <StageTrack run={head} href={routeHash({ view: "run", runId: head.runId })} className="mt-0.5 hidden shrink-0 sm:block" />
        <div className="flex w-16 shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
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
            Intento {attempt || count} de {count}
            {hidden > 0 ? ` · ${hidden} ${hidden === 1 ? "cancelado oculto" : "cancelados ocultos"}` : ""}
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
  // The tab lives in the URL (#/?tab=finished) so a view can be linked, reloaded and navigated.
  const [urlTab, setUrlTab] = useState(() => tabFromHash(window.location.hash));
  useEffect(() => {
    const onHash = () => setUrlTab(tabFromHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const setTab = (t) => {
    setUrlTab(t);
    // replace (not replaceState) so hashchange fires and the app remembers this list view.
    window.location.replace(`#/?tab=${t}`);
    setLimit(PAGE);
  };
  const [query, setQuery] = useState("");
  const [showCancelled, setShowCancelled] = useState(false);
  const [limit, setLimit] = useState(PAGE);

  // With nothing running, open on "Todos" so what just finished or failed is in sight.
  const counts = useMemo(() => buildListModel(runs, { query, showCancelled }).counts, [runs, query, showCancelled]);
  const tab = urlTab || (counts.active > 0 ? "active" : "all");
  const model = useMemo(() => buildListModel(runs, { tab, query, showCancelled }), [runs, tab, query, showCancelled]);
  const showRepo = useMemo(() => new Set(runs.map((r) => r.repo).filter(Boolean)).size > 1, [runs]);
  const shown = model.groups.slice(0, limit);
  const sections = tab === "active" ? [{ label: null, groups: shown }] : sectionsByDay(shown, nowMs);

  if (loaded && runs.length === 0 && !error) {
    return (
      <Empty className="border py-16">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Workflow />
          </EmptyMedia>
          <EmptyTitle className="font-sans">Todavía no hay runs</EmptyTitle>
          <EmptyDescription>Lanza una tarea para verla pasar por las etapas.</EmptyDescription>
        </EmptyHeader>
        <Button onClick={onNewTask}>
          <Plus />
          Nueva tarea
        </Button>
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
              <WaitingRow
                key={r.runId}
                run={r}
                nowMs={nowMs}
                attempt={model.attemptOf.get(r.runId)}
                total={r.taskId ? model.totalByTask.get(r.taskId) : 1}
                showRepo={showRepo}
              />
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Runs">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList>
              <TabsTrigger value="active">
                En curso <span className="tabular-nums text-muted-foreground">{model.counts.active}</span>
              </TabsTrigger>
              <TabsTrigger value="finished">
                Terminados <span className="tabular-nums text-muted-foreground">{model.counts.finished}</span>
              </TabsTrigger>
              <TabsTrigger value="all">
                Todos <span className="tabular-nums text-muted-foreground">{model.counts.all}</span>
              </TabsTrigger>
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
          <Button
            variant={showCancelled ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setShowCancelled(!showCancelled)}
            aria-pressed={showCancelled}
          >
            {showCancelled ? "Ocultar cancelados" : "Mostrar cancelados"}
          </Button>
        </div>

        {model.groups.length === 0 ? (
          <Empty className="border py-10">
            <EmptyHeader>
              <EmptyTitle className="font-sans">
                {query ? "Nada coincide con la búsqueda" : tab === "active" ? "Nada en curso ahora mismo" : "Nada en esta vista"}
              </EmptyTitle>
              {tab === "active" && !query && (
                <EmptyDescription>Lo que espera tu respuesta aparece arriba, en "Te esperan".</EmptyDescription>
              )}
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="space-y-4">
            {sections.map((s) => (
              <div key={s.label || "all"}>
                {s.label && <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{s.label}</h3>}
                <ul className="divide-y border bg-card">
                  {s.groups.map((g) => (
                    <GroupRow
                      key={g.key}
                      group={g}
                      attempt={model.attemptOf.get(g.head.runId)}
                      total={model.totalByTask.get(g.key) || 1}
                      hiddenCancelled={model.hiddenCancelled.get(g.key)}
                      nowMs={nowMs}
                      showRepo={showRepo}
                    />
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
