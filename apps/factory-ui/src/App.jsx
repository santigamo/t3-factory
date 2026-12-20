import React, { useCallback, useEffect, useMemo, useState } from "react";
import RunPulseCard from "./components/RunPulseCard.jsx";
import WorkflowGraph from "./components/WorkflowGraph.jsx";
import NodeDetailPanel from "./components/NodeDetailPanel.jsx";
import FichaCard, { BeadMetaLine } from "./components/FichaCard.jsx";
import {
  cleanTitle,
  columnForRun,
  describeRunProgress,
  estimateStepDurations,
  extractConflictos,
  extractPolitica,
  extractTaskId,
  fmtDate,
  fmtMs,
  fmtNum,
  isActiveRun,
  statusLabel,
  statusTone,
  stopReason,
  uncachedIn,
} from "./lib/format.js";

function NewTaskModal({ projects, onClose, onLaunched, onToast }) {
  const [project, setProject] = useState(() => {
    return projects[0]?.path || "";
  });
  const [beads, setBeads] = useState([]);
  const [hasBeads, setHasBeads] = useState(false);
  const [selectedBead, setSelectedBead] = useState("");
  const [policyPreview, setPolicyPreview] = useState(null);
  const [key, setKey] = useState(() => `factory-${Date.now().toString(36)}`);
  const [task, setTask] = useState("");
  const [loadingBead, setLoadingBead] = useState(false);
  const [launching, setLaunching] = useState(false);
  // Bead whose text is in the task box (sent as beadId so the run carries its metadata).
  const [loadedBead, setLoadedBead] = useState(null);

  useEffect(() => {
    if (!project) return;
    setTask("");
    setLoadedBead(null);
    setSelectedBead("");
    setPolicyPreview(null);
    setKey(`factory-${Date.now().toString(36)}`);
    fetch(`/api/policy-preview?project=${encodeURIComponent(project)}`)
      .then((r) => r.json())
      .then((d) => setPolicyPreview(d))
      .catch(() => setPolicyPreview(null));
    fetch(`/api/beads?project=${encodeURIComponent(project)}`)
      .then((r) => r.json())
      .then((d) => {
        setHasBeads(Boolean(d.hasBeads));
        const list = d.beads || [];
        setBeads(list);
        setSelectedBead(list[0]?.id || "");
      })
      .catch(() => {
        setHasBeads(false);
        setBeads([]);
      });
  }, [project]);

  const loadBead = async () => {
    if (!project || !selectedBead) return;
    setLoadingBead(true);
    try {
      const r = await fetch(`/api/bead?project=${encodeURIComponent(project)}&id=${encodeURIComponent(selectedBead)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error cargando bead");
      setTask(d.text || "");
      setLoadedBead({ id: selectedBead, meta: d.meta || null });
      setKey(`${selectedBead.replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase()}-${Date.now().toString(36).slice(-4)}`);
      onToast(d.parentId ? `Bead ${selectedBead} + épica ${d.parentId} cargados` : `Bead ${selectedBead} cargado`);
    } catch (err) {
      onToast(err.message, "err");
    } finally {
      setLoadingBead(false);
    }
  };

  const launch = async () => {
    if (!project || !key.trim() || !task.trim()) return onToast("Completa proyecto, clave y tarea", "err");
    setLaunching(true);
    try {
      const r = await fetch("/api/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workflow: "factory",
          project,
          key: key.trim(),
          task: task.trim(),
          ...(loadedBead ? { beadId: loadedBead.id } : {}),
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error lanzando");
      const rid = d.run?.runId || d.run?.run?.runId;
      onToast(`Factory lanzada: ${key.trim()}`);
      onLaunched(rid);
    } catch (err) {
      onToast(err.message, "err");
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>Nueva tarea para la factory</h2>
          <button type="button" className="btn btn-ghost" onClick={onClose}>✕</button>
        </div>
        <div>
          <label>Proyecto</label>
          <select className="select w-full" value={project} onChange={(e) => setProject(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.path}>{p.title}</option>
            ))}
          </select>
          {policyPreview && (
            <div className="row" style={{ marginTop: 6, gap: 6, fontSize: 12 }}>
              {policyPreview.error ? (
                <span className="badge badge-danger">{policyPreview.error}</span>
              ) : (
                <>
                  <span className={`badge ${policyPreview.ok ? "badge-ok" : "badge-warn"}`}>
                    {policyPreview.source === "inferred"
                      ? "Auto-detectado"
                      : String(policyPreview.source || "").split("/").slice(-2).join("/")}
                  </span>
                  <span className="badge badge-mono">{policyPreview.baseBranch}</span>
                  <span className="badge badge-mono">forge: {policyPreview.forge}</span>
                  {(policyPreview.defaultChecks || []).map((c) => (
                    <code key={c}>{c}</code>
                  ))}
                  {policyPreview.r2RulesCount > 0 && (
                    <span className="badge badge-warn">{policyPreview.r2RulesCount} R2</span>
                  )}
                  {!policyPreview.hasChecks && !policyPreview.allowNoChecks && (
                    <span className="badge badge-danger">Sin checks — ejecuta bun run policy:init</span>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        {hasBeads && (
          <div>
            <label>Cargar bead abierto</label>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <select className="select" style={{ flex: 1 }} value={selectedBead} onChange={(e) => setSelectedBead(e.target.value)}>
                {beads.map((b) => (
                  <option key={b.id} value={b.id}>{b.id} · [P{b.priority ?? "?"}] {b.title}</option>
                ))}
              </select>
              <button type="button" className="btn" disabled={loadingBead} onClick={loadBead}>
                {loadingBead ? "…" : "Cargar"}
              </button>
            </div>
          </div>
        )}
        <div>
          <label>Clave (idempotency key)</label>
          <input className="input" type="text" value={key} onChange={(e) => setKey(e.target.value)} />
        </div>
        <div>
          <label>Tarea (con su plan)</label>
          <textarea
            className="textarea"
            value={task}
            onChange={(e) => {
              setTask(e.target.value);
              if (!e.target.value.trim()) setLoadedBead(null);
            }}
            placeholder="Pega la tarea o carga un bead abierto…"
          />
          {loadedBead?.meta && <BeadMetaLine meta={loadedBead.meta} />}
        </div>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>Cancelar</button>
          <button type="button" className="btn btn-primary" disabled={launching} onClick={launch}>
            {launching ? "Lanzando…" : "Lanzar factory"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CancelRunModal({ runId, onClose, onConfirm }) {
  const [category, setCategory] = useState("prueba");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const opts = [
    { key: "prueba", label: "Prueba / limpieza" },
    { key: "bloqueante_incorrecto", label: "Bloqueante incorrecto" },
    { key: "ticket_mal_planteado", label: "Ticket mal planteado" },
    { key: "otro", label: "Otro" },
  ];

  const submit = async () => {
    setBusy(true);
    try {
      await onConfirm(runId, category, note);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0, fontSize: 15 }}>Parar run · <code>{runId.slice(0, 8)}</code></h2>
          <button type="button" className="btn btn-ghost" onClick={onClose}>✕</button>
        </div>
        <div className="opts-col">
          {opts.map((o) => (
            <button
              key={o.key}
              type="button"
              className={`opt-btn ${category === o.key ? "selected" : ""}`}
              onClick={() => setCategory(o.key)}
            >
              <span>{o.label}</span>
            </button>
          ))}
        </div>
        <input
          className="input"
          type="text"
          placeholder="Nota opcional (queda guardada en feedback.jsonl)…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>Volver</button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={submit}>
            {busy ? "Parando…" : "Confirmar parada"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [topology, setTopology] = useState(null);
  const [runs, setRuns] = useState([]);
  const [projects, setProjects] = useState([]);
  const [view, setView] = useState("live"); // "live" | "detail"
  const [wfFilter, setWfFilter] = useState("factory");
  const [showHistory, setShowHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState("done"); // "done" | "stopped" | "all"
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [selectedStepId, setSelectedStepId] = useState("tech-lead");
  const [showNew, setShowNew] = useState(false);
  const [cancelTargetId, setCancelTargetId] = useState(null);
  const [lastUpdated, setLastUpdated] = useState("");
  const [liveOk, setLiveOk] = useState(true);
  const [backendError, setBackendError] = useState("");
  const [toast, setToast] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [theme, setTheme] = useState(() => localStorage.getItem("factory-ui-theme") || "light");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("factory-ui-theme", theme);
  }, [theme]);

  const showToast = useCallback((msg, kind = "ok") => {
    setToast({ msg, kind });
    setTimeout(() => setToast(null), 4000);
  }, []);

  const fetchTopology = useCallback(async () => {
    try {
      const r = await fetch("/api/topology");
      if (r.ok) setTopology(await r.json());
    } catch {
      // ignore
    }
  }, []);

  const fetchRuns = useCallback(async () => {
    const qs = wfFilter ? `?workflow=${encodeURIComponent(wfFilter)}` : "";
    try {
      const r = await fetch(`/api/runs${qs}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error");
      if (d.error) {
        setBackendError(String(d.error));
        setLiveOk(false);
      } else {
        setBackendError("");
        setLiveOk(true);
      }
      setRuns(d.runs || []);
      setProjects(d.projects || []);
      setLastUpdated(new Date().toLocaleTimeString("es-ES"));
    } catch (err) {
      setBackendError(err?.message || "No se pudo conectar con Factory UI");
      setLiveOk(false);
    }
  }, [wfFilter]);

  useEffect(() => {
    fetchTopology();
  }, [fetchTopology]);

  useEffect(() => {
    fetchRuns();
    const id = setInterval(() => {
      if (!document.hidden) fetchRuns();
    }, 3000);
    const onVis = () => {
      if (!document.hidden) fetchRuns();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [fetchRuns]);

  const stepEstimates = useMemo(() => estimateStepDurations(runs), [runs]);

  const { needsYouRuns, runningRuns, completedRuns, stoppedRuns } = useMemo(() => {
    const needs = [];
    const running = [];
    const done = [];
    const stopped = [];
    for (const r of runs) {
      const col = columnForRun(r);
      if (col === "needs_you") needs.push(r);
      else if (col === "running") running.push(r);
      else if (col === "done") done.push(r);
      else stopped.push(r);
    }
    return { needsYouRuns: needs, runningRuns: running, completedRuns: done, stoppedRuns: stopped };
  }, [runs]);

  const activeRuns = useMemo(() => [...needsYouRuns, ...runningRuns], [needsYouRuns, runningRuns]);
  const historyCount = completedRuns.length + stoppedRuns.length;

  // Live 1-second clock only while at least one run is active
  useEffect(() => {
    if (activeRuns.length === 0) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activeRuns.length]);

  const activeAgents = useMemo(() => {
    const set = new Set();
    for (const r of activeRuns) {
      const info = describeRunProgress(r, topology, stepEstimates, nowMs);
      if (info.currentStep?.kind === "agent" && info.currentStep.status === "running") {
        set.add(info.assignedAgent);
      }
    }
    return [...set];
  }, [activeRuns, topology, stepEstimates, nowMs]);

  const openGraph = useCallback((run, stepId = null) => {
    setSelectedRunId(run.runId);
    if (stepId) {
      setSelectedStepId(stepId);
    } else {
      setSelectedStepId(run.openWaits?.[0]?.name || "tech-lead");
    }
    setView("detail");
  }, []);

  const selectedRun =
    runs.find((r) => r.runId === selectedRunId) || activeRuns[0] || runs[0] || null;
  const selectedInfo = useMemo(
    () => (selectedRun ? describeRunProgress(selectedRun, topology, stepEstimates, nowMs) : null),
    [selectedRun, topology, stepEstimates, nowMs],
  );
  const pol = selectedRun ? extractPolitica(selectedRun) : null;
  const conf = selectedRun ? extractConflictos(selectedRun) : null;

  const cancelRun = (runId) => {
    setCancelTargetId(runId);
  };

  const confirmCancelRun = async (runId, category, note) => {
    try {
      const r = await fetch("/api/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId, category, note }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error");
      setCancelTargetId(null);
      showToast("Run cancelado");
      fetchRuns();
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const visibleHistory =
    historyFilter === "done"
      ? completedRuns
      : historyFilter === "stopped"
        ? stoppedRuns
        : [...completedRuns, ...stoppedRuns];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className={`live-dot ${liveOk ? "ok" : "err"}`} />
            <h1>Factory UI</h1>
            <span className="muted" style={{ fontSize: 12 }}>{lastUpdated}</span>
          </div>
          <div className="toolbar">
            <div className="tabs">
              <button className={`tab ${view === "live" ? "active" : ""}`} onClick={() => setView("live")}>
                En vivo
                {activeRuns.length > 0 && (
                  <span className={`tab-count ${needsYouRuns.length > 0 ? "tab-count-warn" : ""}`}>
                    {activeRuns.length}
                  </span>
                )}
              </button>
              <button className={`tab ${view === "detail" ? "active" : ""}`} onClick={() => setView("detail")}>
                Grafo
              </button>
            </div>
            <select className="select" value={wfFilter} onChange={(e) => setWfFilter(e.target.value)}>
              <option value="factory">Solo factory</option>
              <option value="">Todos</option>
            </select>
            <button className="btn btn-ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
              {theme === "dark" ? "Claro" : "Oscuro"}
            </button>
            <button className="btn btn-primary" onClick={() => setShowNew(true)}>+ Nueva tarea</button>
          </div>
        </div>
      </header>

      {toast && <div className={`toast ${toast.kind}`}>{toast.msg}</div>}

      <main className="main">
        {view === "live" && (
          <div className="stack" style={{ gap: 18 }}>
            {/* Compact Bird's-Eye Summary Bar */}
            <section className="summary-bar">
              <div className="summary-metrics">
                <div className={`sum-pill ${needsYouRuns.length > 0 ? "sum-warn" : ""}`}>
                  <span className="sum-num">{needsYouRuns.length}</span>
                  <span className="sum-lbl">Requieren tu acción</span>
                </div>
                <div className={`sum-pill ${runningRuns.length > 0 ? "sum-info" : ""}`}>
                  <span className="sum-num">{runningRuns.length}</span>
                  <span className="sum-lbl">En curso</span>
                </div>
                <div className="sum-pill">
                  <span className="sum-lbl">Agentes activos</span>
                  <span className="sum-agents">
                    {activeAgents.length > 0 ? (
                      activeAgents.map((a) => (
                        <span key={a} className="badge badge-info badge-mono">{a}</span>
                      ))
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>Ninguno ahora</span>
                    )}
                  </span>
                </div>
              </div>

              {historyCount > 0 && (
                <button
                  type="button"
                  className={`btn ${showHistory ? "" : "btn-ghost"}`}
                  onClick={() => setShowHistory((v) => !v)}
                >
                  {showHistory ? "Ocultar historial" : `Historial (${historyCount})`}
                </button>
              )}
            </section>

            {/* Active Runs Stack (Needs You first, then Running) */}
            {backendError && (
              <section className="blocker-card" style={{ borderColor: "var(--danger)" }}>
                <strong>Error de backend</strong>
                <div className="muted" style={{ marginTop: 4 }}>{backendError}</div>
              </section>
            )}
            {activeRuns.length === 0 && !backendError ? (
              <section className="empty-state">
                <div className="empty-icon">✓</div>
                <h2>Todo despejado</h2>
                <p className="muted">
                  No hay ninguna tarea ejecutándose ni esperando tu respuesta ahora mismo.
                  Las pausadas, paradas y completadas están ocultas.
                </p>
                <div className="row" style={{ justifyContent: "center", marginTop: 6 }}>
                  <button type="button" className="btn btn-primary" onClick={() => setShowNew(true)}>
                    + Lanzar nueva tarea
                  </button>
                  {completedRuns.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setHistoryFilter("done");
                        setShowHistory(true);
                      }}
                    >
                      Inspeccionar completadas ({completedRuns.length})
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <div className="pulse-list">
                {needsYouRuns.length > 0 && (
                  <div className="group-section">
                    <div className="group-head group-head-warn">
                      <span>Necesitan tu acción</span>
                      <span>{needsYouRuns.length}</span>
                    </div>
                    {needsYouRuns.map((r) => (
                      <RunPulseCard
                        key={r.runId}
                        run={r}
                        topology={topology}
                        stepEstimates={stepEstimates}
                        nowMs={nowMs}
                        onOpenGraph={openGraph}
                        onCancel={cancelRun}
                      />
                    ))}
                  </div>
                )}

                {runningRuns.length > 0 && (
                  <div className="group-section">
                    <div className="group-head group-head-info">
                      <span>En curso ahora</span>
                      <span>{runningRuns.length}</span>
                    </div>
                    {runningRuns.map((r) => (
                      <RunPulseCard
                        key={r.runId}
                        run={r}
                        topology={topology}
                        stepEstimates={stepEstimates}
                        nowMs={nowMs}
                        onOpenGraph={openGraph}
                        onCancel={cancelRun}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Optional Collapsed History Section */}
            {showHistory && historyCount > 0 && (
              <section className="history-box">
                <div className="history-head">
                  <div className="row">
                    <strong>Historial</strong>
                    <span className="muted" style={{ fontSize: 12 }}>Solo para inspección en el grafo</span>
                  </div>
                  <div className="tabs">
                    <button
                      className={`tab ${historyFilter === "done" ? "active" : ""}`}
                      onClick={() => setHistoryFilter("done")}
                    >
                      Completadas ({completedRuns.length})
                    </button>
                    <button
                      className={`tab ${historyFilter === "stopped" ? "active" : ""}`}
                      onClick={() => setHistoryFilter("stopped")}
                    >
                      Paradas ({stoppedRuns.length})
                    </button>
                    <button
                      className={`tab ${historyFilter === "all" ? "active" : ""}`}
                      onClick={() => setHistoryFilter("all")}
                    >
                      Todas ({historyCount})
                    </button>
                  </div>
                </div>
                <div className="history-list">
                  {visibleHistory.slice(0, 20).map((r) => {
                    const tid = extractTaskId(r);
                    const p = extractPolitica(r);
                    const reason = ["stopped", "failed", "paused", "cancelled"].includes(r.status) ? stopReason(r) : "";
                    return (
                      <button
                        key={r.runId}
                        type="button"
                        className="history-row"
                        onClick={() => openGraph(r)}
                      >
                        <div className="history-row-main">
                          <span className={`badge badge-${statusTone(r.status, false, r.detail)}`}>{statusLabel(r)}</span>
                          {tid && <code className="history-id">{tid}</code>}
                          <span className="history-title">
                            {cleanTitle(r)}
                            {reason && <span className="muted" style={{ display: "block", fontSize: 12 }}>{reason}</span>}
                          </span>
                        </div>
                        <div className="history-row-meta">
                          {p && <span className="badge badge-mono">R{p.riskLevel}</span>}
                          <span className="mono muted">{fmtMs(r.durationMs)}</span>
                          {r.totals?.inputTokens > 0 && (
                            <span className="mono muted">
                              {fmtNum(uncachedIn(r.totals))} / {fmtNum(r.totals.outputTokens)}
                            </span>
                          )}
                          <span className="muted">{fmtDate(r.startedAt)}</span>
                          <span className="history-arrow">Grafo →</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        {view === "detail" && selectedRun && (
          <div className="run-detail">
            <div className="run-banner">
              <div className="run-banner-left">
                <div className="row" style={{ marginBottom: 6, gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-back"
                    onClick={() => setView("live")}
                  >
                    ← En vivo
                  </button>
                  <select
                    className="select run-switcher"
                    value={selectedRun.runId}
                    onChange={(e) => {
                      const next = runs.find((x) => x.runId === e.target.value);
                      if (next) openGraph(next);
                    }}
                  >
                    {activeRuns.length > 0 && (
                      <optgroup label="Activas">
                        {activeRuns.map((r) => (
                          <option key={r.runId} value={r.runId}>
                            {isActiveRun(r) ? "● " : ""}
                            {extractTaskId(r) ? `${extractTaskId(r)} — ` : ""}
                            {cleanTitle(r).slice(0, 48)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {historyCount > 0 && (
                      <optgroup label="Historial">
                        {[...completedRuns, ...stoppedRuns].slice(0, 25).map((r) => (
                          <option key={r.runId} value={r.runId}>
                            [{statusLabel(r)}] {extractTaskId(r) ? `${extractTaskId(r)} — ` : ""}
                            {cleanTitle(r).slice(0, 42)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  <span className={`badge badge-${statusTone(selectedRun.status, selectedRun.openWaits?.length > 0, selectedRun.detail)}`}>
                    {statusLabel(selectedRun)}
                  </span>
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
                      PRs: {conf.status === "clear" ? "0 choques" : conf.status}
                    </span>
                  )}
                </div>

                <h2 className="run-title">{cleanTitle(selectedRun)}</h2>
                <FichaCard run={selectedRun} />
                {["stopped", "failed", "paused", "cancelled"].includes(selectedRun.status) && stopReason(selectedRun) && (
                  <div
                    className={`badge badge-${statusTone(selectedRun.status, false, selectedRun.detail)}`}
                    style={{ display: "inline-block", marginTop: 6, whiteSpace: "normal", textAlign: "left" }}
                  >
                    Motivo: {stopReason(selectedRun)}
                  </div>
                )}

                {selectedInfo && (
                  <div className="banner-stages">
                    {selectedInfo.stageSummaries.map((st, idx) => (
                      <React.Fragment key={st.id}>
                        <span className={`stage-chip stage-chip-${st.status}`}>
                          <strong>{st.label}</strong>
                          <span>
                            {st.status === "planned" ? "planificada" : `${st.done}/${st.total}`}
                          </span>
                        </span>
                        {idx < selectedInfo.stageSummaries.length - 1 && (
                          <span className="muted" style={{ fontSize: 11 }}>→</span>
                        )}
                      </React.Fragment>
                    ))}
                  </div>
                )}
              </div>

              <div className="run-banner-right">
                {selectedInfo && (
                  <div className="banner-kpis">
                    <div>
                      <span className="metric-lbl">Agente</span>
                      <strong className="mono">{selectedInfo.assignedAgent}</strong>
                    </div>
                    <div>
                      <span className="metric-lbl">Tiempo</span>
                      <strong className="mono">
                        {fmtMs(selectedInfo.elapsedMs)}
                        {isActiveRun(selectedRun) && (
                          <span className="muted"> · {selectedInfo.etaLabel}</span>
                        )}
                      </strong>
                    </div>
                    {selectedRun.totals?.inputTokens > 0 && (
                      <div>
                        <span className="metric-lbl">Tokens</span>
                        <strong className="mono">
                          {fmtNum(uncachedIn(selectedRun.totals))} in / {fmtNum(selectedRun.totals.outputTokens)} out
                        </strong>
                      </div>
                    )}
                  </div>
                )}
                {isActiveRun(selectedRun) && (
                  <button className="btn btn-danger" onClick={() => cancelRun(selectedRun.runId)}>
                    Parar
                  </button>
                )}
              </div>
            </div>

            <div className="flow-layout">
              <WorkflowGraph
                topology={topology}
                run={selectedRun}
                selectedStepId={selectedStepId}
                onSelectStep={setSelectedStepId}
                nowMs={nowMs}
              />
              <NodeDetailPanel
                topology={topology}
                run={selectedRun}
                selectedStepId={selectedStepId}
                onRefresh={fetchRuns}
                onToast={showToast}
              />
            </div>
          </div>
        )}

        {view === "detail" && !selectedRun && (
          <section className="empty-state">
            <div className="empty-icon">◇</div>
            <h2>Sin runs para mostrar</h2>
            <p className="muted">Lanza una tarea nueva para ver su grafo en tiempo real.</p>
            <button type="button" className="btn btn-primary" onClick={() => setShowNew(true)}>
              + Nueva tarea
            </button>
          </section>
        )}
      </main>

      {cancelTargetId && (
        <CancelRunModal
          runId={cancelTargetId}
          onClose={() => setCancelTargetId(null)}
          onConfirm={confirmCancelRun}
        />
      )}

      {showNew && (
        <NewTaskModal
          projects={projects}
          onClose={() => setShowNew(false)}
          onToast={showToast}
          onLaunched={(rid) => {
            setShowNew(false);
            fetchRuns();
            if (rid) {
              setSelectedRunId(rid);
              setSelectedStepId("tech-lead");
              setView("live");
            }
          }}
        />
      )}
    </div>
  );
}
