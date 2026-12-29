import "@xyflow/react/dist/style.css";
import React, { useEffect, useMemo } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  Handle,
  Position,
  MarkerType,
  useReactFlow,
} from "@xyflow/react";
import {
  countStepPasses,
  extractPolitica,
  findStep,
  fmtMs,
  fmtNum,
  liveElapsedMs,
  resolveStepStatus,
  shortModelName,
  uncachedIn,
} from "../lib/format.js";

import { reworkOf } from "../lib/runDetail.js";

function FitOnRunChange({ runId }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const t = setTimeout(() => {
      fitView({ padding: 0.12, duration: 220 });
    }, 40);
    return () => clearTimeout(t);
  }, [runId, fitView]);
  return null;
}

function StepNode({ data }) {
  const { label, kind, status, subtitle, model, selected, conditional, passes } = data;
  const icon =
    status === "completed"
      ? "✓"
      : status === "running"
        ? "●"
        : status === "waiting"
          ? "!"
          : status === "failed"
            ? "×"
            : "";
  const kindLabel = kind === "agent" ? "IA" : kind === "human" ? "Humano" : "Código";

  return (
    <div
      className={`rf-step rf-${status} ${selected ? "rf-selected" : ""} ${
        conditional && status === "skipped" ? "rf-dim" : ""
      }`}
    >
      <Handle type="target" position={Position.Left} className="rf-handle" />
      <div className="rf-step-top">
        <span className={`rf-kind rf-kind-${kind}`}>{kindLabel}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {passes > 1 && <span className="rf-pass-badge">×{passes}</span>}
          {icon ? (
            <span className={`rf-icon rf-icon-${status}`}>{icon}</span>
          ) : (
            <span className="rf-icon-empty" />
          )}
        </div>
      </div>
      <div className="rf-step-title">{label}</div>
      {model && <div className="rf-step-model">{model}</div>}
      <div className="rf-step-sub">{subtitle}</div>
      <Handle type="source" position={Position.Right} className="rf-handle" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="rf-handle" />
      <Handle id="bottom-target" type="target" position={Position.Bottom} className="rf-handle" />
    </div>
  );
}

function StageGroupNode({ data }) {
  return (
    <div className={`rf-stage ${data.planned ? "rf-stage-planned" : ""}`}>
      <div className="rf-stage-head">
        <span>{data.label}</span>
        <span className="rf-stage-tag">{data.badge}</span>
      </div>
    </div>
  );
}

const nodeTypes = {
  stepNode: StepNode,
  stageGroup: StageGroupNode,
};

// Clean 2-row production-line layout for all 6 stations (01→02→03 on top, 04→05→06 below or horizontal)
const STEP_POSITIONS = {
  // 01 · Encargo (preflight)
  "tech-lead": { x: 20, y: 46 },
  "verificar-handoff": { x: 218, y: 46 },
  "tech-lead-fix": { x: 218, y: 158 },
  "verificar-handoff-2": { x: 416, y: 158 },
  "aplicar-politica": { x: 416, y: 46 },
  "detectar-conflictos": { x: 614, y: 46 },
  "advise-blockers": { x: 614, y: 158 },
  "revision-humana": { x: 812, y: 46 },
  // 02 · Taller (implementation)
  "prepare-worktree": { x: 20, y: 46 },
  implement: { x: 218, y: 46 },
  // 03 · Pruebas (validation)
  "verify-diff": { x: 20, y: 46 },
  "preparar-limpieza": { x: 218, y: 46 },
  cleanup: { x: 416, y: 46 },
  "aplicar-limpieza": { x: 614, y: 46 },
  checks: { x: 20, y: 158 },
  "fingerprint-after": { x: 218, y: 158 },
  "draft-pr": { x: 416, y: 158 },
  "probar-trozos": { x: 416, y: 270 },
  "wait-ci": { x: 614, y: 158 },
  // 04 · Inspección (review)
  "preparar-inspeccion": { x: 20, y: 46 },
  "review-panel": { x: 218, y: 46 },
  "filter-findings": { x: 416, y: 46 },
  "preguntar-hallazgos": { x: 20, y: 158 },
  "decidir-hallazgos": { x: 218, y: 158 },
  "agrupar-menores": { x: 416, y: 158 },
  "aplicar-decisiones": { x: 416, y: 270 },
  // 05 · Staging
  "merge-staging": { x: 20, y: 46 },
  // 06 · Producción
  "manual-release": { x: 20, y: 46 },
};

