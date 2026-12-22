import { describe, expect, test } from "bun:test";
import {
  TRACK_STATE_WORD,
  stageTrack,
  buildListModel,
  deadlineInfo,
  parseRoute,
  routeHash,
  runChips,
  runState,
  sectionsByDay,
  soonestDeadline,
  tabFromHash,
  shortReason,
  statusLine,
} from "../apps/factory-ui/src/lib/runList.js";

const NOW = Date.parse("2026-12-20T17:00:00Z");
const run = (o) => ({ status: "completed", needsYou: false, waits: [], startedAt: "2026-12-20T15:00:00Z", ...o });

describe("run list model", () => {
  const runs = [
    run({ runId: "a1", taskId: "acme-b86w.1", status: "cancelled", startedAt: "2026-12-20T12:00:00Z", reason: "relanzar" }),
    run({ runId: "a2", taskId: "acme-b86w.1", status: "stopped", startedAt: "2026-12-20T15:55:00Z", reason: "Pruebas stopped: verify-diff falló: falta la prueba negativa" }),
    run({ runId: "b1", taskId: "acme-e4fu", status: "waiting", needsYou: true, waits: [{ name: "revision-humana", deadline: "2026-12-22T12:18:00Z" }] }),
    run({ runId: "c1", taskId: "acme-10e4.2", status: "waiting", needsYou: true, waits: [{ name: "revision-humana", deadline: "2026-12-21T12:00:00Z" }] }),
    run({ runId: "d1", taskId: "acme-4exm", status: "running", current: { stage: "implementation", step: "implement" } }),
    run({ runId: "e1", taskId: null, status: "completed", startedAt: "2026-12-19T10:00:00Z" }),
  ];

  test("waiting runs go to their own section, soonest deadline first, and never into the tabs", () => {
    const m = buildListModel(runs, { tab: "all" });
    expect(m.waiting.map((r) => r.runId)).toEqual(["c1", "b1"]);
    expect(m.groups.flatMap((g) => g.attempts.map((r) => r.runId))).not.toContain("b1");
  });

  test("one group per task with the newest attempt as head; cancelled hidden by default", () => {
    const m = buildListModel(runs, { tab: "finished" });
    const legal = m.groups.find((g) => g.key === "acme-b86w.1");
    expect(legal.head.runId).toBe("a2");
    expect(legal.attempts.map((r) => r.runId)).toEqual(["a2"]);
    expect(m.totalByTask.get("acme-b86w.1")).toBe(2);
    const withCancelled = buildListModel(runs, { tab: "finished", showCancelled: true });
    expect(withCancelled.groups.find((g) => g.key === "acme-b86w.1").attempts.length).toBe(2);
  });

  test("tabs: active holds running heads, counts match", () => {
    const m = buildListModel(runs, { tab: "active" });
    expect(m.groups.map((g) => g.key)).toEqual(["acme-4exm"]);
    expect(m.counts).toEqual({ active: 1, finished: 2, all: 3 });
  });

  test("search matches task id or title", () => {
    expect(buildListModel(runs, { tab: "all", query: "4EXM" }).groups.map((g) => g.key)).toEqual(["acme-4exm"]);
  });

  test("finished groups are split into day sections", () => {
    const m = buildListModel(runs, { tab: "finished" });
    expect(sectionsByDay(m.groups, NOW).map((s) => s.label)).toEqual(["Hoy", "Ayer"]);
  });
});

describe("row text", () => {
  test("reason drops the engine prefix; status line per state", () => {
    expect(shortReason("Pruebas stopped: verify-diff falló: x")).toBe("verify-diff falló: x");
    expect(statusLine(run({ status: "running", current: { stage: "implementation", step: "implement" } }))).toBe("02 Taller › Escribir el código");
    expect(statusLine(run({ outcome: { estado: "local_validation_passed", changedFiles: 1 } }))).toBe("Validado en local · 1 archivo");
  });

  test("at most two chips, customer impact beats risk", () => {
    expect(runChips(run({ ficha: { tipo: "ops", impacto: "cliente" }, riskLevel: 2 }))).toEqual([
      { label: "Ops", tone: "neutral" },
      { label: "Cliente", tone: "warn" },
    ]);
    expect(runChips(run({ bead: { issueType: "bug" }, riskLevel: 2 })).map((c) => c.label)).toEqual(["Bug", "Riesgo 2"]);
  });

  test("deadline countdown is urgent under 6 hours and says when it expired", () => {
    expect(deadlineInfo("2026-12-20T20:00:00Z", NOW)).toEqual({ label: "caduca en 3h 00m", urgent: true });
    expect(deadlineInfo("2026-12-22T17:00:00Z", NOW)?.urgent).toBe(false);
    expect(deadlineInfo("2026-12-20T16:00:00Z", NOW)?.label).toBe("caducada");
  });
});

