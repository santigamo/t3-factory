import React, { useEffect, useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { extractAsesorias, extractConflictos, extractPolitica, extractValidacion, fmtMs } from "@/lib/format.js";
import { FUERA_DE_ALCANCE_MOTIVOS, artifactLabel, artifactsForStep, artifactsOfRound, checkLogPath } from "@/lib/runDetail.js";
import FindingsForm from "./FindingsForm.jsx";
import ScopeForm, { ScopeItems } from "./ScopeForm.jsx";
import ReviewForm, { Answer, useQuestions } from "./ReviewForm.jsx";
import { StepStats } from "./Stats.jsx";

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

const EN_VUELTA = { nuevo: "nuevo en la segunda pasada", sin_arreglar: "la vuelta no lo arregló", sin_enviar: "no se envió a arreglar" };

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
              {h.archivo}:{h.linea} · {h.severidad}{h.llegoComo ? ` (llegó como ${h.llegoComo})` : ""}{h.tipo ? ` · ${h.tipo}` : ""}{h.tocaDiseno ? " · toca el diseño" : ""}{h.enVuelta ? ` · ${EN_VUELTA[h.enVuelta]}` : ""} · {[h.asiento, ...(h.tambien || [])].join(", ")}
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
      {value?.accion === "parar" && <p>Se paró el run.</p>}
      {value?.accion === "cerrar" && <p>Se cerró la tarea: ya estaba resuelta.</p>}
      {decisiones.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {decisiones.map((d) => (
            <li key={d.id}>
              {d.pregunta && <div>{d.pregunta}</div>}
              <div className="text-foreground">{d.respuesta}</div>
              {d.nota && <div>Nota: {d.nota}</div>}
            </li>
          ))}
        </ul>
      )}
      {value?.enviadaPor && <p>La envió {value.enviadaPor}.</p>}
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
          <Findings title="Menores que van de paso" items={r.menoresArreglar} />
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
      const before = (((run.children || []).find((c) => c.workflow === "pre-check") || run).result?.revision?.decisiones || []).find((d) => d.id === "pr-conflict" && d.alLanzar);
      return (
        <ul className="flex flex-col gap-1.5">
          {before && <li className="text-foreground">Decidido al lanzar: {before.respuesta}{before.nota ? `. ${before.nota}` : ""}</li>}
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
          {list.map((a, i) => (
            <li key={a.blockerId}>
              {list.length > 1 && <span className="text-foreground">Duda {i + 1}: </span>}
              {a.ok === false
                ? "sin segunda opinión: el asesor no pudo revisarlo"
                : a.sustituida
                  ? "sin segunda opinión: propuso algo que no es ninguna de las opciones"
                  : `${a.veredicto === "sobrebloqueo" ? "no hacía falta preguntar" : "hacía falta preguntar"} · confianza ${a.confianza}`}
              {a.sustituye && <div>Respondió {a.asesor} en lugar de {a.sustituye}.</div>}
              {a.ok !== false && !a.sustituida && <div className="text-foreground/90">Recomienda: {a.opcionRecomendada}</div>}
              {a.sustituida && a.opcionPropuesta && <div>Propuso: «{a.opcionPropuesta}»</div>}
              {a.contextoClave && <div className="mt-0.5">Contexto clave: {a.contextoClave}</div>}
              {settled.some((d) => d.id === a.blockerId) && <div className="text-foreground">Se siguió esa opción sin preguntarte.</div>}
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
          {r.desvios?.length > 0 && (
            <div>
              <Label>En qué se apartó del plan</Label>
              <Lines items={r.desvios.map((d) => `${d.plan ? `${d.plan} → ` : ""}${d.hecho}${d.motivo ? `. ${d.motivo}` : ""}`)} />
            </div>
          )}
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
      return r ? <Lines items={(r.asientos || []).map((a) => `${a.id} (${a.model}${a.sustituye ? ` en lugar de ${a.sustituye}` : ""}): ${a.ok ? `${a.hallazgos} hallazgos${a.sinRevisar?.length ? `. No leyó: ${a.sinRevisar.join(", ")}` : ""}` : `no respondió: ${a.error}`}`)} /> : null;
    case "filter-findings":
      if (!r) return null;
      return (
        <div className="flex flex-col gap-3">
          {r.arbolIntacto === false && <p className="text-destructive">El worktree cambió mientras se revisaba: la inspección no vale.</p>}
          {(r.asientos || []).filter((a) => !a.ok || a.sinRevisar?.length).map((a) => (
            <p key={a.id} className={a.aPrueba ? "text-muted-foreground" : "text-destructive"}>
              {a.id}{a.aPrueba ? " (a prueba)" : ""}: {a.ok ? `no leyó ${a.sinRevisar.join(", ")}` : `no respondió (${a.error})`}
            </p>
          ))}
          <Findings title="Arreglados" items={r.resueltos} />
          <Findings title="Aceptados" items={r.aceptados} />
          <Findings title="Graves confirmados" items={r.confirmados} />
          <Findings title="Graves sin comprobar" items={r.sinComprobar} />
          {Array.isArray(r.menores) ? (
            <>
              <Findings title="Rebajados a menor" items={r.menores.filter((h) => h.rebajado && !h.opcional)} />
              <Findings title="Menores que la vuelta no arregló" items={r.menores.filter((h) => h.opcional)} />
              <Findings title="Menores comprobados" items={r.menores.filter((h) => !h.rebajado && !h.opcional && h.tocaDiseno !== undefined)} />
              <Findings title="Menores (sin comprobar)" items={r.menores.filter((h) => !h.rebajado && !h.opcional && h.tocaDiseno === undefined)} />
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
    case "probar-trozos":
      if (r?.estado !== "comprobada") return null;
      return (
        <div className="flex flex-col gap-3">
          <p className="leading-relaxed text-foreground/90">
            La factory deshizo el cambio por partes y pasó sus tests cada vez: {r.detectadas} de {r.partes} hicieron fallar alguno.
            {r.sinProbar > 0 && ` ${r.sinProbar} quedaron sin probar por tiempo.`}
          </p>
          {r.sinCargar?.length > 0 && (
            <div>
              <Label>Los tests del cambio no cargan estos archivos</Label>
              <Lines items={r.sinCargar.map((x) => x.archivo)} />
            </div>
          )}
          {r.sinDetectar?.length > 0 && (
            <div>
              <Label>Nadie lo nota si se deshace ({r.sinDetectarTotal})</Label>
              <Lines items={r.sinDetectar.map((x) => `${x.archivo}:${x.linea} ${x.codigo}`)} />
              <p className="mt-2 text-muted-foreground">Es normal en una reorganización o un tipo. Los revisores miran si importa.</p>
            </div>
          )}
        </div>
      );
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

function Fold({ label, children }) {
  return (
    <details>
      <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">{label}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}

// The small checks behind "Validar el plan": one line each, what it looked at on demand.
const CHECK_LABEL = {
  "cargar-politica": "Política",
  "leer-plantilla-pr": "Plantilla del PR",
  "verificar-handoff": "Plan frente al repo",
  "verificar-handoff-2": "Plan corregido frente al repo",
  "aplicar-politica": "Riesgo y checks",
};

function CheckList({ members, ...rest }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {members
        .filter((m) => m.live)
        .map((m) => {
          const bad = m.status === "failed";
          return (
            <li key={m.id}>
              <details open={bad}>
                <summary className={cn("w-fit cursor-pointer hover:text-foreground", bad && "text-destructive")}>
                  <span className={bad ? undefined : "text-foreground"}>{CHECK_LABEL[m.id] || m.label}</span>
                  {m.summary ? ` · ${m.summary}` : ""}
                </summary>
                <div className="mt-1.5 border-l pl-3">
                  <StepContent step={m} {...rest} />
                </div>
              </details>
            </li>
          );
        })}
    </ul>
  );
}

// `step` is one of displaySteps: what it found, then its numbers, then the raw data, each a click further.
export default function StepBody({ step, run, artifacts: all, worktreeBranch, onOpenArtifact, onSubmitted }) {
  const { members, stats } = step;
  const waiting = step.status === "waiting";
  const files = members.flatMap((m) => {
    // Check logs get their own buttons next to each command; without a readable result, list them here.
    const listed = m.id === "checks" && Array.isArray(m.result?.results) && m.result.results.length > 0;
    return listed || m.status === "waiting" ? [] : artifactsForStep(m.id, artifactsOfRound(all, m.round), m.overwritten);
  });
  const readable = files.filter((p) => !p.endsWith(".json"));
  const json = files.filter((p) => p.endsWith(".json"));
  const raw = members.filter((m) => m.live && m.status !== "waiting");
  const rest = { run, onOpenArtifact, onSubmitted };
  return (
    <div className="flex flex-col gap-3 text-xs text-muted-foreground">
      {step.id === "validar-plan" ? (
        <CheckList members={members} artifacts={all} {...rest} />
      ) : (
        members
          .filter((m) => m.live || m.status === "waiting")
          .map((m) => <StepContent key={m.id} step={m} artifacts={artifactsOfRound(all, m.round)} {...rest} />)
      )}
      {step.files.length > 0 && <Paths paths={step.files} />}
      {step.id === "implement" && step.status === "running" && worktreeBranch && (
        <p>
          Rama <span className="font-mono text-[11px]">{worktreeBranch}</span>
        </p>
      )}
      {readable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {readable.map((p) => (
            <ArtifactButton key={p} path={p} onOpen={onOpenArtifact} />
          ))}
        </div>
      )}
      {stats && !waiting && (
        <Fold label="Estadísticas">
          <StepStats stats={stats} turns={step.turns} attempts={Math.max(...members.map((m) => m.attempts))} />
        </Fold>
      )}
      {raw.length > 0 && !waiting && (
        <Fold label="Detalles técnicos">
          <div className="flex flex-col gap-2">
            {json.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {json.map((p) => (
                  <ArtifactButton key={p} path={p} onOpen={onOpenArtifact} />
                ))}
              </div>
            )}
            {raw.map((m) => (
              <details key={m.id}>
                <summary className="w-fit cursor-pointer hover:text-foreground">
                  Datos en bruto de <span className="font-mono">{m.id}</span>
                </summary>
                <pre className="mt-1 max-h-72 overflow-auto bg-muted p-2 font-mono text-[11px] leading-snug">{JSON.stringify(m.live, null, 2)}</pre>
              </details>
            ))}
          </div>
        </Fold>
      )}
    </div>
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
