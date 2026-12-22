"""turn_metrics_for_steps (apps/factory-ui/server.py) against a small in-memory copy of T3's tables.
Run: python3 -I tests/server_metrics_test.py (bun test runs it through server-metrics.test.ts)."""

import importlib.util
import json
import pathlib
import sqlite3
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "apps/factory-ui"))
spec = importlib.util.spec_from_file_location("factory_server", ROOT / "apps/factory-ui/server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)

SCHEMA = """
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT,
  requested_at TEXT, completed_at TEXT, payload_json TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT, run_id TEXT, attempt_ordinal INTEGER,
  provider TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT, thread_id TEXT, provider_thread_id TEXT,
  run_attempt_id TEXT, ordinal INTEGER, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, provider TEXT, driver TEXT,
  provider_instance_id TEXT, last_run_ordinal INTEGER, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, provider_turn_id TEXT, type TEXT, status TEXT, payload_json TEXT);
CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, event_type TEXT, payload_json TEXT);
"""

USAGE = {"usageStatus": "complete", "inputTokens": 1000, "cachedInputTokens": 900, "outputTokens": 50}


def at(sec: float) -> str:
    m, s = divmod(sec, 60)
    return f"2026-12-20T10:{int(m):02d}:{s:06.3f}Z"


class Db:
    def __init__(self, with_events: bool = True):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA if with_events else SCHEMA.replace(
            "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, event_type TEXT, payload_json TEXT);", ""))
        self.threads: set[str] = set()

    def turn(self, thread, run_id, ordinal, req, provider="antigravity", status="completed", ttu=None, tu=None,
             start=None, end=None, raw_payload=None, pth_last=None, pth_ctx=None):
        pth = f"pth-{thread}"
        if pth not in self.threads:
            self.threads.add(pth)
            self.conn.execute("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?,?,?)",
                              (pth, provider, provider, provider, pth_last, json.dumps({"contextUsage": pth_ctx} if pth_ctx else {})))
        self.conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?,?)",
                          (run_id, thread, ordinal, provider, at(req), None, json.dumps({"modelSelection": {"model": "m-sel"}}), provider))
        self.conn.execute("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?,?,?,?,?)", (f"a-{run_id}", run_id, 1, provider, provider))
        payload = raw_payload if raw_payload is not None else json.dumps({"turnTokenUsage": ttu or {}, "tokenUsage": tu or {}})
        self.conn.execute("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?,?,?,?,?,?,?)",
                          (f"pt-{run_id}", thread, pth, f"a-{run_id}", 1, status, at(start if start is not None else req),
                           at(end) if end is not None else None, payload))
        return f"pt-{run_id}"

    def item(self, run_id, typ, start, end, status="completed", raw=None):
        self.conn.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?)",
                          (run_id, f"pt-{run_id}", typ, status, raw if raw is not None else json.dumps({"startedAt": at(start), "completedAt": at(end)})))

    def event(self, thread, event_type, payload):
        self.conn.execute("INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, payload_json) VALUES ('thread',?,?,?)",
                          (thread, event_type, payload if isinstance(payload, str) else json.dumps(payload)))

    def metrics(self, steps):
        return server.turn_metrics_for_steps(self.conn, steps)


def step(name, thread, start, end, turn_id=None, run="wf"):
    return {"run_id": run, "name": name, "thread_id": thread, "turn_id": turn_id,
            "started_at": at(start), "ended_at": at(end) if end is not None else None}


def owned_runs(m, name, run="wf"):
    return [t["providerTurnId"].removeprefix("pt-") for t in m[(run, name)]["turnsDetail"]] if (run, name) in m else []


