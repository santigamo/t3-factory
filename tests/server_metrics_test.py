"""turn_metrics_for_steps (apps/factory-ui/server.py) against a small in-memory copy of T3's tables.
Run: python3 -I tests/server_metrics_test.py (bun test runs it through server-metrics.test.ts)."""

import importlib.util
import json
import pathlib
import sqlite3
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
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


if __name__ == "__main__":
    unittest.main(verbosity=1)
