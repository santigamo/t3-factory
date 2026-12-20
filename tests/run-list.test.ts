import { describe, expect, test } from "bun:test";
import {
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
    run({ runId: "a1", taskId: "eccos-b86w.1", status: "cancelled", startedAt: "2026-12-20T12:00:00Z", reason: "relanzar" }),
    run({ runId: "a2", taskId: "eccos-b86w.1", status: "stopped", startedAt: "2026-12-20T15:55:00Z", reason: "Pruebas stopped: verify-diff falló: falta la prueba negativa" }),
    run({ runId: "b1", taskId: "eccos-e4fu", status: "waiting", needsYou: true, waits: [{ name: "revision-humana", deadline: "2026-12-22T12:18:00Z" }] }),
    run({ runId: "c1", taskId: "eccos-10e4.2", status: "waiting", needsYou: true, waits: [{ name: "revision-humana", deadline: "2026-12-21T12:00:00Z" }] }),
    run({ runId: "d1", taskId: "eccos-4exm", status: "running", current: { stage: "implementation", step: "implement" } }),
    run({ runId: "e1", taskId: null, status: "completed", startedAt: "2026-12-19T10:00:00Z" }),
  ];

  test("waiting runs go to their own section, soonest deadline first, and never into the tabs", () => {
    const m = buildListModel(runs, { tab: "all" });
    expect(m.waiting.map((r) => r.runId)).toEqual(["c1", "b1"]);
    expect(m.groups.flatMap((g) => g.attempts.map((r) => r.runId))).not.toContain("b1");
  });

  test("one group per task with the newest attempt as head; cancelled hidden by default", () => {
    const m = buildListModel(runs, { tab: "finished" });
    const b86w = m.groups.find((g) => g.key === "eccos-b86w.1");
    expect(b86w.head.runId).toBe("a2");
    expect(b86w.attempts.map((r) => r.runId)).toEqual(["a2"]);
    expect(m.totalByTask.get("eccos-b86w.1")).toBe(2);
    const withCancelled = buildListModel(runs, { tab: "finished", showCancelled: true });
    expect(withCancelled.groups.find((g) => g.key === "eccos-b86w.1").attempts.length).toBe(2);
  });

  test("tabs: active holds running heads, counts match", () => {
    const m = buildListModel(runs, { tab: "active" });
    expect(m.groups.map((g) => g.key)).toEqual(["eccos-4exm"]);
    expect(m.counts).toEqual({ active: 1, finished: 2, all: 3 });
  });

  test("search matches task id or title", () => {
    expect(buildListModel(runs, { tab: "all", query: "4EXM" }).groups.map((g) => g.key)).toEqual(["eccos-4exm"]);
  });

  test("finished groups are split into day sections", () => {
    const m = buildListModel(runs, { tab: "finished" });
    expect(sectionsByDay(m.groups, NOW).map((s) => s.label)).toEqual(["Hoy", "Ayer"]);
  });
});

describe("row text", () => {
  test("reason drops the engine prefix; status line per state", () => {
    expect(shortReason("Pruebas stopped: verify-diff falló: x")).toBe("verify-diff falló: x");
    expect(statusLine(run({ status: "running", current: { stage: "implementation", step: "implement" } }))).toBe("02 Taller › Implementar");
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
      run({ runId: "x1", taskId: "eccos-x", status: "stopped", startedAt: "2026-12-20T10:00:00Z", reason: "fallo" }),
      run({ runId: "x2", taskId: "eccos-x", status: "waiting", needsYou: true, startedAt: "2026-12-20T12:00:00Z", waits: [{ name: "revision-humana", deadline: "2026-12-22T12:00:00Z" }] }),
    ];
    const m = buildListModel(runs, { tab: "all" });
    expect(m.waiting.map((r) => r.runId)).toEqual(["x2"]);
    expect(m.groups.length).toBe(0);
    expect(m.attemptOf.get("x2")).toBe(2);
  });

  test("attempt numbers count the whole history; hidden cancelled attempts are reported", () => {
    const runs = [
      run({ runId: "c1", taskId: "eccos-y", status: "cancelled", startedAt: "2026-12-20T09:00:00Z" }),
      run({ runId: "c2", taskId: "eccos-y", status: "cancelled", startedAt: "2026-12-20T10:00:00Z" }),
      run({ runId: "s3", taskId: "eccos-y", status: "stopped", startedAt: "2026-12-20T11:00:00Z" }),
    ];
    const m = buildListModel(runs, { tab: "all" });
    expect(m.groups[0].head.runId).toBe("s3");
    expect(m.attemptOf.get("s3")).toBe(3);
    expect(m.totalByTask.get("eccos-y")).toBe(3);
    expect(m.hiddenCancelled.get("eccos-y")).toBe(2);
    expect(buildListModel(runs, { tab: "all", showCancelled: true }).hiddenCancelled.get("eccos-y")).toBeUndefined();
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
