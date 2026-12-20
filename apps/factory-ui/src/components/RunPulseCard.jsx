import React from "react";
import {
  cleanTitle,
  describeRunProgress,
  extractConflictos,
  extractPolitica,
  extractRepoName,
  extractTaskId,
  fmtDate,
  fmtMs,
  fmtNum,
  statusLabel,
  statusTone,
  uncachedIn,
} from "../lib/format.js";
import { FichaChips } from "./FichaCard.jsx";

function StepIcon({ status }) {
  if (status === "completed") return <span className="pipe-dot pipe-completed">✓</span>;
  if (status === "running") return <span className="pipe-dot pipe-running"><span className="pulse-core" /></span>;
  if (status === "waiting") return <span className="pipe-dot pipe-waiting">!</span>;
  if (status === "failed") return <span className="pipe-dot pipe-failed">×</span>;
  if (status === "planned") return <span className="pipe-dot pipe-planned" />;
  return <span className="pipe-dot pipe-pending" />;
}

export default function RunPulseCard({
  run,
  topology,
  stepEstimates,
  nowMs,
  onOpenGraph,
  onCancel,
}) {
  const info = describeRunProgress(run, topology, stepEstimates, nowMs);
  const taskId = extractTaskId(run);
  const repo = extractRepoName(run);
  const pol = extractPolitica(run);
  const conf = extractConflictos(run);
  const isNeedsYou = info.bucket === "needs_you";
  const isLive = info.bucket === "running" || isNeedsYou;

  // Group visual stepper by stage so you immediately see Pre-check -> Taller -> Verificación
  const stagesGrouped = [];
  for (const s of info.stepperSteps) {
    let g = stagesGrouped.find((x) => x.id === s.stageId);
    if (!g) {
      g = { id: s.stageId, label: s.stageLabel, status: s.stageStatus, steps: [] };
      stagesGrouped.push(g);
    }
    g.steps.push(s);
  }

  return (
    <article
      className={`pulse-card ${isNeedsYou ? "pulse-needs-you" : info.bucket === "running" ? "pulse-running" : "pulse-idle"}`}
    >
      {/* Top header */}
      <div className="pulse-head">
        <div className="pulse-head-main">
          <div className="row" style={{ gap: 6, marginBottom: 5 }}>
            <span className={`badge badge-${statusTone(run.status, isNeedsYou)}`}>
              {isLive && <span className={`tiny-dot ${isNeedsYou ? "dot-warn" : "dot-info"}`} />}
              {statusLabel(run)}
            </span>
            {taskId && <span className="badge badge-mono badge-id">{taskId}</span>}
            {repo && <span className="badge badge-mono">{repo}</span>}
            <FichaChips run={run} />
            {pol && (
              <span className={`badge ${pol.riskLevel >= 2 ? "badge-warn" : "badge-ok"}`}>
                Riesgo {pol.riskLevel}
              </span>
            )}
            {conf && (
              <span
                className={`badge ${
                  conf.status === "clear"
                    ? "badge-ok"
                    : conf.status === "conflict"
                      ? "badge-danger"
                      : "badge-warn"
                }`}
              >
                {conf.status === "clear"
                  ? "PRs OK"
                  : conf.status === "conflict"
                    ? `PR choque (${conf.conflicts?.length || 1})`
                    : "PR ?"}
              </span>
            )}
          </div>
          <h3 className="pulse-title">{cleanTitle(run)}</h3>
        </div>

        <div className="pulse-head-actions">
          <button
            type="button"
            className={`btn ${isNeedsYou ? "btn-warn" : "btn-primary"}`}
            onClick={() =>
              onOpenGraph(
                run,
                isNeedsYou
                  ? run.openWaits?.[0]?.name || "revision-humana"
                  : info.currentStep?.id,
              )
            }
          >
            {isNeedsYou
              ? `Responder (${Math.max(1, info.bloqueantes.length)}) →`
              : "Ver grafo →"}
          </button>
          {isLive && onCancel && (
            <button
              type="button"
              className="btn btn-ghost btn-cancel-sm"
              title="Cancelar run"
              onClick={() => onCancel(run.runId)}
            >
              Parar
            </button>
          )}
        </div>
      </div>

      {/* Inline amber action banner when waiting for human input */}
      {isNeedsYou && (
        <div className="pulse-action-callout">
          <div className="pulse-action-body">
            <span className="pulse-action-kicker">Necesita tu parte</span>
            <strong className="pulse-action-q">
              {info.firstBlocker
                ? info.firstBlocker.pregunta
                : run.openWaits?.[0]?.title || "Hay una revisión esperando tu decisión"}
            </strong>
            {info.firstBlocker?.consecuencia && (
              <span className="pulse-action-sub">Riesgo: {info.firstBlocker.consecuencia}</span>
            )}
          </div>
          {info.bloqueantes.length > 1 && (
            <span className="badge badge-warn">+{info.bloqueantes.length - 1} más</span>
          )}
        </div>
      )}

      {/* Visual horizontal mini-pipeline grouped by stage */}
      <div className="pipe-wrap">
        <div className="pipe-progress-meta">
          <div className="row" style={{ gap: 8 }}>
            <span className="pipe-progress-text">
              {info.currentStage?.label || info.stageSummaries.find((st) => st.status !== "planned")?.label || "Progreso"}:{" "}
              <strong>{info.activeStepsDone}/{info.activeStepsTotal}</strong> pasos
            </span>
            <span className="muted" style={{ fontSize: 11.5 }}>
              · {info.remainingText}
            </span>
          </div>
          <span className="mono muted" style={{ fontSize: 11 }}>
            {info.pct}%
          </span>
        </div>

        <div className="pipe-bar">
          <div
            className={`pipe-bar-fill ${isNeedsYou ? "fill-warn" : info.bucket === "done" ? "fill-ok" : "fill-info"}`}
            style={{ width: `${Math.max(info.pct, isLive ? 6 : 0)}%` }}
          />
        </div>

        <div className="pipe-stages">
          {stagesGrouped.map((group) => (
            <div
              key={group.id}
              className={`pipe-stage ${group.status === "planned" ? "pipe-stage-planned" : ""}`}
            >
              <div className="pipe-stage-label">
                {group.label}
                {group.status === "planned" && <span className="pipe-soon">próxima</span>}
              </div>
              <div className="pipe-steps">
                {group.steps.map((s, idx) => (
                  <React.Fragment key={s.id}>
                    <button
                      type="button"
                      className={`pipe-node pipe-node-${s.status}`}
                      title={`${s.label} (${s.status})${s.durationMs != null ? " · " + fmtMs(s.durationMs) : ""}`}
                      onClick={() => onOpenGraph(run, s.id)}
                    >
                      <StepIcon status={s.status} />
                      <span className="pipe-node-label">{s.label}</span>
                    </button>
                    {idx < group.steps.length - 1 && (
                      <span
                        className={`pipe-connector ${
                          s.status === "completed" ? "conn-done" : s.status === "planned" ? "conn-planned" : ""
                        }`}
                      />
                    )}
                  </React.Fragment>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Bottom bird's-eye telemetry row */}
      <div className="pulse-meta-grid">
        <div className="pulse-meta-item">
          <span className="metric-lbl">Paso actual</span>
          <strong className="pulse-meta-val">
            {info.currentStep ? info.currentStep.label : "—"}
          </strong>
        </div>

        <div className="pulse-meta-item">
          <span className="metric-lbl">Agente / modo</span>
          <strong className="pulse-meta-val mono">
            {info.currentStep?.status === "waiting"
              ? "Tú (decisión)"
              : info.assignedAgent}
          </strong>
        </div>

        <div className="pulse-meta-item">
          <span className="metric-lbl">Tiempo · Est. etapa</span>
          <strong className="pulse-meta-val mono">
            {fmtMs(info.elapsedMs)}
            {isLive && (
              <span className={isNeedsYou ? "eta-warn" : "muted"}> · {info.etaLabel}</span>
            )}
          </strong>
        </div>

        <div className="pulse-meta-item">
          <span className="metric-lbl">Consumo · Inicio</span>
          <strong className="pulse-meta-val mono">
            {run.totals?.inputTokens > 0
              ? `${fmtNum(uncachedIn(run.totals))} in / ${fmtNum(run.totals.outputTokens)} out`
              : "0 tok"}
            <span className="muted"> · {fmtDate(run.startedAt)}</span>
          </strong>
        </div>
      </div>
    </article>
  );
}
