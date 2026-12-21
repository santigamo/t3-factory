import React, { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

const VIA = { juez: "entra sin preguntar", asesor: "lo decide el asesor", humano: "lo decide una persona" };

export function ScopeItems({ items }) {
  if (!items?.length) return null;
  return (
    <ul className="flex flex-col gap-3">
      {items.map((it) => (
        <li key={it.path} className="min-w-0">
          <div className="font-mono text-[11px] break-all text-foreground">{it.path}</div>
          {it.motivo && <p className="mt-0.5 text-foreground/90">{it.motivo}</p>}
          <p className="text-muted-foreground">
            {VIA[it.via] || it.via}: {it.razon}
          </p>
          {it.diff && <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap">{it.diff}</pre>}
        </li>
      ))}
    </ul>
  );
}

// The worker needs files outside the plan and nobody but a person may say yes.
export default function ScopeForm({ run, wait, onSubmitted }) {
  const [pending, setPending] = useState(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const iteration = run.input?.iteration > 1 ? `iter-${run.input.iteration}/` : "";
  const root = run.input?.rootRunId || run.runId;
  const waitRunId = (run.openWaits || []).find((w) => w.name === wait)?.waitRunId;
  const path = `artifacts/${iteration}ampliacion-pendiente.json`;

  useEffect(() => {
    const ctrl = new AbortController();
    setPending(null);
    setError("");
    fetch(`/api/artifact?runId=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`, { signal: ctrl.signal })
      .then(async (res) => {
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || "No se pudo leer lo que pide");
        const parsed = JSON.parse(d.text);
        // The file belongs to the latest question: never show one round's files under another's button.
        if (parsed.wait !== wait || (waitRunId && parsed.waitRunId !== waitRunId)) throw new Error("Lo pedido no corresponde a esta espera. Recarga la página.");
        setPending(parsed);
      })
      .catch((err) => !ctrl.signal.aborted && setError(err.message));
    return () => ctrl.abort();
  }, [root, path, wait, waitRunId]);

  const send = async (accion) => {
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/signal-raw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: pending.waitRunId, rootRunId: root, wait, value: { accion, nota: pending.admiteNota ? note.trim() : "" } }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "Error enviando la respuesta");
      onSubmitted(accion);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-foreground">El implementador necesita tocar archivos que no estaban en el plan.</p>
      <ScopeItems items={pending?.archivos} />
      {pending?.admiteNota && (
        <label className="flex flex-col gap-1 text-muted-foreground">
          Nota para el implementador (opcional)
          <textarea
            className="min-h-16 rounded-md border bg-background p-2 text-foreground"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      )}
      {pending && !pending.admiteNota && <p className="text-muted-foreground">Ya está editado y al implementador no le quedan turnos: apruébalo como está o para el run.</p>}
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!pending || submitting} onClick={() => send("ampliar")}>
          Ampliar y seguir
        </Button>
        <Button size="sm" variant="outline" disabled={!pending || submitting} onClick={() => send("parar")}>
          No ampliar y parar
        </Button>
      </div>
    </div>
  );
}