describe("routes", () => {
  test("round-trips list, run and step", () => {
    expect(parseRoute("")).toEqual({ view: "list" });
    expect(parseRoute("#/run/abc")).toEqual({ view: "run", runId: "abc", step: null });
    const r = { view: "run", runId: "abc", step: "revision-humana" };
    expect(parseRoute(routeHash(r))).toEqual(r);
    expect(routeHash({ view: "list" })).toBe("#/");
  });
});

describe("review fixes (Neon, delivery 1)", () => {
  test("a task whose latest attempt waits lives only in Te esperan, not also in Terminados", () => {
    const runs = [
      run({ runId: "x1", taskId: "acme-x", status: "stopped", startedAt: "2026-12-20T10:00:00Z", reason: "fallo" }),
      run({ runId: "x2", taskId: "acme-x", status: "waiting", needsYou: true, startedAt: "2026-12-20T12:00:00Z", waits: [{ name: "revision-humana", deadline: "2026-12-22T12:00:00Z" }] }),
    ];
    const m = buildListModel(runs, { tab: "all" });
    expect(m.waiting.map((r) => r.runId)).toEqual(["x2"]);
    expect(m.groups.length).toBe(0);
    expect(m.attemptOf.get("x2")).toBe(2);
  });

  test("attempt numbers count the whole history; hidden cancelled attempts are reported", () => {
    const runs = [
      run({ runId: "c1", taskId: "acme-y", status: "cancelled", startedAt: "2026-12-20T09:00:00Z" }),
      run({ runId: "c2", taskId: "acme-y", status: "cancelled", startedAt: "2026-12-20T10:00:00Z" }),
      run({ runId: "s3", taskId: "acme-y", status: "stopped", startedAt: "2026-12-20T11:00:00Z" }),
    ];
    const m = buildListModel(runs, { tab: "all" });
    expect(m.groups[0].head.runId).toBe("s3");
    expect(m.attemptOf.get("s3")).toBe(3);
    expect(m.totalByTask.get("acme-y")).toBe(3);
    expect(m.hiddenCancelled.get("acme-y")).toBe(2);
    expect(buildListModel(runs, { tab: "all", showCancelled: true }).hiddenCancelled.get("acme-y")).toBeUndefined();
  });

  test("deadlines: missing ones sort last, offsets compare by instant, invalid gives no label", () => {
    const urgent = run({ runId: "u", needsYou: true, waits: [{ deadline: "2026-12-20T18:00:00+02:00" }] });
    const later = run({ runId: "l", needsYou: true, waits: [{ deadline: "2026-12-20T17:00:00Z" }] });
    const none = run({ runId: "n", needsYou: true, waits: [{ deadline: null }] });
    expect(buildListModel([none, later, urgent]).waiting.map((r) => r.runId)).toEqual(["u", "l", "n"]);
    expect(soonestDeadline(run({ waits: [{ deadline: "2026-12-20T17:00:00Z" }, { deadline: "2026-12-20T18:00:00+02:00" }] }))).toBe("2026-12-20T18:00:00+02:00");
    expect(deadlineInfo("fecha-rota", NOW)).toBeNull();
  });

  test("paused and queued runs are not shown as failures", () => {
    expect(runState(run({ status: "paused" }))).toBe("paused");
    expect(runState(run({ status: "stopped", reason: "encolado tras revisión de conflictos PR" }))).toBe("queued");
    expect(runState(run({ status: "stopped", reason: "verify-diff falló" }))).toBe("failed");
  });

  test("routes ignore the query and survive bad encoding; tab comes from the hash", () => {
    expect(parseRoute("#/run/abc?tab=finished")).toEqual({ view: "run", runId: "abc", step: null });
    expect(parseRoute("#/run/%E0%A4%A")).toEqual({ view: "run", runId: "%E0%A4%A", step: null });
    expect(tabFromHash("#/?tab=finished")).toBe("finished");
    expect(tabFromHash("#/?tab=nope")).toBeNull();
    expect(tabFromHash("#/")).toBeNull();
  });
});