const STAGE_LAYOUT = {
  preflight: { x: 0, y: 0, width: 1008, height: 270 },
  implementation: { x: 1050, y: 0, width: 414, height: 170 },
  validation: { x: 1050, y: 200, width: 812, height: 270 },
  review: { x: 0, y: 310, width: 614, height: 382 },
  staging: { x: 656, y: 510, width: 216, height: 160 },
  release: { x: 894, y: 510, width: 216, height: 160 },
};

function buildSubtitle(stepDef, liveStep, status, nowMs) {
  if (status === "planned") return "Planificada";
  if (status === "skipped") return "No requerido";
  if (status === "waiting") {
    const el = liveStep ? liveElapsedMs(liveStep.startedAt, null, null, nowMs) : null;
    return el != null ? `Tu turno · ${fmtMs(el)}` : "Esperando tu acción";
  }
  if (status === "running") {
    const el = liveStep ? liveElapsedMs(liveStep.startedAt, null, null, nowMs) : null;
    return el != null ? `En curso · ${fmtMs(el)}` : "En curso…";
  }
  if (!liveStep) return "Pendiente";

  const parts = [fmtMs(liveStep.durationMs)];
  if (liveStep.metrics?.inputTokens) {
    parts.push(`${fmtNum(uncachedIn(liveStep.metrics))} in`);
  } else if (stepDef.id === "detectar-conflictos" && liveStep.result?.status) {
    parts.push(liveStep.result.status === "clear" ? "0 choques" : liveStep.result.status);
  } else if (stepDef.id === "advise-blockers" && Array.isArray(liveStep.result)) {
    parts.push(`${liveStep.result.length} revis.`);
  } else if (stepDef.id === "aplicar-politica" && liveStep.result?.riskLevel != null) {
    parts.push(`riesgo ${liveStep.result.riskLevel}`);
  } else if (stepDef.id === "prepare-worktree" && liveStep.result?.branch) {
    parts.push(liveStep.result.branch);
  } else if (stepDef.id === "verify-diff" && liveStep.result?.changedPaths) {
    parts.push(`${liveStep.result.changedPaths.length} arch.`);
  } else if (stepDef.id === "checks" && liveStep.result?.results) {
    parts.push(liveStep.result.ok ? "OK" : "error");
  } else if (stepDef.kind === "deterministic") {
    parts.push("0 tok");
  }
  return parts.join(" · ");
}

