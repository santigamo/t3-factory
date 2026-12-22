import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, ExternalLink, LoaderCircle, MessageCircleQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { askedOf, normalizeBloqueantes } from "@/lib/format.js";
import { MiniMarkdown } from "@/lib/miniMarkdown.jsx";
import { conclusionOf, consensusNote, consensusOf, optionTag, realAdvice, shouldPreselect } from "@/lib/review.js";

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

export function Answer({ q, onUseAsNote }) {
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
        <div className="mt-1 flex flex-col gap-1.5 text-xs leading-relaxed text-foreground/90">
          {(() => {
            // Lead paragraph visible; the evidence folded (the side agent is asked to conclude first).
            const [lead, ...rest] = q.answer.trim().split(/\n\s*\n/);
            return (
              <>
                <MiniMarkdown text={lead} />
                {rest.length > 0 && (
                  <Disclosure label="Ver la respuesta completa">
                    <div className="text-foreground/90">
                      <MiniMarkdown text={rest.join("\n\n")} />
                    </div>
                  </Disclosure>
                )}
              </>
            );
          })()}
        </div>
      )}
      {((q.answer && onUseAsNote) || /^https:\/\//.test(q.link || "")) && (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          {q.answer && onUseAsNote && (
            <Button size="xs" variant="ghost" className="-ml-2 text-muted-foreground" onClick={() => onUseAsNote(conclusionOf(q.answer))}>
              Usar como nota
            </Button>
          )}
          {/^https:\/\//.test(q.link || "") && (
            <a
              href={q.link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              Seguir en T3 <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}

export function AskBox({ runId, blockerId, questions, onAsked, onUseAsNote, className }) {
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
    <div className={cn("flex flex-col gap-2", (open || mine.length > 0) && "basis-full", className)}>
      {mine.map((q) => (
        <Answer key={q.id} q={q} onUseAsNote={onUseAsNote} />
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
        <Button size="xs" variant="ghost" className="-ml-2 self-start text-muted-foreground" onClick={() => setOpen(true)}>
          <MessageCircleQuestion data-icon="inline-start" />
          {mine.length ? "Preguntar otra cosa" : blockerId ? "Preguntar sobre esto" : "Preguntar sobre la tarea"}
        </Button>
      )}
    </div>
  );
}

function Disclosure({ label, children, defaultOpen = false }) {
  return (
    <details className="group/disclosure text-xs" open={defaultOpen || undefined}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 transition-transform group-open/disclosure:rotate-90" aria-hidden="true" />
        {label}
      </summary>
      <div className="mt-1.5 ml-[7px] flex flex-col gap-1.5 border-l pl-3 leading-relaxed text-muted-foreground">{children}</div>
    </details>
  );
}

// One decision: the question, who recommends what, the options; the reasons stay folded.
function Radio({ selected }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
        selected ? "border-foreground" : "border-muted-foreground/50",
      )}
    >
      {selected && <span className="size-1.5 rounded-full bg-foreground" />}
    </span>
  );
}

// The note that will be sent, always visible in full or on demand, with edit and remove.
function NoteLine({ note, fromAdvisor, onEdit, onRemove }) {
  const [full, setFull] = useState(false);
  const text = String(note || "").trim();
  const short = firstLine(text);
  const truncated = short !== text;
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      <span className="font-medium text-foreground/80">{fromAdvisor ? "Nota del asesor que se enviará: " : "Tu nota: "}</span>
      <span className="whitespace-pre-wrap">{full ? text : short}</span>{" "}
      {truncated && (
        <>
          <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setFull(!full)}>
            {full ? "ver menos" : "ver completa"}
          </button>
          {" · "}
        </>
      )}
      <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={onEdit}>
        editar
      </button>
      {" · "}
      <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={onRemove}>
        quitar
      </button>
    </p>
  );
}

function firstLine(text) {
  const t = String(text || "").trim().split("\n")[0];
  return t.length > 140 ? `${t.slice(0, 140)}…` : t;
}