describe("stage track (list stepper)", () => {
  const st = (id: string, status: string, durationMs: number | null = 1000) => ({ id, status, startedAt: "2026-12-20T10:00:00Z", durationMs });
  const states = (run: any) => stageTrack(run)?.map((s: any) => s.state);
  const all3 = (status = "completed") => [st("preflight", status), st("implementation", status), st("validation", status)];

  test("runs recorded before stages existed get no track", () => {
    expect(stageTrack({ status: "completed", stages: [] })).toBeNull();
    expect(stageTrack({ status: "completed" })).toBeNull();
  });
  test("a completed run is all done, with the stage word and duration in the title", () => {
    const run = { status: "completed", stages: all3() };
    expect(states(run)).toEqual(["done", "done", "done"]);
    expect(stageTrack(run)[1].title).toBe("02 Taller · terminada 1s");
  });
  test("a missing duration leaves no trailing space", () => {
    expect(stageTrack({ status: "running", stages: [st("preflight", "running", null)] })[0].title).toBe("01 Encargo · en curso");
  });
  test("a completed run that never reached a station says it did not run, not that it was not needed", () => {
    expect(states({ status: "completed", stages: [st("preflight", "completed")] })).toEqual(["done", "notneeded", "notneeded"]);
    expect(TRACK_STATE_WORD.notneeded).toBe("no se ejecutó");
  });
  test("a live run shows where it is and what is still ahead", () => {
    expect(states({ status: "running", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "running", "pending"]);
  });
  test("a child waiting on an agent turn is running, not waiting on you", () => {
    const run = { status: "running", needsYou: false, current: { stage: "implementation", step: "implement" }, stages: [st("preflight", "completed"), st("implementation", "waiting")] };
    expect(states(run)).toEqual(["done", "running", "pending"]);
  });
  test("only the station holding the human gate is te espera", () => {
    const run = { status: "running", needsYou: true, current: { stage: "preflight", step: "revision-humana" }, stages: [st("preflight", "waiting"), st("implementation", "running")] };
    expect(states(run)).toEqual(["waiting", "running", "pending"]);
  });
  test("a paused run shows its live station paused, and a paused child too", () => {
    expect(states({ status: "paused", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "paused", "pending"]);
    expect(states({ status: "running", stages: [st("preflight", "completed"), st("implementation", "paused")] })).toEqual(["done", "paused", "pending"]);
  });
  test("a failed station is failed and the stations after it did not get there", () => {
    expect(states({ status: "stopped", reason: "verify-diff falló", stages: [st("preflight", "completed"), st("implementation", "completed"), st("validation", "stopped")] })).toEqual(["done", "done", "failed"]);
    expect(states({ status: "failed", stages: [st("preflight", "completed"), st("implementation", "failed")] })).toEqual(["done", "failed", "skipped"]);
  });
  test("a queued stop is not a failure", () => {
    expect(states({ status: "stopped", reason: "Encolado: hay otro run del mismo repo", stages: [st("preflight", "stopped")] })).toEqual(["queued", "skipped", "skipped"]);
  });
  test("a cancelled run is cancelled in every station it did not finish", () => {
    expect(states({ status: "cancelled", stages: [st("preflight", "cancelled")] })).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(states({ status: "cancelled", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "cancelled", "cancelled"]);
  });
  test("a child left live under a run that stopped is failed, never a spinner", () => {
    expect(states({ status: "stopped", reason: "x", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "failed", "skipped"]);
  });
  test("an unknown child status falls back to pending", () => {
    expect(states({ status: "running", stages: [st("preflight", "weird")] })).toEqual(["pending", "pending", "pending"]);
  });
  test("with retries, the last child of a stage counts", () => {
    expect(states({ status: "running", stages: [st("preflight", "failed"), st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "running", "pending"]);
  });
  test("only the station that needs attention keeps its name", () => {
    const named = (run: any) => stageTrack(run).filter((s: any) => s.expanded).map((s: any) => s.id);
    expect(named({ status: "completed", stages: all3() })).toEqual([]);
    expect(named({ status: "running", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["implementation"]);
    expect(named({ status: "running", needsYou: true, current: { stage: "preflight" }, stages: [st("preflight", "running")] })).toEqual(["preflight"]);
    expect(named({ status: "stopped", reason: "x", stages: [st("preflight", "completed"), st("implementation", "completed"), st("validation", "stopped")] })).toEqual(["validation"]);
    expect(named({ status: "cancelled", stages: [st("preflight", "cancelled")] })).toEqual([]);
  });
  test("the list uses the same words as the run page", async () => {
    const { STAGE_STATUS_WORD } = await import("../apps/factory-ui/src/lib/runDetail.js");
    expect(TRACK_STATE_WORD).toEqual(STAGE_STATUS_WORD);
  });
  test("a root run waiting on a sub-workflow is alive: its live station runs", () => {
    expect(states({ status: "waiting", needsYou: false, stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["done", "running", "pending"]);
    expect(states({ status: "completed", needsYou: true, current: { stage: "preflight" }, stages: [st("preflight", "waiting")] })).toEqual(["waiting", "pending", "pending"]);
  });
  test("a child left live under a queued stop is queued", () => {
    expect(states({ status: "stopped", reason: "Encolado: hay un PR abierto", stages: [st("preflight", "running")] })).toEqual(["queued", "skipped", "skipped"]);
  });
  test("paused and queued stations expand; not-run stations stay collapsed", () => {
    const named = (run: any) => stageTrack(run).filter((s: any) => s.expanded).map((s: any) => s.state);
    expect(named({ status: "paused", stages: [st("preflight", "completed"), st("implementation", "running")] })).toEqual(["paused"]);
    expect(named({ status: "stopped", reason: "Encolado: PR", stages: [st("preflight", "stopped")] })).toEqual(["queued"]);
    expect(named({ status: "completed", stages: [st("preflight", "completed")] })).toEqual([]);
  });
});