class Ownership(unittest.TestCase):
    def test_step_owns_its_unrecorded_turn_but_not_a_later_one(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.turn("th", "r2", 2, 20, ttu=USAGE)
        db.turn("th", "r3", 3, 45, ttu=USAGE)  # after the step ended
        m = db.metrics([step("implement", "th", 0, 40, turn_id="r2")])
        self.assertEqual(owned_runs(m, "implement"), ["r1", "r2"])

    def test_shared_thread_splits_between_tech_lead_and_fix(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.turn("th", "r2", 2, 30, ttu=USAGE)
        db.turn("th", "r3", 3, 31, ttu=USAGE)
        m = db.metrics([step("tech-lead", "th", 0, 10, turn_id="r1"), step("tech-lead-fix", "th", 29, 60, turn_id="r3")])
        self.assertEqual(owned_runs(m, "tech-lead"), ["r1"])
        self.assertEqual(owned_runs(m, "tech-lead-fix"), ["r2", "r3"])

    def test_an_open_step_does_not_take_turns_of_the_next_step(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.turn("th", "r2", 2, 30, ttu=USAGE)  # unrecorded, during the second step
        db.turn("th", "r3", 3, 31, ttu=USAGE)
        m = db.metrics([step("a", "th", 0, None, turn_id="r1"), step("b", "th", 29, 60, turn_id="r3")])
        self.assertEqual(owned_runs(m, "a"), ["r1"])
        self.assertEqual(owned_runs(m, "b"), ["r2", "r3"])

    def test_an_open_step_ends_where_the_next_one_starts(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.turn("th", "r2", 2, 30, ttu=USAGE)
        db.turn("th", "r4", 4, 70, ttu=USAGE)  # after the second step ended: nobody's
        m = db.metrics([step("a", "th", 0, None, turn_id="r1"), step("b", "th", 29, 60, turn_id="r2")])
        self.assertEqual(owned_runs(m, "a"), ["r1"])
        self.assertEqual(owned_runs(m, "b"), ["r2"])

    def test_overlapping_windows_give_a_turn_one_owner_the_latest_step(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.turn("th", "r2", 2, 30, ttu=USAGE)
        db.turn("th", "r3", 3, 35, ttu=USAGE)
        m = db.metrics([step("a", "th", 0, 40, turn_id="r1"), step("b", "th", 29, 60, turn_id="r3")])
        self.assertEqual(owned_runs(m, "a"), ["r1"])
        self.assertEqual(owned_runs(m, "b"), ["r2", "r3"])

    def test_times_compare_as_instants_not_text(self):
        # "…00Z" sorts after "…00.500Z" as text, though it is earlier.
        db = Db()
        db.turn("th", "r1", 1, 0, ttu=USAGE)
        db.conn.execute("UPDATE orchestration_v2_projection_runs SET requested_at='2026-12-20T10:00:00.500Z' WHERE run_id='r1'")
        s = step("a", "th", 0, 10)
        s["started_at"] = "2026-12-20T10:00:00Z"
        m = db.metrics([s])
        self.assertEqual(owned_runs(m, "a"), ["r1"])


class Usage(unittest.TestCase):
    def test_unavailable_usage_is_none_never_zero(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu={"usageStatus": "unavailable"})
        m = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]
        self.assertIsNone(m["inputTokens"])
        self.assertIsNone(m["outputTokens"])
        self.assertEqual(m["usageStatus"], "unavailable")
        db.turn("th2", "r2", 1, 1, ttu={"usageStatus": "unavailable", "inputTokens": 0, "cachedInputTokens": 0, "outputTokens": 0, "reasoningTokens": 0})
        t = db.metrics([step("a", "th2", 0, 10, turn_id="r2")])[("wf", "a")]["turnsDetail"][0]
        self.assertEqual([t[k] for k in ("inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens")], [None] * 4)

    def test_mixed_usage_is_partial(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu={"usageStatus": "unavailable"})
        db.turn("th", "r2", 2, 5, ttu=USAGE)
        m = db.metrics([step("a", "th", 0, 10, turn_id="r2")])[("wf", "a")]
        self.assertEqual(m["usageStatus"], "partial")
        self.assertEqual(m["inputTokens"], 1000)

    def test_a_running_turn_is_pending_not_unregistered(self):
        db = Db()
        db.turn("th", "r1", 1, 1, status="running")
        m = db.metrics([step("a", "th", 0, None, turn_id="r1")])[("wf", "a")]
        self.assertEqual(m["usageStatus"], "pending")
        self.assertEqual(m["turnsDetail"][0]["usageStatus"], "pending")

    def test_a_finished_turn_without_usage_is_unavailable(self):
        db = Db()
        db.turn("th", "r1", 1, 1)
        m = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]
        self.assertEqual(m["usageStatus"], "unavailable")


class Context(unittest.TestCase):
    def test_files_being_edited_only_while_the_turn_runs(self):
        for status, want in (("running", ["/w/a.ts", "/w/b.ts"]), ("completed", [])):
            db = Db()
            db.turn("th", "r1", 1, 1, status=status, ttu={**USAGE, "hasSubagents": True})
            for name in ("/w/b.ts", "/w/a.ts", "/w/a.ts"):
                db.item("r1", "file_change", 2, 3, raw=json.dumps({"fileName": name}))
            db.item("r1", "file_change", 2, 3, status="failed", raw=json.dumps({"fileName": "/w/no.ts"}))
            db.item("r1", "command_execution", 2, 3, raw=json.dumps({"fileName": "/w/no.ts"}))
            db.item("r1", "file_change", 2, 3, raw="{not json")
            t = db.metrics([step("implement", "th", 0, None, turn_id="r1")])[("wf", "implement")]["turnsDetail"][0]
            self.assertEqual((t["filesChanged"], t["hasSubagents"]), (want, True))

    def test_context_from_thread_events(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.event("th", "provider-thread.updated", {"lastRunOrdinal": 1, "contextUsage": {"usedTokens": 1234, "maxTokens": 9999}})
        t = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertEqual((t["contextUsed"], t["contextMax"]), (1234, 9999))

    def test_context_from_provider_thread_when_events_were_purged(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE, pth_last=1, pth_ctx={"usedTokens": 777, "maxTokens": 8888})
        t = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertEqual((t["contextUsed"], t["contextMax"]), (777, 8888))

    def test_provider_thread_context_only_for_its_last_run(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE, pth_last=2, pth_ctx={"usedTokens": 777, "maxTokens": 8888})
        t = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertIsNone(t["contextUsed"])


class Speed(unittest.TestCase):
    def test_final_reply_speed(self):
        db = Db()
        db.turn("th", "r1", 1, 0, provider="opencode", ttu=USAGE, tu={"outputTokens": 100, "reasoningOutputTokens": 100}, start=0, end=20)
        db.item("r1", "command_execution", 1, 5)
        db.item("r1", "reasoning", 6, 8)
        db.item("r1", "assistant_message", 8, 10)
        t = db.metrics([step("a", "th", 0, 30, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertEqual((t["speedTps"], t["speedMethod"]), (50.0, "final"))  # (100 + 100 reasoning) / 4 s

    def test_no_speed_from_a_few_tokens(self):
        db = Db()
        db.turn("th", "r1", 1, 0, provider="opencode", ttu=USAGE, tu={"outputTokens": 4}, start=0, end=20)
        db.item("r1", "assistant_message", 8, 10)
        t = db.metrics([step("a", "th", 0, 30, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertIsNone(t["speedTps"])

    def test_no_speed_from_a_span_too_short_to_measure(self):
        db = Db()
        db.turn("th", "r1", 1, 0, provider="opencode", ttu=USAGE, tu={"outputTokens": 400}, start=0, end=20)
        db.item("r1", "assistant_message", 8, 8.1)
        t = db.metrics([step("a", "th", 0, 30, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertIsNone(t["speedTps"])

    def test_claude_decode_speed_from_snapshots(self):
        db = Db()
        pt = db.turn("th", "r1", 1, 0, provider="claudeAgent", ttu=USAGE)
        db.conn.execute("UPDATE orchestration_v2_projection_provider_turns SET provider_turn_id=? WHERE provider_turn_id=?",
                        ("provider-turn:provider:claudeAgent:x", pt))
        for sec, out in ((1, 10), (2, 110), (2, 110), (3, 210)):
            db.event("th", "provider-turn.updated", {"id": "provider-turn:provider:claudeAgent:x",
                     "tokenUsage": {"updatedAt": at(sec), "inputTokens": 5, "cachedInputTokens": 0, "outputTokens": out}})
        t = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertEqual((t["speedTps"], t["speedMethod"]), (100.0, "decode"))

    def test_no_decode_speed_from_two_close_snapshots(self):
        db = Db()
        pt = db.turn("th", "r1", 1, 0, provider="claudeAgent", ttu=USAGE)
        db.conn.execute("UPDATE orchestration_v2_projection_provider_turns SET provider_turn_id=? WHERE provider_turn_id=?",
                        ("provider-turn:provider:claudeAgent:y", pt))
        for sec, out in ((1, 10), (1.002, 12)):
            db.event("th", "provider-turn.updated", {"id": "provider-turn:provider:claudeAgent:y",
                     "tokenUsage": {"updatedAt": at(sec), "inputTokens": 5, "cachedInputTokens": 0, "outputTokens": out}})
        t = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]["turnsDetail"][0]
        self.assertIsNone(t["speedTps"])


class Robustness(unittest.TestCase):
    def test_malformed_json_does_not_raise(self):
        db = Db()
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        db.conn.execute("UPDATE orchestration_v2_projection_runs SET payload_json='{bad'")
        db.item("r1", "command_execution", 1, 2, raw="{bad")
        db.item("r1", "command_execution", 3, 4)
        db.event("th", "provider-thread.updated", "{bad")
        db.event("th", "provider-turn.updated", "{bad")
        db.event("th", "provider-thread.updated", {"lastRunOrdinal": 1, "contextUsage": {"usedTokens": 5, "maxTokens": 10}})
        m = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]
        self.assertEqual(m["inputTokens"], 1000)
        # one bad row skips that row, not the whole query
        self.assertEqual(m["turnsDetail"][0]["toolCalls"], 2)
        self.assertEqual(m["usedTokens"], 5)

    def test_odd_shapes_do_not_raise(self):
        db = Db()
        db.turn("th", "r1", 1, 1, raw_payload=json.dumps({"turnTokenUsage": {"inputTokens": "12", "models": "x"}, "tokenUsage": []}))
        db.conn.execute("UPDATE orchestration_v2_projection_runs SET payload_json=?", (json.dumps({"modelSelection": ["a"]}),))
        m = db.metrics([step("a", "th", 0, 10, turn_id="r1")])[("wf", "a")]
        self.assertEqual(m["inputTokens"], 12)

    def test_strict_reads_fail_loudly_on_every_query(self):
        # archive.py freezes with strict=True: a failed read must raise, never look like "no data".
        cases = [
            ("orchestration_v2_projection_runs", "claudeAgent", {}),
            ("orchestration_v2_projection_run_attempts", "claudeAgent", {}),
            ("orchestration_v2_projection_turn_items", "claudeAgent", {}),
            ("orchestration_events", "antigravity", {}),  # only the context lookup (no context of its own)
            ("orchestration_events", "claudeAgent", {"usedTokens": 10, "maxTokens": 100}),  # only Claude's snapshots
        ]
        for table, provider, tu in cases:
            db = Db()
            db.turn("th", "r1", 1, 1, provider=provider, ttu=USAGE, tu=tu, end=5)
            db.conn.execute(f"DROP TABLE {table}")
            steps = [step("tech-lead", "th", 0, 10, turn_id="r1")]
            with self.subTest(table=table, provider=provider):
                with self.assertRaises(sqlite3.Error):
                    server.turn_metrics_for_steps(db.conn, steps, strict=True)
                server.turn_metrics_for_steps(db.conn, steps)  # the UI stays tolerant

    def test_older_schema_without_events_table(self):
        db = Db(with_events=False)
        db.turn("th", "r1", 1, 1, ttu=USAGE)
        m = db.metrics([step("a", "th", 0, 10, turn_id="r1")])
        self.assertEqual(m[("wf", "a")]["usageStatus"], "complete")


def turn_d(model, inp, cached, out, speed=None, tools=0, reasoning=0, status="completed"):
    return {"model": model, "inputTokens": inp, "cachedInputTokens": cached, "outputTokens": out,
            "reasoningTokens": reasoning, "toolCalls": tools, "speedTps": speed, "status": status}


class RunUsage(unittest.TestCase):
    """usage_from_steps / frozen_usage: the token line of the task list."""

    def test_totals_cache_and_by_model(self):
        steps = [
            {"metrics": {"usageStatus": "complete", "turnsDetail": [turn_d("opus", 1000, 900, 100, tools=3, reasoning=7)]}},
            {"metrics": {"usageStatus": "complete", "turnsDetail": [turn_d("sonnet", 3000, 2100, 200, tools=1), turn_d("opus", 1000, 0, 50)]}},
            {"metrics": None},
        ]
        u = server.usage_from_steps(steps)
        self.assertEqual((u["inputTokens"], u["cachedInputTokens"], u["outputTokens"], u["turns"], u["toolCalls"]), (5000, 3000, 350, 3, 4))
        self.assertAlmostEqual(u["cacheHitRatio"], 0.6)
        self.assertEqual(u["byModel"]["opus"]["inputTokens"], 2000)
        self.assertAlmostEqual(u["byModel"]["opus"]["cacheHitRatio"], 0.45)
        self.assertEqual(u["byModel"]["sonnet"]["turns"], 1)
        self.assertFalse(u["usageIncomplete"])
        self.assertEqual(u["reasoningTokens"], 7)

    def test_partial_usage_marks_incomplete(self):
        steps = [{"metrics": {"usageStatus": "complete", "turnsDetail": [turn_d("a", 10, 0, 1)]}},
                 {"metrics": {"usageStatus": "partial", "turnsDetail": [turn_d("a", 10, 0, 1)]}}]
        self.assertTrue(server.usage_from_steps(steps)["usageIncomplete"])

    def test_running_turn_speed_is_left_out(self):
        u = server.usage_from_steps([{"metrics": {"turnsDetail": [turn_d("a", 10, 0, 100, speed=100),
                                                                  turn_d("a", 10, 0, 5, speed=500, status="running")]}}])
        self.assertEqual(u["speedTps"], 100.0)

    def test_speed_is_total_output_over_total_time(self):
        # 100 tok at 100 tok/s (1 s) and 300 tok at 10 tok/s (30 s): 400 / 31 s, not the mean of 100 and 10.
        u = server.usage_from_steps([{"metrics": {"turnsDetail": [turn_d("a", 10, 0, 100, speed=100), turn_d("a", 10, 0, 300, speed=10), turn_d("a", 10, 0, 50)]}}])
        self.assertEqual(u["speedTps"], 12.9)

    def test_no_speed_and_no_usage_stay_unknown(self):
        u = server.usage_from_steps([{"metrics": {"usageStatus": "unavailable", "turnsDetail": [
            {"model": "g", "inputTokens": None, "cachedInputTokens": None, "outputTokens": None, "speedTps": None}]}}])
        self.assertIsNone(u["inputTokens"])
        self.assertIsNone(u["cacheHitRatio"])
        self.assertIsNone(u["speedTps"])
        self.assertTrue(u["usageIncomplete"])
        self.assertIsNone(server.usage_from_steps([{"metrics": None}]))

    def test_frozen_fallback_when_live_has_no_usage(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old = server.FACTORY_RUNS_DIR
            server.FACTORY_RUNS_DIR = pathlib.Path(tmp)
            try:
                d = pathlib.Path(tmp) / "abc123" / "artifacts"
                d.mkdir(parents=True)
                (d / "metrics.json").write_text(json.dumps({"totals": {"turns": 2, "turnsWithUsage": 2, "usageStatus": "complete",
                    "inputTokens": 1000, "cachedInputTokens": 250, "outputTokens": 40,
                    "byModel": {"m": {"turns": 2, "inputTokens": 1000, "cachedInputTokens": 250, "outputTokens": 40}}}}))
                u = server._run_usage({"runId": "abc123"}, [{"metrics": None}])
                self.assertEqual((u["source"], u["inputTokens"], u["cacheHitRatio"]), ("frozen", 1000, 0.25))
                self.assertIsNone(u["speedTps"])
                self.assertEqual(u["byModel"]["m"]["cacheHitRatio"], 0.25)
                self.assertFalse(u["usageIncomplete"])
                # No usage live nor frozen: the live (empty) usage still says how many turns there were.
                none = server._run_usage({"runId": "nofile"}, [{"metrics": {"turnsDetail": [{"model": "g", "inputTokens": None}]}}])
                self.assertEqual((none["source"], none["turns"], none["inputTokens"]), ("live", 1, None))
                # A file that is valid JSON but not an object does not take the list down.
                bad = pathlib.Path(tmp) / "badjson" / "artifacts"
                bad.mkdir(parents=True)
                (bad / "metrics.json").write_text("[]")
                self.assertIsNone(server.frozen_usage("badjson"))
                # "." and ".." pass the id pattern: they must still never leave the runs folder.
                (pathlib.Path(tmp) / "artifacts").mkdir()
                (pathlib.Path(tmp) / "artifacts" / "metrics.json").write_text((d / "metrics.json").read_text())
                self.assertIsNone(server.frozen_usage("."))
                self.assertIsNone(server.frozen_usage(".."))
                live = server._run_usage({"runId": "abc123"}, [{"metrics": {"turnsDetail": [turn_d("x", 7, 0, 1)]}}])
                self.assertEqual((live["source"], live["inputTokens"]), ("live", 7))
                # A run id that climbs out of the runs folder never reads, even when the file exists there.
                evil = pathlib.Path(tmp).parent / f"{pathlib.Path(tmp).name}-evil" / "artifacts"
                evil.mkdir(parents=True)
                (evil / "metrics.json").write_text((d / "metrics.json").read_text())
                try:
                    self.assertIsNone(server.frozen_usage(f"../{pathlib.Path(tmp).name}-evil"))
                finally:
                    import shutil
                    shutil.rmtree(evil.parent)
            finally:
                server.FACTORY_RUNS_DIR = old

    def test_frozen_usage_is_cached_by_mtime(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old = server.FACTORY_RUNS_DIR
            server.FACTORY_RUNS_DIR = pathlib.Path(tmp)
            server._FROZEN_USAGE_CACHE.clear()
            try:
                d = pathlib.Path(tmp) / "run1" / "artifacts"
                d.mkdir(parents=True)
                f = d / "metrics.json"
                f.write_text(json.dumps({"totals": {"turnsWithUsage": 1, "inputTokens": 10, "cachedInputTokens": 0, "outputTokens": 1}}))
                self.assertEqual(server.frozen_usage("run1")["inputTokens"], 10)
                calls = []
                orig = server._frozen_usage_from
                server._frozen_usage_from = lambda p: calls.append(p) or orig(p)
                try:
                    server.frozen_usage("run1")
                    self.assertEqual(calls, [])
                    f.write_text(json.dumps({"totals": {"turnsWithUsage": 1, "inputTokens": 20, "cachedInputTokens": 0, "outputTokens": 1}}))
                    os.utime(f, (1, 1))
                    self.assertEqual(server.frozen_usage("run1")["inputTokens"], 20)
                    self.assertEqual(len(calls), 1)
                finally:
                    server._frozen_usage_from = orig
            finally:
                server.FACTORY_RUNS_DIR = old
                server._FROZEN_USAGE_CACHE.clear()

    def test_summaries_load_metrics(self):
        src = (ROOT / "apps/factory-ui/server.py").read_text()
        body = src[src.index("def load_run_summaries"):src.index("def read_run_artifact")]
        self.assertIn("include_metrics=True", body)
        self.assertIn('"usage": _run_usage(run, steps)', src)


class WholeReview(unittest.TestCase):
    """The step only counts minors and dropped findings: the detail reads review.json."""

    def test_filter_step_shows_the_file(self):
        import tempfile
        old = server.FACTORY_RUNS_DIR
        with tempfile.TemporaryDirectory() as tmp:
            server.FACTORY_RUNS_DIR = pathlib.Path(tmp)
            try:
                art = pathlib.Path(tmp) / "root1" / "artifacts"
                (art / "iter-2").mkdir(parents=True)
                (art / "review.json").write_text(json.dumps({"menores": [{"id": "H1"}]}))
                (art / "iter-2" / "review.json").write_text(json.dumps({"menores": [{"id": "H2"}]}))
                step = lambda: {"name": "filter-findings", "status": "completed", "result": {"menores": 1}}
                run = server.repair_truncated_checks({"runId": "root1", "childSteps": [step()]})
                self.assertEqual(run["childSteps"][0]["result"], {"menores": [{"id": "H1"}]})
                run = server.repair_truncated_checks({"runId": "x", "input": {"rootRunId": "root1", "iteration": 2}, "childSteps": [step()]})
                self.assertEqual(run["childSteps"][0]["result"], {"menores": [{"id": "H2"}]})
                # The file has what a person decided later: the step keeps what it found.
                found = {**step(), "result": {"menores": 1, "veredicto": "con_hallazgos", "aceptados": []}}
                (art / "review.json").write_text(json.dumps({"menores": [{"id": "H1"}], "veredicto": "limpia", "aceptados": [1]}))
                run = server.repair_truncated_checks({"runId": "root1", "childSteps": [found]})
                self.assertEqual(run["childSteps"][0]["result"], {"menores": [{"id": "H1"}], "veredicto": "con_hallazgos", "aceptados": []})
                (art / "review.json").write_text(json.dumps({"menores": [{"id": "H1"}]}))
                # Two rounds in one run: the step says which, or its stage's name when T3 cut the result.
                kids = [{"runId": "c1", "parentWait": "review"}, {"runId": "c2", "parentWait": "review-r2"}]
                two = [{**step(), "result": {"iteration": 2}}, {**step(), "result": "{cut", "childRunId": "c2"},
                       {**step(), "result": "{cut", "childRunId": "c1"}, {**step(), "name": "aplicar-decisiones", "result": "{cut", "childRunId": "c1"}]
                run = server.repair_truncated_checks({"runId": "root1", "children": kids, "childSteps": two})
                self.assertEqual([s["result"]["menores"][0]["id"] for s in run["childSteps"]], ["H2", "H2", "H1", "H1"])
                run = server.repair_truncated_checks({"runId": "other", "childSteps": [step()]})
                self.assertEqual(run["childSteps"][0]["result"], {"menores": 1})
                # The id comes from the run's input: it never leaves the runs folder.
                (pathlib.Path(tmp) / "runs").mkdir()
                server.FACTORY_RUNS_DIR = pathlib.Path(tmp) / "runs"
                for root in ("../root1", str(pathlib.Path(tmp) / "root1"), ".."):
                    run = server.repair_truncated_checks({"runId": "x", "input": {"rootRunId": root, "iteration": "two"}, "childSteps": [step()]})
                    self.assertEqual(run["childSteps"][0]["result"], {"menores": 1})
            finally:
                server.FACTORY_RUNS_DIR = old


class PausedSummary(unittest.TestCase):
    """A root run waiting on a paused child is listed as paused, with the child's reason."""

    def test_root_waiting_on_paused_child(self):
        run = {"runId": "r", "status": "waiting", "input": {"project": "/x/repo", "task": "t"}, "steps": [],
               "children": [{"workflow": "validation", "status": "paused", "detail": "infraestructura: lock", "steps": [
                   {"name": "checks", "status": "failed"}]}]}
        s = server.summarize_run(run)
        self.assertEqual(s["status"], "paused")
        self.assertEqual(s["reason"], "infraestructura: lock")
        self.assertEqual(s["current"], {"stage": "validation", "step": "checks"})
        run["children"][0]["detail"] = ""
        run["childSteps"] = [{"name": "checks", "status": "failed",
                              "result": {"ok": False, "results": [{"command": "pnpm run check", "ok": False, "exitCode": 75}]}}]
        fallback = server._stop_reason(run)
        self.assertTrue(fallback)
        self.assertEqual(server.summarize_run(run)["reason"], fallback)
        # Cancelled with the child still marked paused: the run's own reason, not the child's.
        run["status"], run["detail"], run["children"][0]["detail"] = "cancelled", "cancelado por el supervisor", "infraestructura: lock"
        s2 = server.summarize_run(run)
        self.assertEqual((s2["status"], s2["reason"]), ("cancelled", "cancelado por el supervisor"))
        run["status"], run["detail"] = "waiting", None
        run["children"][0]["status"] = "completed"
        self.assertEqual(server.summarize_run(run)["status"], "waiting")

    def test_list_track_drops_the_validation_the_fix_superseded(self):
        kids = [{"workflow": "pre-check", "startedAt": "1", "status": "completed"},
                {"workflow": "implementation", "startedAt": "2", "status": "completed"},
                {"workflow": "validation", "startedAt": "3", "status": "completed"},
                {"workflow": "implementation", "startedAt": "4", "status": "running"}]
        ids = [(c["workflow"], c["startedAt"]) for c in server._current_children(kids)]
        self.assertEqual(ids, [("pre-check", "1"), ("implementation", "4")])
        kids.append({"workflow": "validation", "startedAt": "5", "status": "running"})
        self.assertEqual([c["startedAt"] for c in server._current_children(kids)], ["1", "4", "5"])
        # Through the summary: the stage track has one validation, and the paused one counts only if current.
        kids[2]["status"] = "paused"
        run = {"runId": "r", "status": "waiting", "input": {"project": "/x/repo", "task": "t"}, "steps": [], "children": kids}
        s = server.summarize_run(run)
        self.assertEqual([(st["id"], st["startedAt"]) for st in s["stages"]], [("preflight", "1"), ("implementation", "4"), ("validation", "5")])
        self.assertEqual(s["status"], "waiting")

    def test_the_round_back_supersedes_the_first_review_unless_it_never_got_to_the_pr(self):
        kid = lambda wf, at, wait=None, status="completed": {"workflow": wf, "startedAt": at, "status": status, "parentWait": wait or wf}
        first = [kid("implementation", "2"), kid("validation", "3"), kid("review", "4")]
        at = lambda kids, status: [c["startedAt"] for c in server._current_children(kids, status)]
        back = [kid("implementation", "5", "implementation-r2")]
        self.assertEqual(at(first + back, "waiting"), ["5"])
        back += [kid("validation", "6", "validation-r2", "stopped")]
        self.assertEqual(at(first + back, "stopped"), ["5", "6"])
        self.assertEqual(at(first + back, "completed"), ["2", "3", "4"])
        # Through the summary, which knows how the run ended.
        run = {"runId": "r", "status": "completed", "input": {"project": "/x/repo", "task": "t"}, "steps": [], "children": first + back}
        self.assertEqual([st["startedAt"] for st in server.summarize_run(run)["stages"]], ["2", "3", "4"])

    def test_running_child_points_at_its_running_step_not_an_old_failure(self):
        run = {"runId": "r", "status": "running", "input": {"project": "/x/repo", "task": "t"}, "steps": [],
               "children": [{"workflow": "validation", "status": "running", "steps": [
                   {"name": "checks", "status": "running"}, {"name": "draft-pr", "status": "failed"}]}]}
        self.assertEqual(server.summarize_run(run)["current"], {"stage": "validation", "step": "checks"})

    def test_rebuilt_checks_read_the_pass_and_retry_logs(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old = server.FACTORY_RUNS_DIR
            server.FACTORY_RUNS_DIR = pathlib.Path(tmp)
            try:
                d = pathlib.Path(tmp) / "root1"
                (d / "artifacts" / "checks").mkdir(parents=True)
                ev = {"event": "validation.checks", "eventKey": "child2:validation.checks", "iteration": 1, "attempt": 2,
                      "commands": [{"command": "pnpm run check", "ok": False, "exitCode": 1}]}
                (d / "events.jsonl").write_text(json.dumps(ev) + "\n")
                for name, body in [("1-check.log", "FIRST PASS"), ("a2-1-check.log", "SECOND"), ("a2-1-check-retry.log", "SECOND RETRY")]:
                    (d / "artifacts" / "checks" / name).write_text(f"COMMAND: x\n\n--- STDOUT ---\n{body}\n\n--- STDERR ---\n{body}\n")
                for order in (lambda xs: xs, lambda xs: list(reversed(xs))):
                    real = server.list_run_artifacts
                    server.list_run_artifacts = lambda rid, real=real, order=order: order(real(rid))
                    try:
                        got = server._checks_from_events("root1", "child2")
                    finally:
                        server.list_run_artifacts = real
                    tail = got["results"][0].get("stderrTail", "") + got["results"][0].get("stdoutTail", "")
                    self.assertIn("SECOND RETRY", tail)
                    self.assertNotIn("FIRST PASS", tail)
            finally:
                server.FACTORY_RUNS_DIR = old

    def test_the_factory_files_fill_what_t3_no_longer_has(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old, server.FACTORY_RUNS_DIR = server.FACTORY_RUNS_DIR, pathlib.Path(tmp)
            try:
                art = pathlib.Path(tmp) / "root1" / "artifacts"
                art.mkdir(parents=True)
                kept = {"turnsDetail": [{"inputTokens": 5}]}
                (art / "metrics.json").write_text(json.dumps({"steps": [{"runId": "c1", "name": "implement", "metrics": kept}, {"runId": "c1", "name": "x", "metrics": None}, None]}))
                step = lambda name, **o: {"name": name, "hasThread": True, "metrics": None, "childRunId": "c1", **o}
                live = {"turnsDetail": [{"inputTokens": 9}]}
                run = {"runId": "root1", "input": {}, "steps": [], "childSteps": [step("implement"), step("x"), step("implement", childRunId="c2"), step("implement", metrics=live)],
                       "children": [{"runId": "c1", "steps": [{"name": "implement", "hasThread": True, "metrics": None}]}]}
                out = server.fill_frozen_metrics(run)
                self.assertEqual([s["metrics"] for s in out["childSteps"]], [kept, None, None, live])
                self.assertEqual(out["children"][0]["steps"][0]["metrics"], kept)
                # The list too: what nobody kept is said, not left out.
                used = lambda steps: (lambda u: (u["inputTokens"], u["usageIncomplete"]))(server.usage_from_steps(steps))
                full = {"turnsDetail": [{"inputTokens": 100, "status": "completed"}], "usageStatus": "complete"}
                self.assertEqual(used([step("a", metrics=full)]), (100, False))
                self.assertEqual(used([step("a", metrics=full), step("gone")]), (100, True))
                self.assertEqual(used([step("a", metrics=full), step("now", status="running"), step("never", hasThread=False)]), (100, False))
                # What the review asks, as the run wrote it.
                self.assertIsNone(server.asked_blockers({"rootRunId": "root1"}, "child"))
                (art / "blockers.json").write_text(json.dumps([{"id": "b1"}, 3, {"x": 1}]))
                self.assertEqual(server.asked_blockers({"rootRunId": "root1"}, "child"), [{"id": "b1"}])
                self.assertEqual(server.asked_blockers(None, "root1"), [{"id": "b1"}])
                with tempfile.TemporaryDirectory() as away:
                    (pathlib.Path(away) / "artifacts").mkdir()
                    (pathlib.Path(away) / "artifacts" / "blockers.json").write_text("[]")
                    (pathlib.Path(tmp) / "link").symlink_to(away)
                    self.assertIsNone(server.asked_blockers({"rootRunId": "link"}, "x"))
                for bad in ("../root1", "..", 7):
                    self.assertIsNone(server.asked_blockers({"rootRunId": bad}, "root1"))
            finally:
                server.FACTORY_RUNS_DIR = old

    def test_the_questions_of_a_group_are_one_wait(self):
        at = lambda m: f"2026-01-01T00:{m:02d}:00Z"
        ask = lambda name, start, end=None, result=None: {"name": name, "kind": "ask", "status": "completed" if end else "running", "startedAt": at(start), "endedAt": at(end) if end else None, "durationMs": None, "result": result}
        step = lambda name, start, result=None: {"name": name, "kind": "step", "status": "completed", "startedAt": at(start), "endedAt": at(start), "durationMs": 0, "result": result}
        before, after = step("tech-lead", 0), step("next", 40)
        both = [ask("revision-humana.b1", 1, 9, {"choice": "A"}), ask("revision-humana.b2", 2, 30, {"choice": "B"})]
        done = server.fold_questions([before, *both, step("revision-humana", 30, {"accion": "implementar"}), after])
        self.assertEqual([s["name"] for s in done], ["tech-lead", "revision-humana", "next"])
        self.assertEqual((done[1]["kind"], done[1]["startedAt"], done[1]["durationMs"], done[1]["result"]), ("wait", at(1), 29 * 60000, {"accion": "implementar"}))
        # One answered and one not: still waiting, since the first was asked.
        half = server.fold_questions([before, both[0], ask("revision-humana.b2", 2)])
        self.assertEqual([(s["name"], s["status"], s["startedAt"], s["endedAt"]) for s in half[1:]], [("revision-humana", "running", at(1), None)])
        # An answer that ended the run leaves nothing put together; nobody answering, not even that.
        self.assertEqual(server.fold_questions([both[0], ask("revision-humana.b2", 2, 10, {"choice": "Parar el run"})])[0]["result"], {"accion": "parar", "decisiones": []})
        self.assertIsNone(server.fold_questions([ask("ampliar-alcance-2.decision", 2, 10)])[0]["result"])
        self.assertEqual(server.fold_questions([ask("ampliar-alcance-2.decision", 2, 10)])[0]["name"], "ampliar-alcance-2")
        self.assertEqual(server.fold_questions([ask("ampliar-alcance.decision", 2, 10, {"choice": "No ampliar y parar"})])[0]["result"]["accion"], "parar")
        self.assertEqual(server.fold_questions([ask("revision-humana.veredicto", 2, 10, {"choice": "Cerrar como ya resuelto"})])[0]["result"]["accion"], "cerrar")
        # T3 leaves as running the questions it closes with the run: nothing waits there any more.
        stop = ask("revision-humana.b1", 1, 9, {"choice": "Parar el run"})
        over = server.fold_questions([stop, ask("revision-humana.b2", 2)], at(9))[0]
        self.assertEqual((over["status"], over["endedAt"], over["durationMs"], over["result"]["accion"]), ("completed", at(9), 8 * 60000, "parar"))
        # Answered one and then cancelled the run: that is not stopping it with an answer.
        for left, status in ((ask("revision-humana.b2", 2), "cancelled"), ({**ask("revision-humana.b2", 2, 20), "status": "failed"}, "failed")):
            gone = server.fold_questions([both[0], left], at(20))[0]
            self.assertEqual((gone["status"], gone["endedAt"], gone["result"]), (status, at(20), None))
        self.assertEqual(server.fold_questions([{**both[0], "startedAt": None}, ask("revision-humana.b2", 2)])[0]["startedAt"], at(2))
        # A run from before: its wait as it was. Nor is somebody else's question touched.
        old = [before, {**step("revision-humana", 3), "kind": "wait"}, ask("approval", 4), {**step("a-b.c", 5), "kind": "agent"}]
        self.assertEqual(server.fold_questions(old), old)

    def test_open_questions_of_a_group_and_the_ones_left(self):
        q = lambda name, id, deadline, over={}: {"name": name, "kind": "ask", "title": f"T {id}", "choices": ["A"], "data": {"factory": {"id": id}}, "deadline": deadline, "openedAt": deadline, "raw": {}, **over}
        plain = {"name": "approval", "kind": "ask", "choices": ["x"]}
        waits = server.group_waits([q("revision-humana.b-1", "b 1", "2026-01-03"), plain, q("revision-humana.b2", "b2", "2026-01-02"), q("ampliar-alcance.decision", "decision", None, {"data": None})])
        self.assertEqual([w["name"] for w in waits], ["revision-humana", "approval", "ampliar-alcance"])
        self.assertEqual([(x["wait"], x["id"], x["title"]) for x in waits[0]["questions"]], [("revision-humana.b-1", "b 1", "T b 1"), ("revision-humana.b2", "b2", "T b2")])
        self.assertEqual((waits[0]["deadline"], waits[2]["deadline"], waits[2]["questions"][0]["id"]), ("2026-01-02", None, "decision"))
        blockers = [{"id": "b 1"}, {"id": "b2"}, {"id": "b3"}]
        self.assertEqual(server.still_asked(blockers, waits[0]["questions"][1:]), [{"id": "b2"}])
        self.assertEqual(server.still_asked(blockers, None), blockers)
        self.assertIsNone(server.still_asked(None, []))

    def test_answers_go_one_by_one_and_a_late_one_is_told(self):
        sent, fed = [], []
        class Page(server.FactoryUIHandler):
            def __init__(self, body):
                self.path, self.headers, self.body, self.said = "/api/answers", {"Content-Type": "application/json"}, body, None
            def read_json_body(self):
                return self.body
            def send_json(self, status, data):
                self.said = (int(status), data)
        old = (server.run_t3_cli, server.append_feedback, server.is_local_request)
        said = {"g-g.late": (0, "Kept until a run waits for it.\n", ""), "g-g.bad": (1, "", "NO"), "g-g.twice": (0, "Already delivered.\n", "")}
        server.run_t3_cli = lambda args: (sent.append(args), said.get(args[6], (0, "Delivered.\n", "")))[1]
        server.append_feedback = lambda root, entry: fed.append((root, entry))
        server.is_local_request = lambda _h: True
        try:
            def post(*answers, **over):
                p = Page({"runId": "c", "rootRunId": "r", "group": "g-g", "accion": "implementar", "decisiones": [{"id": "1"}], "answers": list(answers), **over})
                p.do_POST()
                return p.said
            self.assertEqual(post({"wait": "g-g.1", "choice": "A", "reason": "n"}, {"wait": "g-g.2", "choice": "B", "reason": " "})[0], 200)
            self.assertEqual([(json.loads(a[2]), a[3:]) for a in sent], [({"choice": "A", "reason": "n"}, ["--run", "c", "--wait", "g-g.1"]), ({"choice": "B"}, ["--run", "c", "--wait", "g-g.2"])])
            self.assertEqual((fed[0][0], fed[0][1]["wait"], fed[0][1]["decisiones"]), ("r", "g-g", [{"id": "1"}]))
            late = post({"wait": "g-g.1", "choice": "A"}, {"wait": "g-g.late", "choice": "A"}, {"wait": "g-g.3", "choice": "A"})
            self.assertEqual((late[0], "ya no está abierta" in late[1]["error"], "1 de 3" in late[1]["error"]), (409, True, True))
            self.assertEqual(post({"wait": "g-g.bad", "choice": "A"}), (502, {"error": "NO"}))
            self.assertEqual(post({"wait": "g-g.twice", "choice": "Parar el run"})[0], 409)
            self.assertEqual((len(sent), len(fed)), (6, 1))
            for bad in ([], [{"wait": "other.1", "choice": "A"}], [{"wait": "g-g.1"}], ["x"]):
                self.assertEqual(post(*bad)[0], 400)
            self.assertEqual(len(sent), 6)
        finally:
            server.run_t3_cli, server.append_feedback, server.is_local_request = old

    def test_the_list_counts_only_what_is_asked(self):
        pre = {"veredicto": "implementar", "bloqueantes": [{"id": "b1", "pregunta": "Q", "opciones": ["a"]}]}
        steps = [{"name": "tech-lead", "status": "completed", "result": pre}, {"name": "detectar-conflictos", "status": "completed", "result": {"status": "conflict", "conflicts": [{"number": 1}]}}]
        def ask(asked):
            run = {"runId": "r", "status": "waiting", "input": {}, "steps": steps, "childSteps": steps, "children": [], "openWaits": [{"name": "revision-humana", **asked}]}
            w = server.summarize_run(run)["waits"][0]
            return w["decisions"], [b["id"] for b in w["blockers"]], w["blockers"][-1]["opciones"]
        self.assertEqual(ask({})[:2], (2, ["b1", "pr-conflict"]))
        self.assertEqual(ask({"asked": [{"id": "b1"}]})[:2], (1, ["b1"]))
        self.assertEqual(ask({"asked": [{"id": "pr-conflict", "opciones": ["x", "y"]}]}), (1, ["pr-conflict"], ["x", "y"]))
        # T3 cut the step it came from: the question is still there.
        steps[:] = steps[:1]
        self.assertEqual(ask({"asked": [{"id": "pr-conflict", "opciones": ["x"]}]}), (1, ["pr-conflict"], ["x"]))

    def test_rebuilt_checks_say_the_cleanup_was_undone(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            old, server.FACTORY_RUNS_DIR = server.FACTORY_RUNS_DIR, pathlib.Path(tmp)
            try:
                (pathlib.Path(tmp) / "root1").mkdir()
                ev = {"event": "validation.checks", "eventKey": "c:validation.checks", "ok": True, "commands": []}
                write = lambda e: (pathlib.Path(tmp) / "root1" / "events.jsonl").write_text(json.dumps(e) + "\n")
                write({**ev, "sinLimpieza": "bun test"})
                self.assertEqual(server._checks_from_events("root1", "c")["sinLimpieza"], {"command": "bun test"})
                write(ev)
                self.assertNotIn("sinLimpieza", server._checks_from_events("root1", "c"))
            finally:
                server.FACTORY_RUNS_DIR = old

    def test_check_logs_by_pass_prefer_the_retry(self):
        m = server.CHECK_LOG_RE.match("artifacts/checks/a2-3-check-retry.log")
        self.assertEqual((m.group(2), m.group(3), m.group(4)), ("2", "3", "-retry"))
        self.assertEqual(server.CHECK_LOG_RE.match("artifacts/iter-2/checks/1-lint.log").group(1, 2, 3), ("2", None, "1"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
