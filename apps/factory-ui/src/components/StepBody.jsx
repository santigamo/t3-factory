import React, { useEffect, useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { extractAsesorias, extractConflictos, extractPolitica, extractValidacion, fmtMs, fmtNum, stepMetricFacts, turnRows } from "@/lib/format.js";
import { FUERA_DE_ALCANCE_MOTIVOS, artifactLabel, artifactsForStep, artifactsOfRound, checkLogPath } from "@/lib/runDetail.js";
import FindingsForm from "./FindingsForm.jsx";
import ScopeForm, { ScopeItems } from "./ScopeForm.jsx";
import ReviewForm, { Answer, useQuestions } from "./ReviewForm.jsx";

function Label({ children }) {
  return <div className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{children}</div>;
}

function Paths({ paths, tone }) {
  if (!paths?.length) return null;
  return (
    <ul className="flex flex-col gap-0.5 font-mono text-[11px]">
      {paths.map((p) => (
        <li key={p} className={cn("break-all", tone === "bad" ? "text-destructive" : "text-foreground/80")}>
          {p}
        </li>
      ))}
    </ul>
  );
}

function Lines({ items, tone }) {
  if (!items?.length) return null;
  return (
    <ul className={cn("flex list-disc flex-col gap-1 pl-4", tone === "bad" ? "text-destructive" : tone === "warn" ? "text-amber-700 dark:text-amber-400" : "text-foreground/90")}>
      {items.map((t, i) => (
        <li key={i}>{t}</li>
      ))}
    </ul>
  );
}

function Findings({ title, items }) {
  if (!items?.length) return null;
  return (
    <div>
      <Label>
        {title} ({items.length})
      </Label>
      <ul className="flex flex-col gap-2">
        {items.map((h) => (
          <li key={h.id} className="min-w-0">
            <div className="text-foreground">{h.titulo}</div>
            <div className="font-mono text-[11px] break-all text-muted-foreground">
              {h.archivo}:{h.linea} · {h.severidad}{h.tocaDiseno ? " · toca el diseño" : ""} · {[h.asiento, ...(h.tambien || [])].join(", ")}
            </div>
            <p className="mt-0.5 text-foreground/90">{h.escenario}</p>
            {h.comprobacion && <p className="text-muted-foreground">Comprobación: {h.comprobacion}</p>}
            {h.nota && <p className="text-muted-foreground">Decisión: {h.nota}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ArtifactButton({ path, onOpen }) {
  return (
    <Button size="xs" variant="outline" onClick={() => onOpen(path)}>
      <FileText data-icon="inline-start" />
      {artifactLabel(path)}
    </Button>
  );
}

const NEGATIVE_TEST = { missing: "falta", present: "incluida" };

// After the review: what was decided and the side questions asked, so the record stays readable.
function ReviewOutcome({ run, result }) {
  const { questions } = useQuestions(run.runId);
  const value = result?.value && typeof result.value === "object" ? result.value : result;
  const decisiones = Array.isArray(value?.decisiones) ? value.decisiones : [];
  if (!value?.accion && !decisiones.length && !questions.length) return null;
  return (
    <div className="flex flex-col gap-3">
      {value?.accion && (
        <p>
          Decisión: <span className="text-foreground">{value.accion}</span>
        </p>
      )}
      {decisiones.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {decisiones.map((d) => (
            <li key={d.id}>
              <span className="font-mono text-foreground">{d.id}</span> {d.respuesta}
              {d.nota && <div>Nota: {d.nota}</div>}
            </li>
          ))}
        </ul>
      )}
      {questions.length > 0 && (
        <div className="flex flex-col gap-2">
          <Label>Preguntas que hiciste</Label>
          {questions.map((q) => (
            <Answer key={q.id} q={q} />
          ))}
        </div>
      )}
    </div>
  );
}

// What each step produced, in plain language first; raw data stays one click away.
function StepContent({ step, run, artifacts, onOpenArtifact, onSubmitted }) {
  const r = step.result && typeof step.result === "object" ? step.result : null;
  // Rounds of the scope widening share their body (`-2`, `-3`).
  switch (step.id.replace(/^((?:juzgar|asesorar|aplicar)-ampliacion|ampliar-alcance|implement-ampliado)-\d$/, "$1")) {
    case "ampliar-alcance": {
      if (step.status === "waiting") return <ScopeForm run={run} wait={step.id} onSubmitted={onSubmitted} />;
      const v = r?.value && typeof r.value === "object" ? r.value : r;
      return v?.accion ? <p>{v.accion === "ampliar" ? "Se amplió el alcance." : "No se amplió."}{v.nota ? ` Nota: ${v.nota}` : ""}</p> : null;
    }
    case "decidir-hallazgos": {
      if (step.status === "waiting") return <FindingsForm run={run} wait={step.id} onSubmitted={onSubmitted} />;
      const v = r?.value && typeof r.value === "object" ? r.value : r;
      return <Lines items={(v?.decisiones || []).map((d) => `${d.id}: ${d.accion}${d.nota ? `. ${d.nota}` : ""}`)} />;
    }
    case "aplicar-decisiones":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          <Findings title="Vuelven al Taller" items={[...(r.confirmados || []), ...(r.sinComprobar || [])].filter((h) => (r.arreglar || []).some((a) => a.id === h.id))} />
          <Findings title="Aceptados" items={r.aceptados} />
        </div>
      );
    case "juzgar-ampliacion":
      return r ? <ScopeItems items={r.items || []} /> : null;
    case "asesorar-ampliacion":
      return r ? <Lines items={(r.decisiones || []).map((d) => `${d.path}: ${d.veredicto.replaceAll("_", " ")}. ${d.explicacion}`)} /> : null;
    case "aplicar-ampliacion":
      return r ? <Paths paths={(r.scopeExpansions || []).map((e) => e.path)} /> : null;
    case "tech-lead":
    case "tech-lead-fix": {
      if (!r) return null;
      const fuera = r.veredicto === "fueraDeAlcance" ? r.fueraDeAlcance : null;
      return (
        <div className="flex flex-col gap-3">
          {fuera && (
            <div>
              <Label>Fuera de alcance{FUERA_DE_ALCANCE_MOTIVOS[fuera.motivo] ? ` · ${FUERA_DE_ALCANCE_MOTIVOS[fuera.motivo]}` : ""}</Label>
              <p className="text-foreground">{fuera.explicacion}</p>
              {fuera.siguientePaso && <p className="mt-1 text-muted-foreground">Para hacerla: {fuera.siguientePaso}</p>}
              {fuera.partes?.length > 0 && (
                <ol className="mt-2 flex list-decimal flex-col gap-1 pl-5">
                  {fuera.partes.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ol>
              )}
            </div>
          )}
          {r.confirmables?.length > 0 && (
            <div>
              <Label>Decidió por su cuenta ({r.confirmables.length})</Label>
              <ul className="flex flex-col gap-1.5">
                {r.confirmables.map((c) => (
                  <li key={c.id}>
                    <span className="text-foreground">{c.tema}:</span> {c.defaultElegido}
                    {c.motivo && <div className="text-muted-foreground">{c.motivo}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {r.notas?.length > 0 && (
            <div>
              <Label>Notas</Label>
              <Lines items={r.notas} />
            </div>
          )}
          {r.allowedPaths?.length > 0 && (
            <div>
              <Label>Rutas del plan</Label>
              <Paths paths={r.allowedPaths} />
            </div>
          )}
          {r.fuentesConsultadas?.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Fuentes consultadas ({r.fuentesConsultadas.length})</summary>
              <div className="mt-1">
                <Paths paths={r.fuentesConsultadas} />
              </div>
            </details>
          )}
        </div>
      );
    }
    case "verificar-handoff":
    case "verificar-handoff-2":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-2">
          <p>
            Revisadas {r.stats?.pathsChecked ?? 0} rutas, {r.stats?.scriptsChecked ?? 0} scripts y {r.stats?.commitsChecked ?? 0} commits del plan.
          </p>
          <Lines items={r.errores} tone="bad" />
          <Lines items={r.avisos} tone="warn" />
        </div>
      );
    case "aplicar-politica":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          {r.viabilidad?.ok === false && <Lines items={r.viabilidad.errores} tone="bad" />}
          <p>
            Rama base <span className="font-mono">{r.baseBranch}</span>
            {r.worker?.model ? (
              <>
                , implementa <span className="font-mono">{r.worker.model}</span>
              </>
            ) : null}
            .
          </p>
          {r.riskReasons?.length > 0 && (
            <div>
              <Label>Por qué este riesgo</Label>
              <Lines items={r.riskReasons} />
            </div>
          )}
          {r.requiredChecks?.length > 0 && (
            <div>
              <Label>Checks que tendrá que pasar</Label>
              <Paths paths={r.requiredChecks} />
            </div>
          )}
          {r.stayClearPaths?.length > 0 && (
            <div>
              <Label>No puede tocar</Label>
              <Paths paths={r.stayClearPaths} tone="bad" />
            </div>
          )}
        </div>
      );
    case "detectar-conflictos":
      if (!r) return null;
      if (!r.conflicts?.length) return r.error ? <p className="text-muted-foreground">{r.error}</p> : null;
      return (
        <ul className="flex flex-col gap-1.5">
          {r.conflicts.map((c) => (
            <li key={c.number}>
              <span className="text-foreground">PR #{c.number} · {c.title}</span>
              {c.parked && <div>Borrador sin actividad desde el {String(c.updatedAt).slice(0, 10)}</div>}
              <div className="font-mono text-[11px] break-all">{c.overlappingPaths?.join(", ")}</div>
            </li>
          ))}
        </ul>
      );
    case "advise-blockers": {
      const list = extractAsesorias(run);
      if (!list.length) return null;
      const settled = ((run.children || []).find((c) => c.workflow === "pre-check") || run).result?.decisionesAsesor || [];
      return (
        <ul className="flex flex-col gap-2">
          {list.map((a) => (
            <li key={a.blockerId}>
              <span className="font-mono text-foreground">{a.blockerId}</span>{" "}
              {a.ok === false
                ? "sin segunda opinión: el asesor no pudo revisarlo"
                : a.sustituida
                  ? "sin segunda opinión: propuso algo que no es ninguna de las opciones"
                  : `${a.veredicto === "sobrebloqueo" ? "posible sobrebloqueo" : "bloqueante real"} · confianza ${a.confianza}`}
              {a.ok !== false && !a.sustituida && <div className="text-foreground/90">Recomienda: {a.opcionRecomendada}</div>}
              {a.sustituida && a.opcionPropuesta && <div>Propuso: «{a.opcionPropuesta}»</div>}
              {a.contextoClave && <div className="mt-0.5">Contexto clave: {a.contextoClave}</div>}
              {settled.some((d) => d.id === a.blockerId) && <div className="text-foreground">Se siguió esa opción sin preguntarte: el otro PR está aparcado.</div>}
            </li>
          ))}
        </ul>
      );
    }
    case "revision-humana":
      if (step.status === "waiting") {
        return (
          <ReviewForm
            run={run}
            val={extractValidacion(run)}
            politica={extractPolitica(run)}
            conflictos={extractConflictos(run)}
            asesorias={extractAsesorias(run)}
            onSubmitted={onSubmitted}
          />
        );
      }
      return <ReviewOutcome run={run} result={r} />;
    case "prepare-worktree":
      if (!r) return null;
      return (
        <p>
          {r.reused ? "Reutilizó" : "Creó"} la rama <span className="font-mono">{r.branch}</span> desde{" "}
          <span className="font-mono">{r.baseBranch}</span> ({String(r.baseSha || "").slice(0, 7)}).
          <span className="mt-1 block font-mono text-[11px] break-all">{r.path}</span>
        </p>
      );
    case "implement":
    case "implement-ampliado":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          {r.resumen && <p className="leading-relaxed text-foreground/90">{r.resumen}</p>}
          {r.pruebasEjecutadas?.length > 0 && (
            <div>
              <Label>Pruebas que ejecutó</Label>
              <Paths paths={r.pruebasEjecutadas} />
            </div>
          )}
          {r.pruebaNegativa && typeof r.pruebaNegativa === "string" && (
            <div>
              <Label>Prueba negativa</Label>
              <p>{r.pruebaNegativa}</p>
            </div>
          )}
          {r.bloqueos?.length > 0 && (
            <div>
              <Label>Bloqueos</Label>
              <Lines items={r.bloqueos} tone="bad" />
            </div>
          )}
        </div>
      );
    case "preparar-inspeccion":
      return r ? <Lines items={[...(r.motivos || []), ...(r.seats || []).map((s) => `${s.id}: ${s.model?.model} (${(s.lenses || []).map((l) => l.split("/").pop()).join(", ")})`)]} /> : null;
    case "review-panel":
      return r ? <Lines items={(r.asientos || []).map((a) => `${a.id} (${a.model}): ${a.ok ? `${a.hallazgos} hallazgos${a.sinRevisar?.length ? `. No leyó: ${a.sinRevisar.join(", ")}` : ""}` : `no respondió: ${a.error}`}`)} /> : null;
    case "filter-findings":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          {r.arbolIntacto === false && <p className="text-destructive">El worktree cambió mientras se revisaba: la inspección no vale.</p>}
          {(r.asientos || []).filter((a) => !a.ok || a.sinRevisar?.length).map((a) => (
            <p key={a.id} className="text-destructive">
              {a.id}: {a.ok ? `no leyó ${a.sinRevisar.join(", ")}` : `no respondió (${a.error})`}
            </p>
          ))}
          <Findings title="Arreglados" items={r.resueltos} />
          <Findings title="Aceptados" items={r.aceptados} />
          <Findings title="Graves confirmados" items={r.confirmados} />
          <Findings title="Graves sin comprobar" items={r.sinComprobar} />
          {Array.isArray(r.menores) ? (
            <>
              <Findings title="Rebajados a menor" items={r.menores.filter((h) => h.rebajado)} />
              <Findings title="Menores (sin comprobar)" items={r.menores.filter((h) => !h.rebajado)} />
            </>
          ) : (
            r.menores > 0 && <p className="text-muted-foreground">Menores: {r.menores}. Están en el JSON.</p>
          )}
          {(r.descartados?.length ?? r.descartados) > 0 && <p className="text-muted-foreground">Descartados: {r.descartados?.length ?? r.descartados}. El motivo de cada uno está en el JSON.</p>}
        </div>
      );
    case "preparar-limpieza":
      return r?.archivos?.length ? <Paths paths={r.archivos} /> : null;
    case "cleanup":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          {r.resumen && <p className="leading-relaxed text-foreground/90">{r.resumen}</p>}
          <Lines items={(r.cambios || []).map((c) => `${c.path}: ${c.que}`)} />
        </div>
      );
    case "aplicar-limpieza":
      if (!r?.limpieza) return null;
      return r.limpieza.motivo ? <p className="text-muted-foreground">Se deshizo entera: {r.limpieza.motivo}.</p> : <Paths paths={r.limpieza.archivos} />;
    case "verify-diff":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          <Lines items={r.violations} tone="bad" />
          {r.changedPaths?.length > 0 && (
            <div>
              <Label>Archivos tocados ({r.changedPaths.length})</Label>
              <Paths paths={r.changedPaths} />
            </div>
          )}
          <Lines items={r.warnings} tone="warn" />
          {r.negativeTestStatus && r.negativeTestStatus !== "not-required" && (
            <p className="text-muted-foreground">Prueba negativa: {NEGATIVE_TEST[r.negativeTestStatus] || r.negativeTestStatus}</p>
          )}
        </div>
      );
    case "checks": {
      const list = Array.isArray(r?.results) ? r.results : [];
      if (!list.length) return null;
      return (
        <ul className="flex flex-col gap-2">
          {r.sinLimpieza && <li className="text-muted-foreground">Con la limpieza fallaba {r.sinLimpieza.command}: se deshizo y los checks corrieron otra vez.</li>}
          {r.reconstructed && (
            <li className="text-muted-foreground">T3 recortó el resultado de este paso; se rehízo desde el registro de eventos y los logs.</li>
          )}
          {list.map((c, i) => {
            const log = checkLogPath(i, artifacts, step.pass || 1, Boolean(c.retried));
            return (
              <li key={i} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn("font-mono", c.ok ? "text-foreground" : "text-destructive")}>{c.command}</span>
                  <span className="text-muted-foreground">
                    {c.ok ? "pasó" : c.timedOut ? "se pasó de tiempo" : `falló (exit ${c.exitCode})`} · {fmtMs(c.durationMs)}
                  </span>
                  {log && (
                    <Button size="xs" variant="ghost" onClick={() => onOpenArtifact(log)}>
                      Ver log
                    </Button>
                  )}
                </div>
                {!c.ok && (c.stderrTail || c.stdoutTail) && (
                  <pre className="max-h-48 overflow-auto bg-muted p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap text-foreground/90">
                    {(c.stderrTail || c.stdoutTail).slice(-2500)}
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      );
    }
    case "draft-pr": {
      if (!r) return null;
      if (r.ok === false) return <p className="text-destructive">{r.error}</p>;
      const p = r.publish;
      if (!p) return null;
      return (
        <div className="flex flex-col gap-1.5">
          {p.prUrl ? (
            <a href={p.prUrl} target="_blank" rel="noreferrer" className="inline-flex w-fit items-center gap-1 text-foreground underline underline-offset-2">
              PR #{p.prNumber} · {p.title}
              <ExternalLink aria-hidden="true" className="size-3" />
            </a>
          ) : (
            <p className="text-foreground">{p.title}</p>
          )}
          <p className="text-muted-foreground">
            <span className="font-mono">{p.branch}</span> → <span className="font-mono">{p.baseBranch}</span> · commit{" "}
            <span className="font-mono">{String(p.commitSha).slice(0, 12)}</span>
            {p.draft === false && " · ya no está en borrador"}
            {(p.commitReused || p.prReused) && " · reutilizado tras un reintento"}
          </p>
        </div>
      );
    }
    case "wait-ci": {
      if (!r) return null;
      const checks = Array.isArray(r.checks) ? r.checks : [];
      return (
        <div className="flex flex-col gap-2">
          {r.missing?.length > 0 && <p className="text-amber-700 dark:text-amber-400">Requeridos sin aparecer: {r.missing.join(", ")}</p>}
          {checks.length > 0 && (
            <ul className="flex flex-col gap-1">
              {checks.map((c) => (
                <li key={`${c.workflow || ""}/${c.name}`} className="flex flex-wrap items-center gap-2">
                  <span className={cn(c.state === "failing" ? "text-destructive" : c.state === "pending" ? "text-muted-foreground" : "text-foreground")}>
                    {c.state === "failing" ? "✗" : c.state === "pending" ? "…" : "✓"} {c.workflow ? `${c.workflow} › ` : ""}
                    {c.name}
                    {r.required?.includes(c.name) && <span className="text-muted-foreground"> (requerido)</span>}
                  </span>
                  {c.url && (
                    <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground">
                      ver <ExternalLink aria-hidden="true" className="size-3" />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="text-muted-foreground">
            Commit <span className="font-mono">{String(r.commitSha || "").slice(0, 12)}</span>
            {r.rounds > 1 && ` · ${r.rounds} lecturas`}
          </p>
        </div>
      );
    }
    case "fingerprint-after":
      if (!r || r.ok) return null;
      return <p className="text-destructive">Los checks cambiaron archivos del worktree: el diff validado ya no es el mismo.</p>;
    case "cargar-politica":
      if (!r) return null;
      if (r.error) return <p className="text-destructive">{r.error}</p>;
      return (
        <p>
          {r.source === "inferred" ? "Sin política propia: se dedujo del repo." : <span className="font-mono break-all">{r.source}</span>}
        </p>
      );
    default:
      return null;
  }
}

export default function StepBody({ step, run, artifacts: all, onOpenArtifact, onSubmitted }) {
  const artifacts = artifactsOfRound(all, step.round);
  // Check logs get their own buttons next to each command; without a readable result, list them here.
  const checksListed = step.id === "checks" && Array.isArray(step.result?.results) && step.result.results.length > 0;
  // While the review waits, its JSON is not yours yet: no artifact chips under the form.
  const files = checksListed || step.status === "waiting" ? [] : artifactsForStep(step.id, artifacts);
  const showRaw = step.live && step.status !== "waiting";
  const metrics = step.live?.metrics || null;
  const facts = [];
  if (step.durationMs != null) facts.push(fmtMs(step.durationMs));
  if (metrics) facts.push(...stepMetricFacts(metrics));
  else {
    if (step.model) facts.push(step.model);
    if (step.tokensIn || step.tokensOut) facts.push(`${fmtNum(step.tokensIn)} tokens nuevos de entrada, ${fmtNum(step.tokensOut)} de salida`);
  }
  if (step.attempts > 1) facts.push(`intento ${step.attempts}`);
  const rows = turnRows(metrics);
  return (
    <div className="flex flex-col gap-3 text-xs text-muted-foreground">
      <StepContent step={step} run={run} artifacts={artifacts} onOpenArtifact={onOpenArtifact} onSubmitted={onSubmitted} />
      {(files.length > 0 || showRaw) && (
        <div className="flex flex-wrap items-center gap-2">
          {files.map((p) => (
            <ArtifactButton key={p} path={p} onOpen={onOpenArtifact} />
          ))}
          {showRaw && (
            <details className="w-full">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Datos en bruto del paso</summary>
              <pre className="mt-1 max-h-72 overflow-auto bg-muted p-2 font-mono text-[11px] leading-snug">{JSON.stringify(step.live, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
      {facts.length > 0 && <p className="text-[11px] text-muted-foreground/80">{facts.join(" · ")}</p>}
      {rows.length > 0 && <TurnTable rows={rows} />}
    </div>
  );
}

// Every agent turn of the step: who ran it, how long, tokens, cache, context, tools and speed.
// "—" means the provider did not record it (e.g. Antigravity has no honest speed).
function TurnTable({ rows }) {
  return (
    <details className="text-[11px]">
      <summary className="w-fit cursor-pointer text-muted-foreground/80 hover:text-foreground">
        Detalle por turno ({rows.length})
      </summary>
      <div className="mt-1.5 overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-left tabular-nums">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              {["#", "Proveedor · modelo", "Duración", "Entrada nueva", "Salida", "Caché", "Contexto", "Herramientas", "Velocidad"].map((h) => (
                <th key={h} scope="col" className="py-1 pr-3 font-normal whitespace-nowrap">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-border/50 align-top">
                <td className="py-1 pr-3">{r.n}</td>
                <td className="py-1 pr-3 text-foreground/80">
                  {r.who}
                  {r.part && <span className="block text-muted-foreground">{r.part}</span>}
                  {r.options && <span className="block text-muted-foreground">{r.options}</span>}
                  {r.status && r.status !== "completed" && <span className="block text-amber-700 dark:text-amber-400">{r.status}</span>}
                </td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.duration}</td>
                <td className="py-1 pr-3 whitespace-nowrap" title={r.noUsage ? "El proveedor no registró el uso de este turno" : undefined}>
                  {r.input}
                </td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.output}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.cache}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.context}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.tools}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{r.speed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function DiffText({ text }) {
  return (
    <code className="block font-mono text-[11px] leading-snug whitespace-pre-wrap break-words">
      {text.split("\n").map((line, i) => (
        <span
          key={i}
          className={cn(
            "block",
            line.startsWith("+") && !line.startsWith("+++") && "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
            line.startsWith("-") && !line.startsWith("---") && "bg-red-500/10 text-red-800 dark:text-red-300",
            line.startsWith("@@") && "text-sky-700 dark:text-sky-400",
            (line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---")) && "font-medium text-foreground",
          )}
        >
          {line || " "}
        </span>
      ))}
    </code>
  );
}

// Side panel that shows one run artifact (diff, check log, JSON).
export function ArtifactSheet({ runId, path, onClose }) {
  const [state, setState] = useState({ status: "idle" });
  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    setState({ status: "loading" });
    fetch(`/api/artifact?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent(path)}`, { signal: ctrl.signal })
      .then(async (r) => {
        const d = await r.json();
        setState(r.ok ? { status: "ok", ...d } : { status: "error", error: d.error || "No se pudo leer" });
      })
      .catch((err) => {
        if (err?.name !== "AbortError") setState({ status: "error", error: "Sin conexión con el servidor" });
      });
    return () => ctrl.abort();
  }, [runId, path]);
  const isPatch = path?.endsWith(".patch");
  let text = state.text || "";
  if (path?.endsWith(".json")) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // keep as is
    }
  }
  return (
    <Sheet open={Boolean(path)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-3xl data-[side=right]:sm:max-w-3xl">
        <SheetHeader className="border-b">
          <SheetTitle>{path ? artifactLabel(path) : ""}</SheetTitle>
          <SheetDescription className="font-mono break-all">
            {path}
            {state.status === "ok" && state.truncated ? " · se muestran los primeros 512 KB" : ""}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {state.status === "loading" && <p className="text-muted-foreground">Cargando…</p>}
          {state.status === "error" && <p className="text-destructive">{state.error}</p>}
          {state.status === "ok" &&
            (isPatch ? (
              <DiffText text={text} />
            ) : (
              <pre className="font-mono text-[11px] leading-snug whitespace-pre-wrap">{text}</pre>
            ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}
