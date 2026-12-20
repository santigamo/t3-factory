import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Moon, Plus, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import RunList from "./components/RunList.jsx";
import RunDetail from "./components/RunDetail.jsx";
import { CancelRunDialog, NewTaskDialog } from "./components/Modals.jsx";
import { parseRoute, routeHash } from "./lib/runList.js";
import { isRunActive } from "./lib/runDetail.js";

const POLL_MS = 3000;

function readTheme() {
  try {
    return localStorage.getItem("factory-ui-theme") || "light";
  } catch {
    return "light";
  }
}

export default function App() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  const [topology, setTopology] = useState(null);
  const [summaries, setSummaries] = useState([]);
  const [summariesLoaded, setSummariesLoaded] = useState(false);
  const [projects, setProjects] = useState([]);
  const [wfFilter, setWfFilter] = useState("factory");
  const [backendError, setBackendError] = useState("");
  const [lastUpdated, setLastUpdated] = useState("");
  const [toast, setToast] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [theme, setTheme] = useState(readTheme);
  const [showNew, setShowNew] = useState(false);
  const [cancelTargetId, setCancelTargetId] = useState(null);
  // The open run, fetched alone: { id, status: "loading" | "ok" | "missing" | "error", run }.
  const [detail, setDetail] = useState({ id: null, status: "idle", run: null });
  const lastListHash = useRef("#/");
  const detailId = route.view === "run" ? route.runId : null;

  const navigate = useCallback((next) => {
    const hash = routeHash(next);
    if (window.location.hash !== hash) window.location.hash = hash;
  }, []);

  useEffect(() => {
    const apply = () => {
      const next = parseRoute(window.location.hash);
      if (next.view !== "run") lastListHash.current = window.location.hash || "#/";
      setRoute(next);
    };
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("factory-ui-theme", theme);
    } catch {
      // private mode: the theme just won't persist
    }
  }, [theme]);

  const showToast = useCallback((msg, kind = "ok") => {
    setToast({ msg, kind });
    setTimeout(() => setToast(null), 4000);
  }, []);

  // Retried from the poll until it loads (the server may have been down when the page opened).
  const fetchTopology = useCallback(() => {
    fetch("/api/topology")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setTopology(d))
      .catch(() => {});
  }, []);

  const fetchSummaries = useCallback(async () => {
    const qs = wfFilter ? `?workflow=${encodeURIComponent(wfFilter)}` : "";
    try {
      const r = await fetch(`/api/runs-summary${qs}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Error");
      setBackendError(d.error ? String(d.error) : "");
      setSummaries(d.runs || []);
      setProjects(d.projects || []);
      setSummariesLoaded(true);
      setLastUpdated(new Date().toLocaleTimeString("es-ES"));
    } catch (err) {
      // A fetch that never reached the server is a TypeError; anything else is the server's own error.
      setBackendError(err instanceof TypeError ? "offline" : err instanceof SyntaxError ? "respuesta no válida" : err?.message || "error desconocido");
    }
  }, [wfFilter]);

  // Each request gets a number; an answer older than one already applied is dropped.
  const detailSeq = useRef({ issued: 0, applied: 0 });
  const fetchDetail = useCallback(async (id) => {
    if (!id) return;
    const seq = ++detailSeq.current.issued;
    try {
      const r = await fetch(`/api/run?id=${encodeURIComponent(id)}`);
      const d = await r.json();
      if (seq < detailSeq.current.applied) return;
      detailSeq.current.applied = seq;
      // Ignore answers for a run the reader already left.
      setDetail((prev) => {
        if (prev.id !== id) return prev;
        if (r.ok) return { id, status: "ok", run: d.run };
        if (r.status === 404) return { id, status: "missing", run: null };
        return prev.run ? prev : { id, status: "error", run: null };
      });
    } catch {
      if (seq < detailSeq.current.applied) return;
      setDetail((prev) => (prev.id !== id || prev.run ? prev : { id, status: "error", run: null }));
    }
  }, []);

  useEffect(() => {
    if (!detailId) return;
    setDetail((prev) => (prev.id === detailId ? prev : { id: detailId, status: "loading", run: null }));
    fetchDetail(detailId);
  }, [detailId, fetchDetail]);

  const detailRun = detail.id === detailId ? detail.run : null;
  const detailActive = detailRun ? isRunActive(detailRun) : false;

  // Read through refs so loading the run doesn't restart the poll (and fire a second request).
  const pollState = useRef({});
  pollState.current = { detailId, detailActive, detailStatus: detail.status, topology };
  const refresh = useCallback(() => {
    const st = pollState.current;
    fetchSummaries();
    if (!st.topology) fetchTopology();
    if (st.detailId && (st.detailActive || st.detailStatus === "error")) fetchDetail(st.detailId);
  }, [fetchSummaries, fetchDetail, fetchTopology]);

  useEffect(() => {
    refresh();
    const id = setInterval(() => {
      if (!document.hidden) refresh();
    }, POLL_MS);
    const onVis = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  const listActive = useMemo(
    () => summaries.filter((r) => r.needsYou || ["running", "waiting", "paused"].includes(r.status)).length,
    [summaries],
  );
  const listWaiting = useMemo(() => summaries.filter((r) => r.needsYou).length, [summaries]);

  // 1-second clock only while something is moving.
  useEffect(() => {
    if (listActive === 0 && !detailActive) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [listActive, detailActive]);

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
      showToast("Run parado");
      fetchSummaries();
      if (detailId) fetchDetail(detailId);
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const offline = Boolean(backendError);

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
          <a href={lastListHash.current} className="flex items-center gap-2 text-sm font-semibold">
            <span
              className={cn("size-2 rounded-full", offline ? "bg-destructive" : "bg-emerald-500")}
              title={offline ? "Sin conexión con el servidor" : `Actualizado a las ${lastUpdated}`}
            />
            Factory
          </a>
          <nav className="flex items-center text-sm">
            <a
              href={lastListHash.current}
              className={cn("flex items-center gap-1.5 px-2 py-1", route.view === "run" ? "text-muted-foreground hover:text-foreground" : "font-medium")}
            >
              Tareas
              {listActive > 0 && (
                <span
                  className={cn(
                    "min-w-5 px-1.5 text-center text-xs tabular-nums",
                    listWaiting > 0 ? "bg-amber-500/15 text-amber-700 dark:text-amber-400" : "bg-muted text-muted-foreground",
                  )}
                  title={listWaiting > 0 ? `${listWaiting} te esperan` : `${listActive} en curso`}
                >
                  {listActive}
                </span>
              )}
            </a>
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <select
              aria-label="Qué workflows mostrar"
              className="h-7 rounded-none border border-input bg-transparent px-2 text-xs dark:bg-input/30"
              value={wfFilter}
              onChange={(e) => setWfFilter(e.target.value)}
            >
              <option value="factory">Solo factory</option>
              <option value="">Todos los workflows</option>
            </select>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={theme === "dark" ? "Tema claro" : "Tema oscuro"}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun /> : <Moon />}
            </Button>
            <Button size="sm" onClick={() => setShowNew(true)}>
              <Plus data-icon="inline-start" />
              Nueva tarea
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl px-4 pt-6 pb-16">
        {offline && (
          <div role="status" className="mb-4 border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {backendError === "offline"
              ? "Sin conexión con el servidor de la factory."
              : `El servidor de la factory da un error: ${backendError}.`}{" "}
            Se muestran los últimos datos; reintento cada 3 segundos.
          </div>
        )}

        {route.view !== "run" && (
          <RunList
            runs={summaries}
            nowMs={nowMs}
            error={backendError}
            loaded={summariesLoaded}
            onNewTask={() => setShowNew(true)}
          />
        )}

        {route.view === "run" && detailRun && (
          <RunDetail
            run={detailRun}
            topology={topology}
            nowMs={nowMs}
            initialStep={route.step || null}
            onBack={() => {
              window.location.hash = lastListHash.current;
            }}
            onCancel={setCancelTargetId}
            onRefresh={() => {
              fetchDetail(detailId);
              fetchSummaries();
            }}
            onToast={showToast}
            onPickStep={(stepId) => navigate({ view: "run", runId: detailRun.runId, step: stepId })}
          />
        )}

        {route.view === "run" && !detailRun && (
          <div className="flex flex-col items-start gap-3 py-16">
            <p className="text-sm text-muted-foreground">
              {detail.status === "missing"
                ? "No existe ningún run con ese id."
                : detail.status === "error"
                  ? "No se pudo cargar el run. Reintentando…"
                  : "Cargando el run…"}
            </p>
            {detail.status !== "loading" && (
              <Button variant="outline" size="sm" onClick={() => (window.location.hash = lastListHash.current)}>
                Volver a las tareas
              </Button>
            )}
          </div>
        )}
      </main>

      {toast && (
        <div
          role="status"
          className={cn(
            "fixed right-4 bottom-4 z-50 max-w-sm border bg-popover px-3 py-2 text-sm shadow-lg",
            toast.kind === "err" ? "border-destructive/50 text-destructive" : "text-foreground",
          )}
        >
          {toast.msg}
        </div>
      )}

      {cancelTargetId && (
        <CancelRunDialog runId={cancelTargetId} onClose={() => setCancelTargetId(null)} onConfirm={confirmCancelRun} />
      )}

      {showNew && (
        <NewTaskDialog
          projects={projects}
          recentRepo={summaries[0]?.repo}
          onClose={() => setShowNew(false)}
          onToast={showToast}
          onLaunched={(rid) => {
            setShowNew(false);
            fetchSummaries();
            if (rid) navigate({ view: "run", runId: rid });
          }}
        />
      )}
    </div>
  );
}
