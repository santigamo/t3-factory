import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, ExternalLink, LoaderCircle, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { normalizeBloqueantes } from "@/lib/format.js";
import { MiniMarkdown } from "@/lib/miniMarkdown.jsx";

const CALIDAD = [
  { key: "necesario", label: "Sí" },
  { key: "resoluble_agente", label: "No, lo resolvía la IA" },
  { key: "incorrecto", label: "No, la duda estaba mal" },
];

// Side questions for one run: asked in their own T3 thread, answered here.
export function useQuestions(runId) {
  const [questions, setQuestions] = useState([]);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const latest = useRef([]);

  useEffect(() => {
    latest.current = [];
    setQuestions([]);
  }, [runId]);

  // One request at a time; the next one is scheduled when this one ends, even if it failed,
  // as long as a question is still waiting. Slower while the tab is hidden.
  useEffect(() => {
    if (!runId) return;
    const ctrl = new AbortController();
    let timer = null;
    let failures = 0;
    const load = async () => {
      let ok = false;
      try {
        const r = await fetch(`/api/questions?runId=${encodeURIComponent(runId)}`, { signal: ctrl.signal });
        const d = r.ok ? await r.json() : null;
        if (ctrl.signal.aborted) return;
        if (d && Array.isArray(d.questions)) {
          ok = true;
          latest.current = d.questions;
          setQuestions(d.questions);
        }
      } catch {
        if (ctrl.signal.aborted) return;
      }
      if (ctrl.signal.aborted) return;
      failures = ok ? 0 : failures + 1;
      const pending = latest.current.some((q) => q.status === "thinking" || q.status === "needs_input");
      // A failed read says nothing about the questions: retry a few times even if none looked pending.
      if (pending || (!ok && failures <= 5)) timer = setTimeout(load, document.hidden ? 15000 : 4000);
    };
    load();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [runId, tick]);

  return { questions, reload };
}

export function Answer({ q }) {
  return (
    <div className="border-l-2 border-border pl-3">
      <p className="text-xs font-medium text-foreground">{q.question}</p>
      {q.status === "thinking" && (
        <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          Investigando el repo para responder…
        </p>
      )}
      {q.status === "needs_input" && (
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">El agente te ha hecho una pregunta. Contéstale en su hilo de T3.</p>
      )}
      {q.status === "failed" && <p className="mt-1 text-xs text-destructive">No hubo respuesta. Prueba a preguntar de nuevo.</p>}
      {q.answer && (
        <div className="mt-1 text-xs leading-relaxed text-foreground/90">
          <MiniMarkdown text={q.answer} />
        </div>
      )}
      {/^https:\/\//.test(q.link || "") && (
        <a
          href={q.link}
          target="_blank"
          rel="noreferrer"
          className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          Seguir en T3 <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

export function AskBox({ runId, blockerId, questions, onAsked }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mine = questions.filter((q) => (q.blockerId || null) === (blockerId || null));

  const ask = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId, blockerId, question: text }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "No se pudo preguntar");
      setText("");
      setOpen(false);
      onAsked();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {mine.map((q) => (
        <Answer key={q.id} q={q} />
      ))}
      {open ? (
        <div className="flex flex-col gap-2">
          <Textarea
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) ask();
            }}
            placeholder="¿Qué necesitas saber para decidir? Se responde en un hilo aparte que no toca el run."
            className="min-h-16 text-xs"
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button size="sm" variant="outline" disabled={busy || !text.trim()} onClick={ask}>
              {busy ? "Enviando…" : "Preguntar"}
            </Button>
          </div>
        </div>
      ) : (
        <Button size="xs" variant="ghost" className="self-start text-muted-foreground" onClick={() => setOpen(true)}>
          <MessageCircleQuestion data-icon="inline-start" />
          {mine.length ? "Preguntar otra cosa" : blockerId ? "Preguntar sobre esto" : "Preguntar sobre la tarea"}
        </Button>
      )}
    </div>
  );
}

function Disclosure({ label, children }) {
  return (
    <details className="group/disclosure text-xs">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform group-open/disclosure:rotate-90" aria-hidden="true" />
        {label}
      </summary>
      <div className="mt-1.5 ml-[7px] flex flex-col gap-1.5 border-l pl-3 leading-relaxed text-muted-foreground">{children}</div>
    </details>
  );
}

