import React, { useEffect, useState } from "react";
import FichaCard from "./FichaCard.jsx";
import {
  extractAsesorias,
  extractConflictos,
  extractPolitica,
  extractValidacion,
  extractVerificacion,
  findStep,
  fmtDate,
  fmtMs,
  fmtNum,
  normalizeBloqueantes,
  uncachedIn,
} from "../lib/format.js";

function richText(text) {
  return String(text ?? "");
}

function HumanReviewForm({ run, val, politica, conflictos, asesorias, onSubmitted }) {
  const bloqueantes = normalizeBloqueantes(val, conflictos);
  const adviceById = Object.fromEntries((asesorias || []).map((a) => [a.blockerId, a]));
  const waitObj = (run.openWaits || []).find((w) => w.name === "revision-humana") || (run.openWaits || [])[0];
  const isYaResuelto = val?.veredicto === "yaResuelto";
  const hasAllowedPaths = Array.isArray(politica?.allowedPaths) && politica.allowedPaths.length > 0;
  const [decisions, setDecisions] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const init = {};
    for (const b of bloqueantes) {
      init[b.id] = { choice: "", note: "", calidad: "" };
    }
    setDecisions(init);
    setError("");
    // Reset cleanly whenever runId changes (no state leak between runs sharing IDs like B1 / pr-conflict)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.runId]);

  const answered = bloqueantes.filter((b) => decisions[b.id]?.choice).length;
  const allReady = bloqueantes.length === 0 || answered === bloqueantes.length;
  const hasNeonAdvice = bloqueantes.some((b) => adviceById[b.id]?.opcionRecomendada);

  const markRecs = () => {
    const next = { ...decisions };
    for (const b of bloqueantes) {
      const adv = adviceById[b.id];
      const pick = adv?.opcionRecomendada || b.recomendada;
      if (pick) {
        next[b.id] = {
          ...(next[b.id] || { calidad: "" }),
          choice: pick,
          note: (next[b.id]?.note || adv?.respuestaSugerida || ""),
        };
      }
    }
    setDecisions(next);
  };

  const send = async (accion) => {
    if (!waitObj) return;
    setSubmitting(true);
    setError("");
    try {
      const targetRunId = waitObj.waitRunId || run.runId;
      const body =
        waitObj.name === "revision-humana"
          ? {
              runId: targetRunId,
              rootRunId: run.runId,
              wait: "revision-humana",
              value: {
                accion,
                decisiones: bloqueantes.map((b) => {
                  const dec = decisions[b.id] || {};
                  const matchedOpt = Array.isArray(b.optionIds)
                    ? b.optionIds.find((o) => o.label === dec.choice || o.id === dec.optionId)
                    : null;
                  return {
                    id: b.id,
                    ...(matchedOpt ? { optionId: matchedOpt.id } : {}),
                    pregunta: b.pregunta,
                    respuesta: matchedOpt ? matchedOpt.label : dec.choice || "",
                    nota: dec.note || "",
                    ...(dec.calidad ? { calidad: dec.calidad } : {}),
                  };
                }),
              },
              feedback: bloqueantes.map((b) => {
                const dec = decisions[b.id] || {};
                const adv = adviceById[b.id];
                return {
                  id: b.id,
                  tlRecomendada: b.recomendada || null,
                  neonRecomendada: adv?.opcionRecomendada || null,
                  neonVeredicto: adv?.veredicto || null,
                  respuestaFinal: dec.choice || "",
                  calidad: dec.calidad || null,
                };
              }),
            }
          : null;

      if (body) {
        const res = await fetch("/api/signal-raw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || "Error enviando revisión");
      } else {
        const res = await fetch("/api/signal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: targetRunId,
            wait: waitObj.name,
            choice: accion === "parar" ? "parar" : waitObj.choices?.[0] || "seguir-asi",
          }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || "Error enviando señal");
      }
      onSubmitted(accion);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  if (!waitObj) {
    return (
      <div className="muted">
        {bloqueantes.length === 0
          ? "No se requirió revisión humana en este run."
          : "Revisión humana ya completada o run finalizado."}
      </div>
    );
  }

  return (
    <div className="stack">
      <FichaCard run={run} />
      <div className="row" style={{ justifyContent: "space-between" }}>
        <strong>
          {answered} / {bloqueantes.length} decisiones listas
        </strong>
        {(hasNeonAdvice || bloqueantes.some((b) => b.recomendada)) && (
          <button type="button" className="btn" onClick={markRecs}>
            {hasNeonAdvice ? "Usar recomendadas de Neon" : "Marcar recomendadas"}
          </button>
        )}
      </div>

      {bloqueantes.map((b, i) => {
        const cur = decisions[b.id] || { choice: "", note: "" };
        const adv = adviceById[b.id] || null;
        return (
          <div key={b.id} className={`blocker-card ${cur.choice ? "answered" : ""}`}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
              <div className="blocker-q">
                {i + 1}. {b.pregunta}
              </div>
              <span className="badge badge-mono">{b.id}</span>
            </div>
            {b.consecuencia && (
              <div className="blocker-risk">
                <strong>Riesgo si se elige mal:</strong> {b.consecuencia}
              </div>
            )}
            {adv && (
              <div className={`advisor-box ${adv.veredicto === "sobrebloqueo" ? "advisor-soft" : ""}`}>
                <div className="row" style={{ justifyContent: "space-between", gap: 6 }}>
                  <span className="advisor-kicker">
                    Neon · confianza {adv.confianza}
                  </span>
                  <span className={`badge ${adv.veredicto === "sobrebloqueo" ? "badge-ok" : "badge-warn"}`}>
                    {adv.veredicto === "sobrebloqueo" ? "Posible sobrebloqueo" : "Bloqueante real"}
                  </span>
                </div>
                {adv.contextoClave && (
                  <div className="advisor-ctx">
                    <strong>Contexto:</strong> {adv.contextoClave}
                  </div>
                )}
                <div className="advisor-exp">{adv.explicacion}</div>
                {adv.evidencias?.length > 0 && (
                  <details className="mini-drawer" style={{ padding: "4px 8px" }}>
                    <summary style={{ fontSize: 11 }}>Evidencias verificadas ({adv.evidencias.length})</summary>
                    <ul className="clean-list" style={{ marginTop: 4, fontSize: 11 }}>
                      {adv.evidencias.map((ev, j) => <li key={j}><code>{ev}</code></li>)}
                    </ul>
                  </details>
                )}
              </div>
            )}
            {!adv && b.contexto && <div className="muted">{richText(b.contexto)}</div>}
            <div className="opts-col">
              {b.opciones.map((op) => {
                const isNeonRec = adv?.opcionRecomendada === op;
                const isTlRec = b.recomendada === op;
                return (
                  <button
                    key={op}
                    type="button"
                    className={`opt-btn ${cur.choice === op ? "selected" : ""}`}
                    onClick={() =>
                      setDecisions({
                        ...decisions,
                        [b.id]: {
                          ...cur,
                          choice: op,
                          note: cur.note || (isNeonRec ? adv?.respuestaSugerida || "" : ""),
                        },
                      })
                    }
                  >
                    <span>{op}</span>
                    <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                      {isNeonRec && <span className="badge badge-info">NEON</span>}
                      {isTlRec && !isNeonRec && <span className="badge badge-ok">TL</span>}
                      {isTlRec && isNeonRec && <span className="badge badge-ok">REC</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            <input
              type="text"
              className="input"
              placeholder="Nota opcional para esta decisión…"
              value={cur.note}
              onChange={(e) => setDecisions({ ...decisions, [b.id]: { ...cur, note: e.target.value } })}
            />
            <div className="feedback-row">
              <span className="muted" style={{ fontSize: 10.5, fontWeight: 600 }}>¿Bloqueo útil?</span>
              {[
                { key: "necesario", label: "Necesario" },
                { key: "resoluble_agente", label: "Resoluble por IA" },
                { key: "incorrecto", label: "Incorrecto" },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`fb-pill ${cur.calidad === opt.key ? `fb-active fb-${opt.key}` : ""}`}
                  onClick={() =>
                    setDecisions({
                      ...decisions,
                      [b.id]: { ...cur, calidad: cur.calidad === opt.key ? "" : opt.key },
                    })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        );
      })}

      {!hasAllowedPaths && (
        <div className="badge badge-warn">
          Sin allowedPaths: no se puede implementar en este estado (cierra como resuelto o para).
        </div>
      )}

      {error && <div className="badge badge-danger">{error}</div>}

      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn btn-danger" disabled={submitting} onClick={() => send("parar")}>
          Parar
        </button>
        {isYaResuelto && (
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => send("cerrar")}>
            Cerrar como resuelto
          </button>
        )}
        <button
          type="button"
          className={`btn ${isYaResuelto ? "" : "btn-primary"}`}
          disabled={!allReady || !hasAllowedPaths || submitting}
          onClick={() => send("implementar")}
        >
          {submitting ? "Enviando…" : "Implementar"}
        </button>
      </div>
    </div>
  );
}

export default function NodeDetailPanel({ topology, run, selectedStepId, onRefresh, onToast }) {
  const stepMeta = useMemoFind(topology, selectedStepId);
  const liveStep = findStep(run, selectedStepId);
  const val = extractValidacion(run);
  const pol = extractPolitica(run);
  const conf = extractConflictos(run);
  const ver = extractVerificacion(run);
  const asesorias = extractAsesorias(run);
  const [artifacts, setArtifacts] = useState([]);

  useEffect(() => {
    if (!run?.runId) return;
    fetch(`/api/artifacts?runId=${encodeURIComponent(run.runId)}`)
      .then((r) => (r.ok ? r.json() : { artifacts: [] }))
      .then((d) => setArtifacts(Array.isArray(d.artifacts) ? d.artifacts : []))
      .catch(() => setArtifacts([]));
  }, [run?.runId, run?.updatedAt]);

  if (!stepMeta) {
    return (
      <div className="inspector">
        <div className="muted">Haz clic en cualquier nodo del grafo para inspeccionar su detalle en tiempo real.</div>
      </div>
    );
  }

  const m = liveStep?.metrics;
  const cachePct = m?.inputTokens ? Math.round((m.cachedInputTokens / m.inputTokens) * 100) : 0;

  return (
    <div className="inspector">
      <div className="inspector-head">
        <div>
          <div className="row" style={{ marginBottom: 4 }}>
            <span className="badge badge-mono">{selectedStepId}</span>
            <span className={`badge ${liveStep?.status === "completed" ? "badge-ok" : liveStep?.status === "running" ? "badge-info" : "badge-muted"}`}>
              {liveStep?.status || (stepMeta.stageStatus === "planned" ? "planificado" : "pendiente")}
            </span>
          </div>
          <h3 style={{ margin: 0, fontSize: 16 }}>{stepMeta.label}</h3>
          <div className="muted" style={{ fontSize: 12 }}>{stepMeta.description}</div>
        </div>
      </div>

      {liveStep && (
        <div className="metrics-strip">
          <div>
            <span className="metric-lbl">Duración</span>
            <strong>{fmtMs(liveStep.durationMs)}</strong>
          </div>
          <div>
            <span className="metric-lbl">Intento</span>
            <strong>{liveStep.attempts}</strong>
          </div>
          {m?.inputTokens ? (
            <>
              <div>
                <span className="metric-lbl">Tokens nuevos</span>
                <strong>{fmtNum(uncachedIn(m))}</strong>
              </div>
              <div>
                <span className="metric-lbl">Caché / Out</span>
                <strong>{cachePct}% / {fmtNum(m.outputTokens)}</strong>
              </div>
            </>
          ) : (
            <div>
              <span className="metric-lbl">Tokens</span>
              <strong>0 tok</strong>
            </div>
          )}
        </div>
      )}

      {(selectedStepId === "tech-lead" || selectedStepId === "tech-lead-fix") && val && (
        <div className="stack">
          <div className="row">
            <span className="muted">Veredicto:</span>
            <span className={`badge ${val.veredicto === "implementar" ? "badge-ok" : "badge-warn"}`}>
              {val.veredicto || "—"}
            </span>
            {m?.models?.[0] && <span className="badge badge-mono">{m.models[0]}</span>}
          </div>
          {val.confirmables?.length > 0 && (
            <div>
              <div className="subhead">Confirmables fijados ({val.confirmables.length})</div>
              <ul className="clean-list">
                {val.confirmables.map((c) => (
                  <li key={c.id}>
                    <strong>{c.tema}:</strong> {c.defaultElegido}
                    <div className="muted">{c.motivo}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {val.notas?.length > 0 && (
            <div>
              <div className="subhead">Notas ({val.notas.length})</div>
              <ul className="clean-list">
                {val.notas.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </div>
          )}
          {val.fuentesConsultadas?.length > 0 && (
            <details className="mini-drawer">
              <summary>Fuentes consultadas ({val.fuentesConsultadas.length})</summary>
              <ul className="clean-list" style={{ marginTop: 8 }}>
                {val.fuentesConsultadas.map((f, i) => (
                  <li key={i}><code>{f}</code></li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {(selectedStepId === "verificar-handoff" || selectedStepId === "verificar-handoff-2") && (liveStep?.result || ver) && (() => {
        const vr = liveStep?.result || ver;
        return (
          <div className="stack">
            <div className="row">
              <span className={`badge ${vr.ok ? "badge-ok" : "badge-danger"}`}>{vr.ok ? "Lint OK" : "Errores"}</span>
              <span className="muted">{vr.stats?.pathsChecked ?? 0} rutas · {vr.stats?.commitsChecked ?? 0} commits · {vr.stats?.scriptsChecked ?? 0} scripts · {vr.stats?.bytes ?? 0} B</span>
            </div>
            {vr.errores?.length > 0 && (
              <ul className="clean-list" style={{ color: "var(--danger)" }}>
                {vr.errores.map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            )}
            {vr.avisos?.length > 0 && (
              <ul className="clean-list" style={{ color: "var(--warn)" }}>
                {vr.avisos.map((a, i) => <li key={i}>{a}</li>)}
              </ul>
            )}
          </div>
        );
      })()}

      {selectedStepId === "aplicar-politica" && pol && (
        <div className="stack">
          <div className="row">
            <span className={`badge ${pol.riskLevel >= 2 ? "badge-warn" : "badge-ok"}`}>Riesgo {pol.riskLevel}</span>
            <span className="badge badge-mono">{pol.baseBranch}</span>
            <span className="badge badge-mono">{pol.worker?.model}</span>
            {pol.policySource && <span className="badge badge-mono muted" title={pol.policySource}>{pol.policySource.split("/").slice(-2).join("/")}</span>}
          </div>
          {pol.riskReasons?.length > 0 && (
            <div className="row">{pol.riskReasons.map((r, i) => <span key={i} className="badge badge-warn">{r}</span>)}</div>
          )}
          <div>
            <div className="subhead">Checks obligatorios</div>
            <div className="row">{(pol.requiredChecks || []).map((c) => <code key={c}>{c}</code>)}</div>
          </div>
          <div>
            <div className="subhead">Permitidos ({pol.allowedPaths?.length || 0})</div>
            <div className="row">{(pol.allowedPaths || []).map((p) => <span key={p} className="badge badge-ok badge-mono">{p}</span>)}</div>
          </div>
          {pol.stayClearPaths?.length > 0 && (
            <div>
              <div className="subhead">No tocar ({pol.stayClearPaths.length})</div>
              <div className="row">{pol.stayClearPaths.map((p) => <span key={p} className="badge badge-danger badge-mono">{p}</span>)}</div>
            </div>
          )}
        </div>
      )}

      {selectedStepId === "detectar-conflictos" && conf && (
        <div className="stack">
          <div className="row">
            <span className={`badge ${conf.status === "clear" ? "badge-ok" : conf.status === "conflict" ? "badge-danger" : "badge-warn"}`}>
              {conf.status === "clear" ? `Sin colisiones (${conf.openPrCount ?? 0} PRs)` : conf.status === "conflict" ? `${conf.conflicts.length} colisión(es)` : "Sin verificar"}
            </span>
          </div>
          {conf.conflicts?.map((c) => (
            <div key={c.number} className="blocker-card">
              <strong>PR #{c.number} · {c.title}</strong>
              <div className="muted"><code>{c.branch}</code> → {c.overlappingPaths.join(", ")}</div>
            </div>
          ))}
          {conf.error && <div className="muted">{conf.error}</div>}
        </div>
      )}

      {selectedStepId === "prepare-worktree" && liveStep?.result && (
        <div className="stack">
          <div className="row">
            <span className="badge badge-ok">{liveStep.result.reused ? "Reutilizado" : "Creado"}</span>
            <span className="badge badge-mono">{liveStep.result.branch}</span>
            <span className="badge badge-mono">base: {liveStep.result.baseBranch}</span>
            {liveStep.result.depsInstalled && <span className="badge badge-info">deps instaladas</span>}
          </div>
          <div>
            <div className="subhead">Worktree aislado</div>
            <code style={{ wordBreak: "break-all" }}>{liveStep.result.path}</code>
          </div>
          <div>
            <div className="subhead">Base SHA</div>
            <code>{liveStep.result.baseSha}</code>
          </div>
        </div>
      )}

      {selectedStepId === "implement" && liveStep?.result && (
        <div className="stack">
          <div className="row">
            <span className={`badge ${liveStep.result.estado === "implementado" ? "badge-ok" : "badge-danger"}`}>
              {liveStep.result.estado || "—"}
            </span>
            {m?.models?.[0] && <span className="badge badge-mono">{m.models[0]}</span>}
          </div>
          {liveStep.result.resumen && <div>{liveStep.result.resumen}</div>}
          {liveStep.result.pruebasEjecutadas?.length > 0 && (
            <div>
              <div className="subhead">Pruebas ejecutadas</div>
              <ul className="clean-list">
                {liveStep.result.pruebasEjecutadas.map((t, i) => <li key={i}><code>{t}</code></li>)}
              </ul>
            </div>
          )}
          {liveStep.result.bloqueos?.length > 0 && (
            <div>
              <div className="subhead">Bloqueos</div>
              <ul className="clean-list" style={{ color: "var(--danger)" }}>
                {liveStep.result.bloqueos.map((b, i) => <li key={i}>{b}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}

      {selectedStepId === "verify-diff" && liveStep?.result && (
        <div className="stack">
          <div className="row">
            <span className={`badge ${liveStep.result.ok ? "badge-ok" : "badge-danger"}`}>
              {liveStep.result.ok ? "Alcance OK" : "Violaciones"}
            </span>
            <span className="badge badge-mono">
              neg: {liveStep.result.negativeTestStatus}
            </span>
          </div>
          {liveStep.result.changedPaths?.length > 0 && (
            <div>
              <div className="subhead">Archivos tocados ({liveStep.result.changedPaths.length})</div>
              <div className="row">
                {liveStep.result.changedPaths.map((p) => (
                  <span key={p} className="badge badge-ok badge-mono">{p}</span>
                ))}
              </div>
            </div>
          )}
          {liveStep.result.violations?.length > 0 && (
            <ul className="clean-list" style={{ color: "var(--danger)" }}>
              {liveStep.result.violations.map((v, i) => <li key={i}>{v}</li>)}
            </ul>
          )}
          {liveStep.result.warnings?.length > 0 && (
            <ul className="clean-list" style={{ color: "var(--warn)" }}>
              {liveStep.result.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
          {liveStep.result.fingerprint && (
            <div className="muted mono" style={{ fontSize: 11 }}>
              fp: {liveStep.result.fingerprint.slice(0, 16)}…
            </div>
          )}
        </div>
      )}

      {selectedStepId === "checks" && liveStep?.result && (
        <div className="stack">
          <div className="row">
            <span className={`badge ${liveStep.result.ok ? "badge-ok" : "badge-danger"}`}>
              {liveStep.result.ok ? "Checks OK" : "Check fallido"}
            </span>
          </div>
          {(liveStep.result.results || []).map((cr, idx) => (
            <div key={idx} className="blocker-card">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <code>{cr.command}</code>
                <span className={`badge ${cr.ok ? "badge-ok" : "badge-danger"}`}>
                  {cr.ok ? "OK" : cr.timedOut ? "TIMEOUT" : `exit ${cr.exitCode}`} · {fmtMs(cr.durationMs)}
                </span>
              </div>
              {!cr.ok && (cr.stderrTail || cr.stdoutTail) && (
                <pre style={{ margin: 0, maxHeight: 200, overflow: "auto", fontSize: 10.5 }}>
                  {(cr.stderrTail || cr.stdoutTail).slice(-2500)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {selectedStepId === "advise-blockers" && (
        <div className="stack">
          {asesorias.length === 0 ? (
            <div className="muted">No se requirió asesoría de Neon en este run.</div>
          ) : (
            asesorias.map((adv) => (
              <div key={adv.blockerId} className={`advisor-box ${adv.veredicto === "sobrebloqueo" ? "advisor-soft" : ""}`}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <span className="badge badge-mono">{adv.blockerId}</span>
                  <span className={`badge ${adv.veredicto === "sobrebloqueo" ? "badge-ok" : "badge-warn"}`}>
                    {adv.veredicto === "sobrebloqueo" ? "Posible sobrebloqueo" : "Bloqueante real"} · {adv.confianza}
                  </span>
                </div>
                <div className="advisor-ctx"><strong>Recomendación:</strong> {adv.opcionRecomendada}</div>
                {adv.contextoClave && <div className="advisor-ctx"><strong>Contexto:</strong> {adv.contextoClave}</div>}
                <div className="advisor-exp">{adv.explicacion}</div>
              </div>
            ))
          )}
        </div>
      )}

      {selectedStepId === "revision-humana" && (
        <HumanReviewForm
          key={run.runId}
          run={run}
          val={val}
          politica={pol}
          conflictos={conf}
          asesorias={asesorias}
          onSubmitted={(accion) => {
            onToast(accion === "cerrar" ? "Cerrado como ya resuelto" : accion === "parar" ? "Run detenido" : "Respuestas enviadas");
            onRefresh();
          }}
        />
      )}

      {liveStep && (
        <details className="mini-drawer">
          <summary>JSON del paso ({fmtDate(liveStep.startedAt)})</summary>
          <pre>{JSON.stringify(liveStep, null, 2)}</pre>
        </details>
      )}

      {artifacts.length > 0 && (
        <details className="mini-drawer">
          <summary>Artefactos locales ({artifacts.length})</summary>
          <ul className="clean-list" style={{ marginTop: 6, fontSize: 11.2 }}>
            {artifacts.map((a) => (
              <li key={a.path} className="row" style={{ justifyContent: "space-between" }}>
                <code>{a.path}</code>
                <span className="muted mono">{a.bytes} B</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function useMemoFind(topology, stepId) {
  if (!topology?.stages || !stepId) return null;
  for (const stage of topology.stages) {
    for (const s of stage.steps || []) {
      if (s.id === stepId) return { ...s, stageLabel: stage.label, stageStatus: stage.status };
    }
  }
  return null;
}
