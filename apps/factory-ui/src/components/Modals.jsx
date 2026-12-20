import React, { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { BEAD_TYPE_LABEL } from "@/lib/format.js";

const selectCls =
  "h-8 w-full min-w-0 rounded-none border border-input bg-transparent px-2.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50 dark:bg-input/30";

function Field({ label, children }) {
  return (
    <label className="flex flex-col gap-1.5 text-xs">
      <span className="font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function BeadMeta({ meta }) {
  if (!meta) return null;
  const facts = [
    BEAD_TYPE_LABEL[meta.issueType] || meta.issueType,
    meta.priority != null ? `P${meta.priority}` : null,
    ...(meta.labels || []),
    meta.hasAcceptanceCriteria ? "con criterios de aceptación" : "sin criterios de aceptación",
  ].filter(Boolean);
  return (
    <p className="text-xs text-muted-foreground">
      {facts.join(" · ")}
      {meta.parent && (
        <>
          {" · épica "}
          <span className="font-mono">{meta.parent.id}</span> {meta.parent.title}
        </>
      )}
    </p>
  );
}

export function NewTaskDialog({ projects: allProjects, recentRepo, onClose, onLaunched, onToast }) {
  // T3's scratch threads show up as "No project": never a factory target.
  const projects = allProjects.filter((p) => p.title !== "No project");
  const [project, setProject] = useState(
    () => (projects.find((p) => p.title === recentRepo) || projects[0])?.path || "",
  );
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

  // The list can arrive after the dialog opened: pick a project then.
  useEffect(() => {
    if (!project && projects.length) setProject((projects.find((p) => p.title === recentRepo) || projects[0]).path);
  }, [project, projects, recentRepo]);

  useEffect(() => {
    if (!project) return;
    const ctrl = new AbortController();
    setTask("");
    setLoadedBead(null);
    setSelectedBead("");
    setPolicyPreview(null);
    setKey(`factory-${Date.now().toString(36)}`);
    fetch(`/api/policy-preview?project=${encodeURIComponent(project)}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d) => setPolicyPreview(d))
      .catch(() => {});
    fetch(`/api/beads?project=${encodeURIComponent(project)}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d) => {
        setHasBeads(Boolean(d.hasBeads));
        const list = d.beads || [];
        setBeads(list);
        setSelectedBead(list[0]?.id || "");
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        setHasBeads(false);
        setBeads([]);
      });
    return () => ctrl.abort();
  }, [project]);

  const loadBead = async () => {
    if (!project || !selectedBead) return;
    setLoadingBead(true);
    try {
      const r = await fetch(`/api/bead?project=${encodeURIComponent(project)}&id=${encodeURIComponent(selectedBead)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error cargando el bead");
      setTask(d.text || "");
      setLoadedBead({ id: selectedBead, meta: d.meta || null });
      setKey(`${selectedBead.replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase()}-${Date.now().toString(36).slice(-4)}`);
      onToast(d.parentId ? `Bead ${selectedBead} y épica ${d.parentId} cargados` : `Bead ${selectedBead} cargado`);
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
      onToast(`Factory lanzada: ${key.trim()}`);
      onLaunched(d.run?.runId || d.run?.run?.runId);
    } catch (err) {
      onToast(err.message, "err");
    } finally {
      setLaunching(false);
    }
  };

  const pp = policyPreview;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Nueva tarea para la factory</DialogTitle>
          <DialogDescription>Carga un bead o pega la tarea con su plan.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <Field label="Proyecto">
            <select className={selectCls} value={project} onChange={(e) => setProject(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.path}>
                  {p.title}
                </option>
              ))}
            </select>
            {pp &&
              (pp.error ? (
                <span className="text-destructive">{pp.error}</span>
              ) : (
                <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                  <Badge variant="outline">{pp.source === "inferred" ? "Política auto-detectada" : "Política del repo"}</Badge>
                  <span>
                    base <span className="font-mono">{pp.baseBranch}</span> · {pp.forge}
                  </span>
                  {pp.r2RulesCount > 0 && <span>· {pp.r2RulesCount} reglas de riesgo 2</span>}
                  {!pp.hasChecks && !pp.allowNoChecks && (
                    <span className="text-destructive">Sin checks: ejecuta bun run policy:init</span>
                  )}
                </span>
              ))}
          </Field>
          {hasBeads && (
            <Field label="Bead abierto">
              <div className="flex gap-2">
                <select className={cn(selectCls, "flex-1")} value={selectedBead} onChange={(e) => setSelectedBead(e.target.value)}>
                  {beads.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.id} · P{b.priority ?? "?"} · {b.title}
                    </option>
                  ))}
                </select>
                <Button variant="outline" disabled={loadingBead} onClick={loadBead}>
                  {loadingBead ? "Cargando…" : "Cargar"}
                </Button>
              </div>
            </Field>
          )}
          <Field label="Tarea con su plan">
            <Textarea
              value={task}
              onChange={(e) => {
                setTask(e.target.value);
                if (!e.target.value.trim()) setLoadedBead(null);
              }}
              placeholder="Pega la tarea o carga un bead abierto…"
              className="min-h-40 text-xs"
            />
            {loadedBead?.meta && <BeadMeta meta={loadedBead.meta} />}
          </Field>
          <Field label="Clave (evita lanzar dos veces lo mismo)">
            <Input value={key} onChange={(e) => setKey(e.target.value)} className="font-mono text-xs" />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={launching} onClick={launch}>
            {launching ? "Lanzando…" : "Lanzar factory"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const CANCEL_OPTS = [
  { key: "prueba", label: "Prueba o limpieza" },
  { key: "bloqueante_incorrecto", label: "Bloqueante incorrecto" },
  { key: "ticket_mal_planteado", label: "Tarea mal planteada" },
  { key: "otro", label: "Otro motivo" },
];

export function CancelRunDialog({ runId, onClose, onConfirm }) {
  const [category, setCategory] = useState("prueba");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await onConfirm(runId, category, note);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Parar este run</DialogTitle>
          <DialogDescription>El motivo queda guardado para mejorar la factory.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Motivo">
          {CANCEL_OPTS.map((o) => (
            <button
              key={o.key}
              type="button"
              role="radio"
              aria-checked={category === o.key}
              onClick={() => setCategory(o.key)}
              className={cn(
                "border px-3 py-2 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
                category === o.key ? "border-foreground bg-muted" : "border-border hover:bg-muted/50",
              )}
            >
              {o.label}
            </button>
          ))}
        </div>
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Nota opcional…" className="text-xs" />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Volver
          </Button>
          <Button variant="destructive" disabled={busy} onClick={submit}>
            {busy ? "Parando…" : "Parar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
