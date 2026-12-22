import React, { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { findingAnswers, openGroup, sendAnswers } from "@/lib/answers.js";

const ACTIONS = [
  { key: "arreglar", label: "Arreglar", hint: "Vuelve al Taller. La nota manda sobre cómo." },
  { key: "aceptar", label: "Aceptar así", hint: "Deja de bloquear. Hace falta decir por qué." },
  { key: "dejar", label: "Dejar abierto", hint: "Sigue bloqueando el merge." },
];

// One path per line. The note never opens anything: this does.
const lines = (text) => String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);

// Findings a review could not settle alone: they touch the design, or nobody could check them.
export default function FindingsForm({ run, wait, onSubmitted }) {
  const [pending, setPending] = useState(null);
  const [choice, setChoice] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const root = run.input?.rootRunId || run.runId;
  const open = openGroup(run, wait);
  const waitRunId = open?.waitRunId;

  useEffect(() => {
    const ctrl = new AbortController();
    setPending(null);
    setChoice({});
    setError("");
    fetch(`/api/artifact?runId=${encodeURIComponent(root)}&path=${encodeURIComponent("artifacts/hallazgos-pendientes.json")}`, { signal: ctrl.signal })
      .then(async (res) => {
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || "No se pudieron leer los hallazgos");
        const parsed = JSON.parse(d.text);
        if (parsed.wait !== wait || (waitRunId && parsed.waitRunId !== waitRunId)) throw new Error("Lo guardado no corresponde a esta espera. Recarga la página.");
        setPending(parsed);
      })
      .catch((err) => !ctrl.signal.aborted && setError(err.message));
    return () => ctrl.abort();
  }, [root, wait, waitRunId]);

  const set = (id, patch) => setChoice((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  // One may have been answered already, from the phone.
  const items = (pending?.hallazgos || []).filter((h) => !open?.questions || open.questions.some((q) => q.id === h.id));
  const ready = items.length > 0 && items.every((h) => choice[h.id]?.accion && (choice[h.id].accion !== "aceptar" || choice[h.id].nota?.trim()));

  const send = async () => {
    setSubmitting(true);
    setError("");
    try {
      const decisiones = items.map((h) => ({ id: h.id, accion: choice[h.id].accion, nota: choice[h.id].accion === "dejar" ? "" : (choice[h.id].nota || "").trim(), ...(choice[h.id].accion === "arreglar" && lines(choice[h.id].abre).length ? { abre: lines(choice[h.id].abre) } : {}) }));
      const answers = findingAnswers(open?.questions, Object.fromEntries(items.map((h) => [h.id, { ...choice[h.id], abre: lines(choice[h.id].abre) }])));
      await sendAnswers({ runId: pending.waitRunId, rootRunId: root, group: wait, answers, decisiones });
      onSubmitted("hallazgos");
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-foreground">
        La inspección encontró fallos que necesitan tu decisión.
        {pending?.seArreglanSolos?.length > 0 && ` Otros ${pending.seArreglanSolos.length} se arreglan sin preguntarte.`}
      </p>
      {items.map((h) => {
        const cur = choice[h.id] || {};
        return (
          <div key={h.id} role="group" aria-label={h.titulo} className="flex min-w-0 flex-col gap-1.5 rounded-md border p-3">
            <div className="font-medium text-foreground">{h.titulo}</div>
            <div className="font-mono text-[11px] break-all text-muted-foreground">
              {h.archivo}:{h.linea} · {h.severidad} · {h.tocaDiseno ? "arreglarlo toca el diseño" : "sin comprobar"}
            </div>
            <p className="text-foreground/90">{h.escenario}</p>
            {h.comprobacion && <p className="text-muted-foreground">Comprobación: {h.comprobacion}</p>}
            {h.arreglo && <p className="text-muted-foreground">Arreglo propuesto: {h.arreglo}</p>}
            <div className="flex flex-wrap gap-2">
              {ACTIONS.map((a) => (
                <Button key={a.key} size="xs" variant={cur.accion === a.key ? "secondary" : "outline"} aria-pressed={cur.accion === a.key} title={a.hint} onClick={() => set(h.id, { accion: a.key })}>
                  {a.label}
                </Button>
              ))}
            </div>
            {cur.accion && cur.accion !== "dejar" && (
              <label className="flex flex-col gap-1 text-muted-foreground">
                {cur.accion === "aceptar" ? "Por qué se acepta (obligatorio)" : "Cómo arreglarlo (opcional)"}
                <textarea className="min-h-14 rounded-md border bg-background p-2 text-foreground" value={cur.nota || ""} onChange={(e) => set(h.id, { nota: e.target.value })} />
              </label>
            )}
            {cur.accion === "arreglar" && (
              <label className="flex flex-col gap-1 text-muted-foreground">
                Archivos o carpetas fuera del plan que puede tocar (opcional, uno por línea)
                <textarea className="min-h-9 rounded-md border bg-background p-2 font-mono text-[11px] text-foreground" placeholder="packages/db/" value={cur.abre || ""} onChange={(e) => set(h.id, { abre: e.target.value })} />
              </label>
            )}
          </div>
        );
      })}
      {error && <p className="text-destructive">{error}</p>}
      <div>
        <Button size="sm" disabled={!ready || submitting} onClick={send}>
          Enviar decisiones
        </Button>
      </div>
    </div>
  );
}
