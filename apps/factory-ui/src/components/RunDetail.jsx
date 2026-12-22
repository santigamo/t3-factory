import React, { Suspense, lazy, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Ban,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CirclePause,
  CircleX,
  Clock,
  LoaderCircle,
  Undo2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { MiniMarkdown } from "@/lib/miniMarkdown.jsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { cn } from "@/lib/utils";
import {
  BEAD_TYPE_LABEL,
  IMPACTO_LABEL,
  TIPO_LABEL,
  cleanTitle,
  extractBeadMeta,
  extractEncargo,
  effectiveStatus,
  extractFicha,
  extractPolitica,
  extractTaskId,
  liveElapsedMs,
  stopReason,
} from "@/lib/format.js";
import { fmtCost } from "@/lib/cost.js";
import { fmtDuration, runState, shortReason, stepGroup, stepLabel, timeOfDay } from "@/lib/runList.js";
import {
  STAGE_STATUS_WORD,
  artifactLabel,
  buildRunTrace,
  displaySteps,
  earlierPasses,
  isRunActive,
  modelLabel,
  runLevelArtifacts,
  runStats,
  stageElapsedMs,
  stepElapsedMs,
  stepOutcome,
  reworkOf,
  leftBehind,
  reworkReason,
} from "@/lib/runDetail.js";
import { StateIcon } from "./RunList.jsx";
import { costNote, RunStats, usePrices } from "./Stats.jsx";
import StepBody, { ArtifactSheet } from "./StepBody.jsx";

// The graph (and React Flow) only loads when its tab is opened.
const WorkflowGraph = lazy(() => import("./WorkflowGraph.jsx"));

const RUN_STATE_WORD = {
  needs_you: "Te espera",
  running: "En curso",
  paused: "Pausado",
  done: "Completado",
  queued: "Encolado",
  returned: "Devuelto",
  failed: "Parado",
  cancelled: "Cancelado",
};

function StatusGlyph({ status }) {
  if (status === "completed" || status === "done") return <CircleCheck className="text-emerald-600 dark:text-emerald-400" />;
  if (status === "running") return <LoaderCircle className="text-sky-600 motion-safe:animate-spin dark:text-sky-400" />;
  if (status === "waiting") return <Clock className="text-amber-600 dark:text-amber-400" />;
  if (status === "paused") return <CirclePause className="text-amber-600 dark:text-amber-400" />;
  if (status === "failed") return <CircleX />;
  if (status === "returned") return <Undo2 className="text-amber-600 dark:text-amber-400" />;
  if (status === "cancelled") return <Ban />;
  if (status === "skipped" || status === "notneeded") return <CircleMinus />;
  return <CircleDashed />;
}

function traceStatus(status) {
  if (status === "failed") return "error";
  if (status === "running") return "running";
  if (["pending", "skipped", "notneeded", "cancelled", "queued"].includes(status)) return "pending";
  return undefined;
}

function summaryState(run) {
  return runState({ needsYou: Boolean(run.openWaits?.length), status: effectiveStatus(run), reason: run.detail });
}

// What was asked, as sent, from second 0: the first lines in place, the whole brief in the side panel.
function Encargo({ run }) {
  const enc = extractEncargo(run);
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  if (!enc) return null;
  const meta = [enc.launchedBy ? `Lanzado por ${enc.launchedBy}` : null, run.startedAt ? timeOfDay(run.startedAt) : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <section className="flex flex-col gap-1.5 border-l-2 pl-3" aria-label="Encargo">
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Encargo</span>
        {enc.launchedBy && (
          <>
            <span aria-hidden="true">·</span>
            <span>Lanzado por {enc.launchedBy}</span>
          </>
        )}
      </div>
      {/* The preview is already bounded (6 lines, 600 characters): shown whole, never clipped by CSS. */}
      <p className="text-[13px] leading-relaxed whitespace-pre-line text-foreground/90">{enc.preview}</p>
      {enc.cut && (
        <Button variant="ghost" size="xs" className="-ml-2 w-fit text-muted-foreground" onClick={() => setOpen(true)}>
          Ver el encargo entero
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-3xl data-[side=right]:sm:max-w-3xl">
          <SheetHeader className="border-b">
            <SheetTitle>Encargo</SheetTitle>
            <SheetDescription>
              {meta ? `${meta} · ` : ""}
              {enc.lineCount} {enc.lineCount === 1 ? "línea" : "líneas"}
            </SheetDescription>
            <Button variant="ghost" size="xs" className="-ml-2 w-fit text-muted-foreground" onClick={() => setRaw((r) => !r)}>
              {raw ? "Ver con formato" : "Ver el texto tal cual"}
            </Button>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-auto p-4 text-[13px] leading-relaxed">
            {raw ? (
              <pre className="font-mono text-[11px] leading-snug whitespace-pre-wrap">{enc.text}</pre>
            ) : (
              <MiniMarkdown text={enc.text} />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}

// The Tech Lead's reading of the task: objective first; why, origin and tracker facts on demand.
function Ficha({ run }) {
  const ficha = extractFicha(run);
  const meta = extractBeadMeta(run);
  const [open, setOpen] = useState(false);
  const hasMore = Boolean(ficha?.porQue || ficha?.origen || meta);
  if (!ficha && !meta) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-1.5">
      {ficha ? (
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          <span className="text-foreground">Según el Tech Lead:</span> {ficha.objetivo}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">El Tech Lead escribe el objetivo al terminar su revisión.</p>
      )}
      {hasMore && (
        <CollapsibleTrigger className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden="true" />
          {open ? "Menos contexto" : "Por qué y de dónde viene"}
        </CollapsibleTrigger>
      )}
      <CollapsibleContent>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-l pl-3 text-xs">
          {ficha && (
            <>
              <dt className="text-muted-foreground">Por qué</dt>
              <dd>{ficha.porQue || <span className="text-muted-foreground">No lo dice la tarea</span>}</dd>
              <dt className="text-muted-foreground">Origen</dt>
              <dd>{ficha.origen || <span className="text-muted-foreground">No lo dice la tarea</span>}</dd>
              <dt className="text-muted-foreground">Impacto</dt>
              <dd>{IMPACTO_LABEL[ficha.impacto] || ficha.impacto}</dd>
            </>
          )}
          {meta && (
            <>
              <dt className="text-muted-foreground">Bead</dt>
              <dd>
                {[
                  BEAD_TYPE_LABEL[meta.issueType] || meta.issueType,
                  meta.priority != null ? `P${meta.priority}` : null,
                  ...(meta.labels || []),
                  meta.hasAcceptanceCriteria ? "con criterios de aceptación" : "sin criterios de aceptación",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </dd>
              {meta.parent && (
                <>
                  <dt className="text-muted-foreground">Épica</dt>
                  <dd>
                    <span className="font-mono">{meta.parent.id}</span> {meta.parent.title}
                  </dd>
                </>
              )}
            </>
          )}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}

const OUTCOME_TONE = { failed: "text-destructive", waiting: "text-amber-700 dark:text-amber-400" };

// A name, what came out, and what it took. `right`: facts, the empty ones left out.
function Line({ status, name, outcome, right, open, className }) {
  const facts = right.filter(Boolean).join(" · ");
  return (
    <TraceLine status={traceStatus(status)} className={cn("w-full items-baseline max-sm:flex-wrap", className)}>
      <TraceIcon className="self-center max-sm:mt-1 max-sm:self-start">
        <StatusGlyph status={status} />
      </TraceIcon>
      <TraceTitle className="max-sm:min-w-0 max-sm:flex-1 max-sm:whitespace-normal">
        {name}
        <span className="sr-only"> {STAGE_STATUS_WORD[status === "completed" ? "done" : status]}</span>
        {outcome && <span className={OUTCOME_TONE[status]}> · {outcome}</span>}
      </TraceTitle>
      {open !== undefined && <ChevronRight className={cn("size-3.5 shrink-0 self-center transition-transform", open && "rotate-90")} aria-hidden="true" />}
      {facts && <TraceDescription className="ml-auto pl-3 max-sm:w-full max-sm:pl-5.5">{facts}</TraceDescription>}
    </TraceLine>
  );
}

function StepLine({ step, nowMs, open }) {
  const elapsed = stepElapsedMs(step, nowMs);
  return (
    <Line
      status={step.status}
      open={open}
      className="text-[13px]"
      name={<span className={step.status === "pending" ? undefined : "text-foreground"}>{step.label}</span>}
      outcome={stepOutcome(step)}
      right={[modelLabel(step.turns.map((t) => t.model)), elapsed != null && fmtDuration(elapsed), fmtCost(step.stats?.cost)]}
    />
  );
}

const TRIGGER = "flex w-full min-w-0 cursor-pointer text-left text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/50";

// `prefix`: an earlier pass, on the same page as the one that counts.
function RunTrace({ run, trace, nowMs, initialStep, artifacts, onOpenArtifact, onSubmitted, prefix = "" }) {
  const stageOf = (stepId) => trace.stages.find((s) => s.steps.some((x) => x.id === stepId))?.id;
  // The list, the graph and the focus name the workflow's steps; here some of them share a line.
  const shown = (stepId) => stepGroup(stepId)?.id || stepId;
  const branch = trace.stages.flatMap((s) => s.steps).find((s) => s.id === "prepare-worktree")?.result?.branch;
  const [openSteps, setOpenSteps] = useState(() => new Set([shown(initialStep || trace.focusStepId)].filter(Boolean)));
  // All open unless closed by hand: a stage that starts later opens too.
  const [closedStages, setClosedStages] = useState(() => new Set());
  const reopen = (sid) => sid && setClosedStages((prev) => (prev.has(sid) ? new Set([...prev].filter((x) => x !== sid)) : prev));

  // A live run moves on: open where it is now, without closing what the reader opened.
  useEffect(() => {
    const focus = trace.focusStepId;
    if (!focus) return;
    setOpenSteps((prev) => (prev.has(shown(focus)) ? prev : new Set([...prev, shown(focus)])));
    reopen(stageOf(focus));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trace.focusStepId]);

  useEffect(() => {
    if (!initialStep) return;
    setOpenSteps((prev) => (prev.has(shown(initialStep)) ? prev : new Set([...prev, shown(initialStep)])));
    reopen(stageOf(initialStep));
    const t = setTimeout(() => document.getElementById(`step-${shown(initialStep)}`)?.scrollIntoView({ block: "center" }), 60);
    return () => clearTimeout(t);
    // Re-run once the stages exist (the run can arrive before the topology).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialStep, trace.stages.length]);

  const toggle = (setter, id, open) =>
    setter((prev) => {
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });

  const renderStep = (step) => {
    const expandable = step.members.some((m) => m.live) || step.status === "waiting";
    if (!expandable) {
      return (
        <div key={step.id} id={`${prefix}step-${step.id}`} className="scroll-mt-20">
          <StepLine step={step} nowMs={nowMs} />
        </div>
      );
    }
    return (
      <TraceCollapsible
        key={step.id}
        id={`${prefix}step-${step.id}`}
        className="scroll-mt-20"
        open={openSteps.has(step.id)}
        onOpenChange={(o) => toggle(setOpenSteps, step.id, o)}
      >
        <CollapsibleTrigger className={TRIGGER}>
          <StepLine step={step} nowMs={nowMs} open={openSteps.has(step.id)} />
        </CollapsibleTrigger>
        {/* The review keeps its draft (choices, notes, questions) while folded. */}
        <TraceCollapsibleContent keepMounted={step.status === "waiting"}>
          <StepBody step={step} run={run} artifacts={artifacts} worktreeBranch={branch} onOpenArtifact={onOpenArtifact} onSubmitted={onSubmitted} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    );
  };

  if (!trace.stages.length) return <p className="text-sm text-muted-foreground">Aún no hay pasos que mostrar.</p>;

  return (
    <Trace className="gap-3">
      {trace.stages.map((stage) => {
        const elapsed = stageElapsedMs(stage, nowMs);
        const line = (open) => (
          <Line
            status={stage.status}
            open={open}
            className="text-sm"
            name={<span className={stage.status === "pending" ? undefined : "font-medium text-foreground"}>{stage.label}</span>}
            outcome={["done", "pending"].includes(stage.status) ? "" : STAGE_STATUS_WORD[stage.status]}
            right={[elapsed >= 1000 && fmtDuration(elapsed), fmtCost(stage.cost)]}
          />
        );
        // A stage that never started has nothing to open.
        if (stage.steps.length === 0) return <div key={stage.id}>{line()}</div>;
        return (
          <TraceCollapsible key={stage.id} open={!closedStages.has(stage.id)} onOpenChange={(o) => toggle(setClosedStages, stage.id, !o)}>
            <CollapsibleTrigger className={TRIGGER}>{line(!closedStages.has(stage.id))}</CollapsibleTrigger>
            <TraceCollapsibleContent keepMounted={stage.status === "waiting"}>
              <Trace className="gap-2.5">
                {displaySteps(stage, trace).map(renderStep)}
              </Trace>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        );
      })}
    </Trace>
  );
}

export default function RunDetail({ run, topology, nowMs, initialStep, onBack, onCancel, onRefresh, onToast, onPickStep }) {
  const [tab, setTab] = useState("pasos");
  const [artifacts, setArtifacts] = useState([]);
  const [artifactPath, setArtifactPath] = useState(null);
  const { version, at: pricesAt } = usePrices();
  // `version`: the costs inside change with the prices.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const trace = useMemo(() => buildRunTrace(run, topology), [run, topology, version]);
  const numbers = useMemo(() => runStats(run, trace, nowMs), [run, trace, nowMs]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const earlier = useMemo(() => earlierPasses(run, topology), [run, topology, version]);
  const total = fmtCost(numbers.total?.cost);
  const state = summaryState(run);
  const active = isRunActive(run);
  const taskId = extractTaskId(run);
  const pol = extractPolitica(run);
  const ficha = extractFicha(run);
  const reason = ["failed", "paused", "cancelled", "queued", "returned"].includes(state) ? shortReason(stopReason(run)) : "";
  const reasonIsFailure = state === "failed";
  const failedStep = trace.stages.flatMap((s) => s.steps).findLast((s) => s.status === "failed");
  const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const elapsed = liveElapsedMs(run.startedAt, run.endedAt, run.durationMs, nowMs);

  useEffect(() => {
    setTab("pasos");
    setArtifactPath(null);
    setArtifacts([]);
  }, [run.runId]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/artifacts?runId=${encodeURIComponent(run.runId)}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : { artifacts: [] }))
      .then((d) => setArtifacts(Array.isArray(d.artifacts) ? d.artifacts : []))
      .catch((err) => {
        if (err?.name !== "AbortError") setArtifacts([]);
      });
    return () => ctrl.abort();
  }, [run.runId, run.updatedAt]);

  const chips = [];
  if (ficha?.tipo) chips.push(TIPO_LABEL[ficha.tipo] || ficha.tipo);
  const rework = reworkOf(run);
  if (rework) chips.push({ "en curso": "Arreglando la inspección", hecha: "Arreglado tras la inspección", fallida: "El arreglo de la inspección falló", cancelada: "Cancelado al arreglar la inspección" }[rework]);
  const warnChip = ficha?.impacto === "cliente" ? "Cliente" : pol?.riskLevel >= 2 && state !== "returned" ? `Riesgo ${pol.riskLevel}` : null;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button variant="ghost" size="xs" className="-ml-2 text-muted-foreground" onClick={onBack}>
          <ArrowLeft data-icon="inline-start" />
          Tareas
        </Button>
      </div>

      <header className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <StateIcon state={state} className="size-4" />
            <span
              className={cn(
                "font-medium",
                state === "failed" ? "text-destructive" : state === "needs_you" ? "text-amber-700 dark:text-amber-400" : "text-foreground",
              )}
            >
              {RUN_STATE_WORD[state]}
            </span>
            {taskId && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{taskId}</span>
              </>
            )}
            {chips.map((c) => (
              <Badge key={c} variant="outline" className="h-4.5 px-1.5 text-[11px]">
                {c}
              </Badge>
            ))}
            {warnChip && (
              <Badge variant="outline" className="h-4.5 border-amber-500/50 px-1.5 text-[11px] text-amber-700 dark:text-amber-400">
                {warnChip}
              </Badge>
            )}
            <span aria-hidden="true">·</span>
            <span>
              {timeOfDay(run.startedAt)}
              {elapsed != null ? ` · ${active ? "lleva" : "duró"} ${fmtDuration(elapsed)}` : ""}
              {total ? ` · ${total}${active ? " hasta ahora" : ""}` : ""}
            </span>
          </div>
          {active && (
            <Button variant="outline" size="xs" className="shrink-0 text-destructive" onClick={() => onCancel(run.runId)}>
              Parar
            </Button>
          )}
        </div>
        <h1 className="text-[15px] leading-snug font-semibold text-balance">{run.displayTitle || cleanTitle(run)}</h1>
        <Encargo key={run.runId} run={run} />
        <Ficha run={run} />
        {!reason && reworkReason(run) && (
          <p className="mt-1 border-l-2 border-amber-500/50 pl-3 text-[13px] text-muted-foreground">El arreglo de la inspección no llegó al PR: {shortReason(reworkReason(run))}{leftBehind(run)}</p>
        )}
        {reason && (
          <p
            className={cn(
              "mt-1 border-l-2 pl-3 text-[13px]",
              reasonIsFailure ? "border-destructive text-destructive" : "border-border text-muted-foreground",
            )}
          >
            {reasonIsFailure && failedStep ? `Se paró en ${stepLabel(failedStep.id)}: ` : "Motivo: "}
            {failedStep ? reason.replace(new RegExp(`^${escapeRe(failedStep.id)}\\s*(falló)?:?\\s*`), "") : reason}
          </p>
        )}
      </header>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList variant="line">
          <TabsTrigger value="pasos">Pasos</TabsTrigger>
          <TabsTrigger value="estadisticas">Estadísticas</TabsTrigger>
          <TabsTrigger value="grafo">Grafo</TabsTrigger>
        </TabsList>
        <TabsContent value="pasos" className="pt-4" keepMounted>
          <RunTrace
            key={run.runId}
            run={run}
            trace={trace}
            nowMs={nowMs}
            initialStep={initialStep}
            artifacts={artifacts}
            onOpenArtifact={setArtifactPath}
            onSubmitted={(accion) => {
              onToast(accion === "cerrar" ? "Cerrado como ya resuelto" : accion === "parar" ? "Run detenido" : "Respuestas enviadas");
              onRefresh();
            }}
          />
          {earlier.length > 0 && (
            <Collapsible className="mt-5">
              <CollapsibleTrigger className="group flex cursor-pointer items-center gap-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/50">
                <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" />
                Pasadas anteriores ({earlier.length})
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-3 flex flex-col gap-3">
                {earlier.map((p) => (
                  <RunTrace key={p.key} prefix={`${p.key}-`} run={run} trace={p.trace} nowMs={nowMs} artifacts={artifacts} onOpenArtifact={setArtifactPath} />
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}
          {(runLevelArtifacts(artifacts).length > 0 || total) && (
            <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
              {total && <span>{costNote(pricesAt)}</span>}
              <span className="flex flex-wrap gap-2">
                {runLevelArtifacts(artifacts).map((p) => (
                  <Button key={p} size="xs" variant="ghost" onClick={() => setArtifactPath(p)}>
                    {artifactLabel(p)}
                  </Button>
                ))}
              </span>
            </div>
          )}
        </TabsContent>
        <TabsContent value="estadisticas" className="pt-4">
          <RunStats stats={numbers} note={costNote(pricesAt)} />
        </TabsContent>
        <TabsContent value="grafo" className="pt-4">
          <div className="graph-legacy">
            {tab === "grafo" && (
              <Suspense fallback={<p className="text-sm text-muted-foreground">Cargando el grafo…</p>}>
                <WorkflowGraph
                  topology={topology}
                  run={run}
                  selectedStepId={null}
                  nowMs={nowMs}
                  onSelectStep={(stepId) => {
                    setTab("pasos");
                    onPickStep(stepId);
                  }}
                />
              </Suspense>
            )}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Pulsa un paso para ver su detalle.</p>
        </TabsContent>
      </Tabs>

      <ArtifactSheet runId={run.runId} path={artifactPath} onClose={() => setArtifactPath(null)} />
    </div>
  );
}