// One decision. Undecided: question, how things are today, options with what each changes, one
// text tag for who recommends what. Decided: a single line you can reopen. The reasons (advisor,
// technical detail, risks, id) stay in one fold.
function BlockerCard({ b, index, total, cur, adv, setDec, runId, questions, onAsked, planPaths }) {
  const [noteOpen, setNoteOpen] = useState(false);
  const [why, setWhy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const consensus = consensusOf(b, adv);
  const note = consensusNote(consensus, adv);
  const decided = Boolean((cur.choice || "").trim());
  const fixed = Array.isArray(b.optionIds) && b.optionIds.length > 0;
  const scopeId = `scope-${b.id}`;
  const advNote = realAdvice(b, adv)?.respuestaSugerida || "";
  const num = total > 1 ? `${index + 1} · ` : "";
  // Keyboard users keep their place when the card folds or unfolds.
  const focusIntent = useRef(null);
  const changeRef = useRef(null);
  const optionRef = useRef(null);
  const addNoteRef = useRef(null);
  useEffect(() => {
    if (focusIntent.current === "collapse") changeRef.current?.focus();
    if (focusIntent.current === "expand") optionRef.current?.focus();
    focusIntent.current = null;
  }, [expanded, decided]);

  const choose = (op, oi) => {
    focusIntent.current = "collapse";
    setExpanded(false);
    setNoteOpen(false);
    // Re-picking the chosen option only confirms it: the note stays exactly as it is.
    if (!cur.custom && cur.choice === op) {
      setDec(b.id, { preselected: false });
      return;
    }
    const isAdv = consensus.advIdx === oi;
    // The advisor's ready-made note travels with its option unless you wrote your own or removed it.
    const keepOwn = cur.note && cur.note !== advNote;
    const note = keepOwn ? cur.note : isAdv && !cur.noteDismissed ? advNote : "";
    setDec(b.id, { choice: op, custom: false, preselected: false, note });
  };
  const editNote = () => {
    setExpanded(true);
    setNoteOpen(true);
  };
  const removeNote = () => {
    setDec(b.id, { note: "", noteDismissed: true });
    // The removed line held the focus: hand it to what takes its place.
    requestAnimationFrame(() => (expanded ? addNoteRef : changeRef).current?.focus());
  };

  if (decided && !expanded) {
    return (
      <section className="flex items-start gap-2 border border-emerald-500/40 px-3 py-2.5 text-xs">
        <Check aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="leading-relaxed">
            <span className="text-muted-foreground">{num}</span>
            {b.pregunta} <span className="text-muted-foreground">→</span> <span className="font-medium">{cur.choice}</span>
            {cur.preselected && <span className="text-muted-foreground"> · preseleccionada: Tech Lead y asesor coinciden</span>}
          </p>
          {cur.note && <NoteLine note={cur.note} fromAdvisor={cur.note === advNote} onEdit={editNote} onRemove={removeNote} />}
        </div>
        <Button
          ref={changeRef}
          size="xs"
          variant="ghost"
          className="-my-1 text-muted-foreground"
          onClick={() => {
            focusIntent.current = "expand";
            setExpanded(true);
          }}
        >
          Cambiar
        </Button>
      </section>
    );
  }

  return (
    <section className={cn("flex flex-col gap-3 border p-3 sm:p-4", decided ? "border-emerald-500/40" : consensus.state === "discrepan" ? "border-amber-500/50" : "border-border")}>
      <div className="flex flex-col gap-1">
        <h4 className="text-sm leading-snug font-medium">
          <span className="font-normal text-muted-foreground">{num}</span>
          {b.pregunta}
        </h4>
        {b.hoy && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground/80">Hoy: </span>
            {b.hoy}
          </p>
        )}
        {note && (
          <p className={cn("text-xs", note.tone === "warn" ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground")}>
            {note.text}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={b.pregunta}>
        {b.opciones.map((op, oi) => {
          const selected = !cur.custom && cur.choice === op;
          const anchor = selected || (oi === 0 && (cur.custom || !b.opciones.includes(cur.choice)));
          const efecto = b.efectos?.[oi];
          const tag = optionTag(consensus, oi);
          return (
            <button
              key={op}
              ref={anchor ? optionRef : undefined}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => choose(op, oi)}
              className={cn(
                "flex items-start gap-2.5 border px-3 py-2.5 text-left text-xs leading-relaxed transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
                selected ? "border-foreground bg-muted" : "border-border hover:bg-muted/50",
              )}
            >
              <Radio selected={selected} />
              <span className="min-w-0 flex-1">
                <span className={cn(efecto && "font-medium")}>
                  <span className="font-normal text-muted-foreground">{oi + 1}. </span>
                  {op}
                </span>
                {efecto && <span className="mt-0.5 block text-muted-foreground">{efecto}</span>}
              </span>
              {tag && (
                <span
                  className={cn(
                    "shrink-0 border px-1.5 py-0.5 text-[10px] leading-none whitespace-nowrap",
                    tag === "Recomendada" ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400" : "text-muted-foreground",
                  )}
                >
                  {tag}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {!fixed && (
        <div className="-mt-1.5 flex flex-col gap-1.5">
          {cur.custom ? (
            <div className="flex flex-col gap-1.5 border border-foreground bg-muted p-3 text-xs">
              <Textarea
                autoFocus
                value={cur.choice}
                onChange={(e) => setDec(b.id, { custom: true, preselected: false, choice: e.target.value })}
                placeholder="Escribe la decisión tal como debe aplicarla el implementador"
                aria-label={`Respuesta propia: ${b.pregunta}`}
                aria-describedby={scopeId}
                className="min-h-16 bg-background text-xs"
              />
              <p id={scopeId} className="text-[11px] text-muted-foreground">
                {planPaths === 1
                  ? "El implementador solo puede tocar el archivo del plan. Si tu respuesta necesita otros, el run se parará en Taller."
                  : planPaths > 1
                    ? `El implementador solo puede tocar los ${planPaths} archivos del plan. Si tu respuesta necesita otros, el run se parará en Taller.`
                    : "El implementador solo puede tocar los archivos del plan."}
              </p>
              <Button
                size="xs"
                variant="ghost"
                className="-ml-2 self-start text-muted-foreground"
                onClick={() => setDec(b.id, { custom: false, choice: "" })}
              >
                Volver a las opciones
              </Button>
            </div>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              className="-ml-2 self-start text-muted-foreground"
              onClick={() => {
                // The advisor's note belongs to its option, not to your own answer.
                setDec(b.id, { custom: true, preselected: false, choice: "", ...(cur.note === advNote ? { note: "" } : {}) });
                setExpanded(true);
              }}
            >
              Otra respuesta…
            </Button>
          )}
        </div>
      )}

      {cur.note && !noteOpen && (
        <NoteLine note={cur.note} fromAdvisor={cur.note === advNote} onEdit={() => setNoteOpen(true)} onRemove={removeNote} />
      )}
      {noteOpen && (
        <Textarea
          autoFocus
          value={cur.note}
          onChange={(e) => setDec(b.id, { note: e.target.value, ...(e.target.value.trim() ? {} : { noteDismissed: true }) })}
          placeholder="Nota para el implementador sobre esta decisión…"
          className="min-h-9 text-xs"
        />
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <Button size="xs" variant="ghost" className="-ml-2 text-muted-foreground" aria-expanded={why} onClick={() => setWhy(!why)}>
          <ChevronRight data-icon="inline-start" className={cn("transition-transform", why && "rotate-90")} />
          Razones
        </Button>
        {!noteOpen && !cur.note && (
          <Button ref={addNoteRef} size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setNoteOpen(true)}>
            + Nota
          </Button>
        )}
        <AskBox
          runId={runId}
          blockerId={b.id}
          questions={questions}
          onAsked={onAsked}
          onUseAsNote={(text) => {
            if (!text) return;
            setDec(b.id, { note: cur.note ? `${cur.note}\n${text}` : text });
            setNoteOpen(true);
          }}
        />
      </div>
      {why && (
        <div className="-mt-1 ml-[7px] flex flex-col gap-3 border-l pl-3 text-xs leading-relaxed text-muted-foreground">
          {adv && (
            <div className="flex flex-col gap-1">
              <p className="font-medium text-foreground/80">
                Asesor{adv.confianza ? ` · confianza ${adv.confianza}` : ""}
              </p>
              {adv.sustituida && adv.opcionPropuesta && <p>Propuso: «{adv.opcionPropuesta}»</p>}
              {adv.explicacion && <p className="text-foreground/90">{adv.explicacion}</p>}
              {adv.contextoClave && <p>{adv.contextoClave}</p>}
              {adv.evidencias?.length > 0 && (
                <ul className="flex flex-col gap-0.5 font-mono text-[11px]">
                  {adv.evidencias.map((ev, j) => (
                    <li key={j}>{ev}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {b.contexto && (
            <div className="flex flex-col gap-1">
              <p className="font-medium text-foreground/80">Detalle técnico</p>
              <p>{b.contexto}</p>
            </div>
          )}
          {b.consecuencia && (
            <div className="flex flex-col gap-1">
              <p className="font-medium text-foreground/80">Riesgo de elegir mal (Tech Lead)</p>
              <p>{b.consecuencia}</p>
            </div>
          )}
          <p className="font-mono text-[11px]">{b.id}</p>
        </div>
      )}
    </section>
  );
}

function areaOf(path) {
  const segs = String(path).split("/");
  if (["apps", "packages", "services", "libs"].includes(segs[0]) && segs[1]) return segs[1];
  return segs.length > 1 ? segs[0] : "raíz";
}

// What "Implementar" signs off on, in one line; the detail folded.
function ApprovalSummary({ politica, val }) {
  const paths = Array.isArray(politica?.allowedPaths) ? politica.allowedPaths : [];
  if (!paths.length) return null;
  const areas = [...new Set(paths.map(areaOf))];
  const areaText =
    areas.length > 3 ? `${areas.slice(0, 3).join(", ")} y ${areas.length - 3} más` : areas.join(", ").replace(/, ([^,]*)$/, " y $1");
  const checks = [
    ...(Array.isArray(politica.requiredChecks) ? politica.requiredChecks : []),
    ...(Array.isArray(politica.structuredChecks) ? politica.structuredChecks.map((c) => c.label) : []),
  ];
  const minor = Array.isArray(val?.confirmables) ? val.confirmables : [];
  // The label keeps files, risk and checks; the negative test and minor decisions live in the fold.
  const parts = [
    `${paths.length} ${paths.length === 1 ? "archivo" : "archivos"} en ${areaText}`,
    politica.riskLevel != null ? `riesgo ${politica.riskLevel}` : null,
    checks.length ? `${checks.length} ${checks.length === 1 ? "check" : "checks"}` : "sin checks",
  ].filter(Boolean);
  return (
    <Disclosure label={`Aprueba: ${parts.join(" · ")}`}>
      <div>
        <p className="text-foreground">Archivos</p>
        <ul className="font-mono text-[11px]">
          {paths.map((p) => (
            <li key={p} className="break-all">
              {p}
            </li>
          ))}
        </ul>
      </div>
      {checks.length > 0 && (
        <div>
          <p className="text-foreground">Checks</p>
          <ul className="font-mono text-[11px]">
            {checks.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {politica.requiresNegativeTest && <p className="text-foreground">Exige prueba negativa.</p>}
      {minor.length > 0 && (
        <div>
          <p className="text-foreground">Lo que decidió el Tech Lead por su cuenta ({minor.length})</p>
          <ul className="flex flex-col gap-1">
            {minor.map((c) => (
              <li key={c.id}>
                {c.tema}: {c.defaultElegido}
              </li>
            ))}
          </ul>
        </div>
      )}
      {politica.stayClearPaths?.length > 0 && (
        <div>
          <p className="text-foreground">No puede tocar</p>
          <ul className="font-mono text-[11px]">
            {politica.stayClearPaths.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </Disclosure>
  );
}

// The human review, inside its step. Sends the same payloads the old inspector did.
export default function ReviewForm({ run, val, politica, conflictos, asesorias, onSubmitted }) {
  const bloqueantes = normalizeBloqueantes(val, conflictos, askedOf(run));
  const adviceById = Object.fromEntries((asesorias || []).map((a) => [a.blockerId, a]));
  const waitObj = (run.openWaits || []).find((w) => w.name === "revision-humana") || (run.openWaits || [])[0];
  const isYaResuelto = val?.veredicto === "yaResuelto";
  const hasAllowedPaths = Array.isArray(politica?.allowedPaths) && politica.allowedPaths.length > 0;
  const initialFor = (b) => {
    const adv = adviceById[b.id];
    return shouldPreselect(b, adv)
      ? { choice: b.recomendada, custom: false, preselected: true, note: realAdvice(b, adv)?.respuestaSugerida || "", calidad: "" }
      : { choice: "", note: "", calidad: "" };
  };
  const [decisions, setDecisions] = useState(() => Object.fromEntries(bloqueantes.map((b) => [b.id, initialFor(b)])));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const { questions, reload } = useQuestions(run.runId);

  const firstRun = useRef(run.runId);
  useEffect(() => {
    if (firstRun.current === run.runId) return;
    firstRun.current = run.runId;
    setDecisions(Object.fromEntries(bloqueantes.map((b) => [b.id, initialFor(b)])));
    setError("");
    // Reset only when the run changes (blocker ids like B1 repeat across runs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.runId]);
  // Advice can land a poll after the review opens: preselect then, only where you have not acted.
  const adviceKey = useMemo(
    () => bloqueantes.map((b) => `${b.id}:${adviceById[b.id]?.opcionRecomendada || ""}:${adviceById[b.id]?.ok}:${adviceById[b.id]?.sustituida || ""}`).join("|"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(asesorias || []), JSON.stringify(bloqueantes.map((b) => b.id))],
  );
  useEffect(() => {
    setDecisions((prev) => {
      const next = { ...prev };
      for (const b of bloqueantes) {
        if (next[b.id]?.touched || (next[b.id]?.choice || "").trim()) continue;
        next[b.id] = initialFor(b);
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adviceKey]);

  const answered = bloqueantes.filter((b) => (decisions[b.id]?.choice || "").trim()).length;
  const allReady = bloqueantes.length === 0 || answered === bloqueantes.length;
  const setDec = (id, patch) => setDecisions((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), ...patch, touched: true } }));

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
              enviadaPor: "una persona, desde esta interfaz",
              decisiones: bloqueantes.map((b) => {
                const dec = decisions[b.id] || {};
                const matchedOpt = Array.isArray(b.optionIds)
                  ? b.optionIds.find((o) => o.label === dec.choice || o.id === dec.optionId)
                  : null;
                if (dec.custom) {
                  return {
                    id: b.id,
                    pregunta: b.pregunta,
                    respuesta: (dec.choice || "").trim(),
                    personalizada: true,
                    nota: dec.note || "",
                    ...(dec.calidad ? { calidad: dec.calidad } : {}),
                  };
                }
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
                neonRecomendada: realAdvice(b, adv)?.opcionRecomendada || null,
                neonVeredicto: realAdvice(b, adv)?.veredicto || null,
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
              ? "Todo decidido. Revisa y pulsa Implementar."
              : `Falta${bloqueantes.length - answered === 1 ? "" : "n"} ${bloqueantes.length - answered} de ${bloqueantes.length} por decidir.`}
        </p>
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
          planPaths={Array.isArray(politica?.allowedPaths) ? politica.allowedPaths.length : 0}
        />
      ))}

      {bloqueantes.length === 0 && <AskBox runId={run.runId} blockerId={null} questions={questions} onAsked={reload} />}

      {bloqueantes.length > 0 && (
        <Disclosure
          label="Valorar estas paradas (opcional)"
          defaultOpen={bloqueantes.some((b) => realAdvice(b, adviceById[b.id])?.veredicto === "sobrebloqueo")}
        >
          <p>¿Hacía falta frenar aquí? Sirve para mejorar la factory; no cambia lo que se implementa.</p>
          {bloqueantes.map((b, i) => {
            const cur = decisions[b.id] || {};
            return (
              <div key={b.id} role="group" aria-label={`¿Hacía falta frenar aquí? ${b.pregunta}`} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 flex-1 truncate text-foreground/80" title={b.pregunta}>
                  {bloqueantes.length > 1 ? `${i + 1} · ` : ""}
                  {b.pregunta}
                </span>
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
              </div>
            );
          })}
        </Disclosure>
      )}

      <ApprovalSummary politica={politica} val={val} />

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
