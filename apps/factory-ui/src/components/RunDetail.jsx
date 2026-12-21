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
  TraceCollapsibleTrigger,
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
  fmtNum,
  liveElapsedMs,
  stopReason,
  uncachedIn,
} from "@/lib/format.js";
import { fmtDuration, runState, shortReason, stepLabel, timeOfDay } from "@/lib/runList.js";
import {
  STAGE_STATUS_WORD,
  STEP_STATUS_WORD,
  artifactLabel,
  buildRunTrace,
  isRunActive,
  runLevelArtifacts,
  stageElapsedMs,
  countingArtifacts,
  reworkOf,
  reworkReason,
} from "@/lib/runDetail.js";
import { StateIcon } from "./RunList.jsx";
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

function StepLine({ step, nowMs }) {
  const word = STEP_STATUS_WORD[step.status];
  const elapsed = liveElapsedMs(step.startedAt, step.endedAt, step.durationMs, nowMs);
  return (
    <TraceLine
      status={traceStatus(step.status)}
      className={cn("text-[13px]", step.status === "waiting" && "text-amber-700 dark:text-amber-400")}
    >
      <TraceIcon>
        <StatusGlyph status={step.status} />
      </TraceIcon>
      <TraceTitle className="max-sm:whitespace-normal">
        <span className="text-foreground">{step.label}</span>
        {step.status === "completed" ? (
          <>
            <span className="sr-only"> hecho</span>
            {step.summary ? ` · ${step.summary}` : ""}
          </>
        ) : (
          ` · ${word}${step.summary ? `: ${step.summary}` : ""}`
        )}
      </TraceTitle>
      {elapsed != null && step.status !== "pending" && <TraceDescription>{fmtDuration(elapsed)}</TraceDescription>}
    </TraceLine>
  );
}