export default function WorkflowGraph({
  topology,
  run,
  selectedStepId,
  onSelectStep,
  nowMs = Date.now(),
}) {
  const { nodes, edges } = useMemo(() => {
    if (!topology?.stages) return { nodes: [], edges: [] };
    const builtNodes = [];
    const builtEdges = [];
    const statusByStep = {};
    const pol = extractPolitica(run);

    for (const stage of topology.stages) {
      const box = STAGE_LAYOUT[stage.id] || { x: 0, y: 0, width: 320, height: 180 };
      const stageSteps = stage.steps || [];
      const activeCount = stageSteps.filter(
        (s) => s.status !== "planned" && findStep(run, s.id)?.status === "completed",
      ).length;
      const denom = stageSteps.filter(
        (s) => s.status !== "planned" && (!s.conditional || findStep(run, s.id)),
      ).length;
      const stageBadge =
        stage.status === "manual"
          ? "Manual"
          : stage.status === "planned"
            ? "Planificada"
            : `${activeCount}/${denom} hechos`;

      builtNodes.push({
        id: `stage-${stage.id}`,
        type: "stageGroup",
        position: { x: box.x, y: box.y },
        data: {
          label: stage.label,
          badge: stageBadge,
          planned: stage.status === "planned" || stage.status === "manual",
        },
        style: { width: box.width, height: box.height, pointerEvents: "none" },
        draggable: false,
        selectable: false,
      });

      stageSteps.forEach((stepDef, idx) => {
        const live = findStep(run, stepDef.id);
        // Conditional steps nobody gave a place to (the rounds of a scope widening) only show if they ran.
        if (stepDef.conditional && !live && !STEP_POSITIONS[stepDef.id]) return;
        const status = resolveStepStatus(stepDef, live, run, stage.status);
        statusByStep[stepDef.id] = status;
        const pos = STEP_POSITIONS[stepDef.id] || { x: 20 + idx * 198, y: 46 };
        const model =
          stepDef.kind === "agent"
            ? shortModelName(live?.metrics?.models?.[0]) ||
              (stepDef.id === "tech-lead"
                ? shortModelName(run?.input?.techLeadModel?.model) || null
                : stepDef.id === "advise-blockers"
                  ? shortModelName(run?.input?.advisorModel?.model) || null
                  : stepDef.id === "implement" && pol?.worker?.model
                    ? shortModelName(pol.worker.model)
                    : null)
            : null;

        builtNodes.push({
          id: stepDef.id,
          type: "stepNode",
          parentId: `stage-${stage.id}`,
          extent: "parent",
          position: pos,
          data: {
            label: stepDef.label,
            kind: stepDef.kind,
            status,
            model,
            passes: countStepPasses(run, stepDef.id),
            conditional: Boolean(stepDef.conditional),
            subtitle: buildSubtitle(stepDef, live, status, nowMs),
            selected: selectedStepId === stepDef.id,
          },
          draggable: false,
        });
      });

      for (const e of stage.edges || []) {
        const srcStatus = statusByStep[e.from];
        const dstStatus = statusByStep[e.to];
        const isLive = dstStatus === "running" || dstStatus === "waiting";
        const isLintDirect = e.from === "verificar-handoff" && e.to === "aplicar-politica";
        const fixRan = Boolean(findStep(run, "tech-lead-fix"));
        const isLintFixPath = e.from === "verificar-handoff" && e.to === "tech-lead-fix";
        const isDone = isLintDirect
          ? srcStatus === "completed" && dstStatus === "completed" && !fixRan
          : isLintFixPath
            ? srcStatus === "failed" && (dstStatus === "completed" || dstStatus === "running")
            : srcStatus === "completed" && dstStatus === "completed";
        const isUnused = (e.conditional && dstStatus === "skipped") || (isLintDirect && fixRan);
        const stroke =
          dstStatus === "waiting"
            ? "var(--warn)"
            : isLive
              ? "var(--primary)"
              : isDone
                ? isLintFixPath
                  ? "var(--warn)"
                  : "var(--success)"
                : isUnused
                  ? "var(--border)"
                  : "var(--border-strong)";

        builtEdges.push({
          id: `${e.from}->${e.to}`,
          source: e.from,
          target: e.to,
          label: e.label || undefined,
          animated: isLive,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
          style: {
            stroke,
            strokeWidth: isLive || isDone ? 2 : 1.5,
            strokeDasharray: (e.conditional && !isDone && !isLive) || isUnused ? "4 4" : undefined,
          },
          labelStyle: { fontSize: 10, fill: "var(--muted)", fontWeight: 600 },
          labelBgStyle: { fill: "var(--surface)", fillOpacity: 0.92 },
          labelBgPadding: [4, 2],
        });
      }
    }

    // Cross-stage edges (01→02→03→04→05→06 + conditional rework loop 04→02)
    const revActive =
      Boolean(findStep(run, "revision-humana")) ||
      (run?.openWaits || []).some((w) => w.name === "revision-humana");
    const reworkRan = reworkOf(run) !== null;

    const crossEdges = Array.isArray(topology?.stageEdges) && topology.stageEdges.length > 0
      ? [
          ...topology.stageEdges
            .filter((se) => se.fromStep && se.toStep)
            .map((se) => ({
              id: `cross-${se.fromStep}-${se.toStep}${se.conditional ? "-cond" : ""}`,
              source: se.fromStep,
              target: se.toStep,
              label: se.label,
              conditional: Boolean(se.conditional),
              sourceHandle: se.conditional ? "bottom" : undefined,
              targetHandle: se.conditional ? "bottom-target" : undefined,
              active: se.conditional ? reworkRan : false,
              dim: Boolean(se.dim) || (se.fromStep === "detectar-conflictos" && revActive),
            })),
          ...(revActive ? [{ id: "cross-01b-02", source: "revision-humana", target: "prepare-worktree", dim: false }] : []),
        ]
      : [
          { id: "cross-01-02", source: "detectar-conflictos", target: "prepare-worktree", dim: revActive },
          ...(revActive ? [{ id: "cross-01b-02", source: "revision-humana", target: "prepare-worktree", dim: false }] : []),
          { id: "cross-02-03", source: "implement", target: "verify-diff", dim: false },
          { id: "cross-03-04", source: "wait-ci", target: "review-panel", dim: true },
          { id: "cross-04-05", source: "filter-findings", target: "merge-staging", dim: true },
          { id: "cross-05-06", source: "merge-staging", target: "manual-release", dim: true },
          {
            id: "cross-rework-04-02",
            source: "filter-findings",
            target: "implement",
            sourceHandle: "bottom",
            targetHandle: "bottom-target",
            label: "1 arreglo",
            conditional: true,
            active: reworkRan,
          },
        ];

    for (const ce of crossEdges) {
      const srcSt = statusByStep[ce.source];
      const dstSt = statusByStep[ce.target];
      const isDone = ce.active || (!ce.conditional && srcSt === "completed" && dstSt === "completed");
      const isLive = !ce.conditional && (dstSt === "running" || dstSt === "waiting");
      const stroke = isLive
        ? "var(--primary)"
        : isDone
          ? ce.conditional
            ? "var(--warn)"
            : "var(--success)"
          : ce.dim
            ? "var(--border)"
            : "var(--border-strong)";

      builtEdges.push({
        id: ce.id,
        source: ce.source,
        target: ce.target,
        sourceHandle: ce.sourceHandle,
        targetHandle: ce.targetHandle,
        label: ce.label || undefined,
        animated: isLive || Boolean(ce.active),
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
        style: {
          stroke,
          strokeWidth: isLive || isDone ? 2 : 1.5,
          strokeDasharray: ce.conditional || (!isDone && !isLive) ? "5 5" : undefined,
        },
        labelStyle: { fontSize: 10, fill: "var(--muted)", fontWeight: 600 },
        labelBgStyle: { fill: "var(--surface)", fillOpacity: 0.92 },
        labelBgPadding: [4, 2],
      });
    }

    return { nodes: builtNodes, edges: builtEdges };
  }, [topology, run, selectedStepId, nowMs]);

  return (
    <div className="rf-shell">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.12 }}
        minZoom={0.35}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={true}
        onNodeClick={(_, node) => {
          if (node.type === "stepNode") onSelectStep(node.id);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitOnRunChange runId={run?.runId} />
        <Background gap={18} size={1} color="var(--grid-dot)" />
        <Controls showInteractive={false} />
      </ReactFlow>
      <div className="rf-legend">
        <span><i className="leg-dot leg-done" /> Listo</span>
        <span><i className="leg-dot leg-run" /> En curso</span>
        <span><i className="leg-dot leg-wait" /> Tu acción</span>
        <span><i className="leg-dot leg-plan" /> Planificado</span>
      </div>
    </div>
  );
}