// One decision: the question, who recommends what, the options; the reasons stay folded.
function BlockerCard({ b, index, total, cur, adv, setDec, runId, questions, onAsked }) {
  const [noteOpen, setNoteOpen] = useState(Boolean(cur.note));
  const advIdx = adv ? b.opciones.indexOf(adv.opcionRecomendada) : -1;
  const tlIdx = b.recomendada ? b.opciones.indexOf(b.recomendada) : -1;
  let recommendation = "";
  if (advIdx >= 0) {
    recommendation =
      tlIdx >= 0 && tlIdx !== advIdx
        ? `El asesor recomienda la opción ${advIdx + 1}; el Tech Lead, la ${tlIdx + 1}.`
        : `El asesor recomienda la opción ${advIdx + 1}${tlIdx === advIdx ? ", igual que el Tech Lead" : ""}.`;
    recommendation += adv.veredicto === "sobrebloqueo" ? " Cree que no hacía falta frenar" : " Cree que la duda es real";
    recommendation += ` (confianza ${adv.confianza}).`;
  } else if (tlIdx >= 0) {
    recommendation = `El Tech Lead recomienda la opción ${tlIdx + 1}.`;
  }
  return (
    <section className={cn("flex flex-col gap-3 border p-3 sm:p-4", cur.choice ? "border-emerald-500/40" : "border-border")}>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        {total > 1 && (
          <span>
            Decisión {index + 1} de {total}
          </span>
        )}
        <span className="font-mono">{b.id}</span>
        {cur.choice && <span className="text-emerald-700 dark:text-emerald-400">elegida</span>}
      </div>
      <h4 className="-mt-1 text-sm leading-snug font-medium">{b.pregunta}</h4>
      {recommendation && <p className="text-xs text-muted-foreground">{recommendation}</p>}

      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={`Opciones para ${b.id}`}>
        {b.opciones.map((op, oi) => {
          const isAdv = advIdx === oi;
          const isTl = tlIdx === oi;
          const selected = cur.choice === op;
          return (
            <button
              key={op}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => {
                setDec(b.id, { choice: op, note: cur.note || (isAdv ? adv?.respuestaSugerida || "" : "") });
                if (isAdv && adv?.respuestaSugerida) setNoteOpen(true);
              }}
              className={cn(
                "flex items-start gap-2.5 border px-3 py-2.5 text-left text-xs leading-relaxed transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
                selected ? "border-foreground bg-muted" : "border-border hover:bg-muted/50",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                  selected ? "border-foreground" : "border-muted-foreground/50",
                )}
              >
                {selected && <span className="size-1.5 rounded-full bg-foreground" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="text-muted-foreground">{oi + 1}. </span>
                {op}
                {(isAdv || isTl) && (
                  <span className="ml-1.5 text-[11px] whitespace-nowrap text-muted-foreground">
                    · {isAdv && isTl ? "recomiendan ambos" : isAdv ? "recomienda el asesor" : "recomienda el Tech Lead"}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-col gap-1.5">
        {adv && (
          <Disclosure label="Por qué lo dice el asesor">
            <p className="text-foreground/90">{adv.explicacion}</p>
            {adv.contextoClave && <p>{adv.contextoClave}</p>}
            {adv.evidencias?.length > 0 && (
              <ul className="flex flex-col gap-0.5 font-mono text-[11px]">
                {adv.evidencias.map((ev, j) => (
                  <li key={j}>{ev}</li>
                ))}
              </ul>
            )}
          </Disclosure>
        )}
        {b.contexto && (
          <Disclosure label="Contexto del Tech Lead">
            <p>{b.contexto}</p>
          </Disclosure>
        )}
        {b.consecuencia && (
          <Disclosure label="Riesgos que ve el Tech Lead">
            <p>{b.consecuencia}</p>
          </Disclosure>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t pt-3 text-xs">
        {!noteOpen && (
          <Button size="xs" variant="ghost" className="-ml-2 text-muted-foreground" onClick={() => setNoteOpen(true)}>
            Añadir nota
          </Button>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-1 text-muted-foreground">
          ¿Hacía falta frenar aquí?
          {CALIDAD.map((opt) => (
            <Button
              key={opt.key}
              size="xs"
              variant={cur.calidad === opt.key ? "secondary" : "ghost"}
              aria-pressed={cur.calidad === opt.key}
              onClick={() => setDec(b.id, { calidad: cur.calidad === opt.key ? "" : opt.key })}
            >
              {opt.label}
            </Button>
          ))}
        </span>
      </div>
      {noteOpen && (
        <Input
          autoFocus={!cur.note}
          value={cur.note}
          onChange={(e) => setDec(b.id, { note: e.target.value })}
          placeholder="Nota para el implementador sobre esta decisión…"
          className="text-xs"
        />
      )}
      <AskBox runId={runId} blockerId={b.id} questions={questions} onAsked={onAsked} />
    </section>
  );
}

// The human review, inside its step. Sends the same payloads the old inspector did.
export default function ReviewForm({ run, val, politica, conflictos, asesorias, onSubmitted }) {
  const bloqueantes = normalizeBloqueantes(val, conflictos);
  const adviceById = Object.fromEntries((asesorias || []).map((a) => [a.blockerId, a]));
  const waitObj = (run.openWaits || []).find((w) => w.name === "revision-humana") || (run.openWaits || [])[0];
  const isYaResuelto = val?.veredicto === "yaResuelto";
  const hasAllowedPaths = Array.isArray(politica?.allowedPaths) && politica.allowedPaths.length > 0;
  const [decisions, setDecisions] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const { questions, reload } = useQuestions(run.runId);

  useEffect(() => {
    const init = {};
    for (const b of bloqueantes) init[b.id] = { choice: "", note: "", calidad: "" };
    setDecisions(init);
    setError("");
    // Reset only when the run changes (blocker ids like B1 repeat across runs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.runId]);

  const answered = bloqueantes.filter((b) => decisions[b.id]?.choice).length;
  const allReady = bloqueantes.length === 0 || answered === bloqueantes.length;
  const hasAdvice = bloqueantes.some((b) => adviceById[b.id]?.opcionRecomendada);

  const setDec = (id, patch) => setDecisions((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), ...patch } }));

  const markRecs = () => {
    const next = { ...decisions };
    for (const b of bloqueantes) {
      const adv = adviceById[b.id];
      const pick = adv?.opcionRecomendada || b.recomendada;
      if (pick) next[b.id] = { ...(next[b.id] || { calidad: "" }), choice: pick, note: next[b.id]?.note || adv?.respuestaSugerida || "" };
    }
    setDecisions(next);
  };

  const send = async (accion) => {
    if (!waitObj) return;
    setSubmitting(true);
    setError("");
    try {
      const targetRunId = waitObj.waitRunId || run.runId;
      if (waitObj.name === "revision-humana") {
        const res = await fetch("/api/signal-raw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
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
          }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || "Error enviando la revisión");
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
        if (!res.ok) throw new Error(d.error || "Error enviando la señal");
      }
      onSubmitted(accion);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  if (!waitObj) return null;

  return (
    <div className="flex flex-col gap-4 text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>
          {bloqueantes.length === 0
            ? "Sin bloqueantes: decide si seguir."
            : answered === bloqueantes.length
              ? "Todo decidido. Ya puedes implementar."
              : `Decide ${bloqueantes.length - answered === 1 ? "1 cosa" : `${bloqueantes.length - answered} cosas`} para seguir.`}
        </p>
        {(hasAdvice || bloqueantes.some((b) => b.recomendada)) && answered < bloqueantes.length && (
          <Button size="xs" variant="ghost" onClick={markRecs}>
            {hasAdvice ? "Elegir lo que recomienda el asesor" : "Elegir lo recomendado"}
          </Button>
        )}
      </div>

      {bloqueantes.map((b, i) => (
        <BlockerCard
          key={b.id}
          b={b}
          index={i}
          total={bloqueantes.length}
          cur={decisions[b.id] || { choice: "", note: "", calidad: "" }}
          adv={adviceById[b.id] || null}
          setDec={setDec}
          runId={run.runId}
          questions={questions}
          onAsked={reload}
        />
      ))}

      {bloqueantes.length === 0 && <AskBox runId={run.runId} blockerId={null} questions={questions} onAsked={reload} />}

      {!hasAllowedPaths && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          El plan no fija rutas permitidas, así que no se puede implementar: ciérralo como resuelto o páralo.
        </p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="destructive" disabled={submitting} onClick={() => send("parar")}>
          Parar
        </Button>
        {isYaResuelto && (
          <Button disabled={submitting} onClick={() => send("cerrar")}>
            Cerrar como resuelto
          </Button>
        )}
        <Button
          variant={isYaResuelto ? "outline" : "default"}
          disabled={!allReady || !hasAllowedPaths || submitting}
          onClick={() => send("implementar")}
        >
          {submitting ? "Enviando…" : "Implementar"}
        </Button>
      </div>
    </div>
  );
}