function RunTrace({ run, trace, nowMs, initialStep, artifacts, onOpenArtifact, onSubmitted }) {
  const stageOf = (stepId) => trace.stages.find((s) => s.steps.some((x) => x.id === stepId))?.id;
  const [openSteps, setOpenSteps] = useState(() => new Set([initialStep || trace.focusStepId].filter(Boolean)));
  const [openStages, setOpenStages] = useState(
    () =>
      new Set(
        trace.stages
          .filter((s) => ["running", "paused", "waiting", "failed", "returned"].includes(s.status) || s.id === stageOf(initialStep))
          .map((s) => s.id),
      ),
  );

  // A live run moves on: open where it is now, without closing what the reader opened.
  useEffect(() => {
    const focus = trace.focusStepId;
    if (!focus) return;
    setOpenSteps((prev) => (prev.has(focus) ? prev : new Set([...prev, focus])));
    const sid = stageOf(focus);
    if (sid) setOpenStages((prev) => (prev.has(sid) ? prev : new Set([...prev, sid])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trace.focusStepId]);

  useEffect(() => {
    if (!initialStep) return;
    setOpenSteps((prev) => (prev.has(initialStep) ? prev : new Set([...prev, initialStep])));
    const sid = stageOf(initialStep);
    if (sid) setOpenStages((prev) => (prev.has(sid) ? prev : new Set([...prev, sid])));
    const t = setTimeout(() => document.getElementById(`step-${initialStep}`)?.scrollIntoView({ block: "center" }), 60);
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
    const expandable = Boolean(step.live) || step.status === "waiting";
    if (!expandable) {
      return (
        <div key={step.id} id={`step-${step.id}`} className="scroll-mt-20">
          <StepLine step={step} nowMs={nowMs} />
        </div>
      );
    }
    return (
      <TraceCollapsible
        key={step.id}
        id={`step-${step.id}`}
        className="scroll-mt-20"
        open={openSteps.has(step.id)}
        onOpenChange={(o) => toggle(setOpenSteps, step.id, o)}
      >
        <TraceCollapsibleTrigger>
          <StepLine step={step} nowMs={nowMs} />
        </TraceCollapsibleTrigger>
        {/* The review keeps its draft (choices, notes, questions) while folded. */}
        <TraceCollapsibleContent keepMounted={step.kind === "human" && step.status === "waiting"}>
          <StepBody step={step} run={run} artifacts={artifacts} onOpenArtifact={onOpenArtifact} onSubmitted={onSubmitted} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    );
  };

  if (!trace.stages.length) return <p className="text-sm text-muted-foreground">Aún no hay pasos que mostrar.</p>;

  return (
    <Trace className="gap-3">
      {trace.stages.map((stage) => {
        const elapsed = stageElapsedMs(stage, nowMs);
        const done = stage.steps.filter((s) => s.status === "completed").length;
        const line = (
          <TraceLine status={traceStatus(stage.status === "done" ? "completed" : stage.status)} className="text-sm">
            <TraceIcon>
              <StatusGlyph status={stage.status} />
            </TraceIcon>
            <TraceTitle className="max-sm:whitespace-normal">
              <span className="font-medium text-foreground">{stage.label}</span> · {STAGE_STATUS_WORD[stage.status]}
              {stage.steps.length > 0 && !["done", "pending"].includes(stage.status) ? ` (${done} de ${stage.steps.length} pasos)` : ""}
            </TraceTitle>
            {elapsed != null && <TraceDescription>{fmtDuration(elapsed)}</TraceDescription>}
          </TraceLine>
        );
        // A stage that never started has nothing to open.
        if (stage.steps.length === 0) return <div key={stage.id}>{line}</div>;
        return (
          <TraceCollapsible key={stage.id} open={openStages.has(stage.id)} onOpenChange={(o) => toggle(setOpenStages, stage.id, o)}>
            <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
            <TraceCollapsibleContent keepMounted={stage.status === "waiting"}>
              <Trace className="gap-2.5">
                {(() => {
                  // In a stage that is still going (or stopped), the finished steps fold into one line.
                  const busy = stage.steps.some((x) => ["waiting", "failed", "running", "paused"].includes(x.status));
                  const folded = busy ? stage.steps.filter((x) => x.status === "completed" && x.id !== initialStep) : [];
                  if (folded.length < 2) return stage.steps.map(renderStep);
                  const groupId = `done-${stage.id}`;
                  return [
                    <TraceCollapsible key={groupId} open={openSteps.has(groupId)} onOpenChange={(o) => toggle(setOpenSteps, groupId, o)}>
                      <TraceCollapsibleTrigger>
                        <TraceLine className="text-[13px]">
                          <TraceIcon>
                            <StatusGlyph status="completed" />
                          </TraceIcon>
                          <TraceTitle>
                            {folded.length} pasos terminados
                            <span className="sr-only">: {folded.map((x) => x.label).join(", ")}</span>
                          </TraceTitle>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <Trace className="gap-2.5">{folded.map(renderStep)}</Trace>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>,
                    ...stage.steps.filter((x) => !folded.includes(x)).map(renderStep),
                  ];
                })()}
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
  const trace = useMemo(() => buildRunTrace(run, topology), [run, topology]);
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
          <p className="mt-1 border-l-2 border-amber-500/50 pl-3 text-[13px] text-muted-foreground">El arreglo de la inspección no llegó al PR: {shortReason(reworkReason(run))}</p>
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
          <TabsTrigger value="grafo">Grafo</TabsTrigger>
        </TabsList>
        <TabsContent value="pasos" className="pt-4" keepMounted>
          <RunTrace
            key={run.runId}
            run={run}
            trace={trace}
            nowMs={nowMs}
            initialStep={initialStep}
            artifacts={countingArtifacts(run, artifacts)}
            onOpenArtifact={setArtifactPath}
            onSubmitted={(accion) => {
              onToast(accion === "cerrar" ? "Cerrado como ya resuelto" : accion === "parar" ? "Run detenido" : "Respuestas enviadas");
              onRefresh();
            }}
          />
          {(runLevelArtifacts(artifacts).length > 0 || run.totals?.inputTokens > 0 || run.totals?.usageIncomplete) && (
            <div className="mt-6 flex flex-wrap items-center gap-2 border-t pt-3 text-xs text-muted-foreground">
              {run.totals?.inputTokens > 0 ? (
                <span className="mr-2">
                  {fmtNum(uncachedIn(run.totals))} tokens nuevos de entrada · {fmtNum(run.totals.outputTokens)} de salida
                  {` · caché ${Math.round(((run.totals.cachedInputTokens || 0) / run.totals.inputTokens) * 100)} %`}
                  {run.totals.usageIncomplete && (
                    <span title="Algún turno no tiene el uso de tokens registrado por su proveedor"> · incompleto</span>
                  )}
                </span>
              ) : (
                run.totals?.usageIncomplete && <span className="mr-2">Uso de tokens no registrado por el proveedor</span>
              )}
              {runLevelArtifacts(artifacts).map((p) => (
                <Button key={p} size="xs" variant="ghost" onClick={() => setArtifactPath(p)}>
                  {artifactLabel(p)}
                </Button>
              ))}
            </div>
          )}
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
