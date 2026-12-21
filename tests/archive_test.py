"""archive.py (apps/factory-ui): freezing per-turn metrics and conversations before T3 compacts them.
Run: python3 -I tests/archive_test.py (bun test runs it through archive.test.ts)."""

import importlib.util
import json
import pathlib
import sqlite3
import sys
import fcntl
import tempfile
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "apps/factory-ui"))
spec = importlib.util.spec_from_file_location("factory_archive", ROOT / "apps/factory-ui/archive.py")
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)

SCHEMA = """
CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, workflow TEXT, status TEXT, started_at TEXT, ended_at TEXT,
  parent_run_id TEXT, input_json TEXT);
CREATE TABLE workflow_steps (run_id TEXT, name TEXT, kind TEXT, status TEXT, attempts INTEGER, detail TEXT,
  thread_id TEXT, turn_id TEXT, started_at TEXT, ended_at TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, provider_turn_id TEXT,
  parent_item_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
"""


def turn(tid, **over):
    base = {
        "providerTurnId": tid, "ordinal": 1, "provider": "antigravity", "providerInstanceId": "antigravity", "model": "m1",
        "modelOptions": None, "status": "completed", "startedAt": "a", "completedAt": "b", "durationMs": 1000,
        "usageStatus": "complete", "inputTokens": 100, "cachedInputTokens": 50, "cacheCreationTokens": None,
        "outputTokens": 10, "reasoningTokens": 5, "cacheHitRatio": 0.5, "contextUsed": 4000, "contextMax": 100000,
        "toolCalls": 2, "toolMs": 300, "errors": 0, "speedTps": 40.0, "speedMethod": "decode",
    }
    base.update(over)
    return base


class Fixture:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runs_root = pathlib.Path(self.tmp.name)
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.metrics = {}
        self.strict_calls = []

        def fake_metrics(conn, rows, strict=False):
            self.strict_calls.append(strict)
            return self.metrics

        archive.server.turn_metrics_for_steps = fake_metrics

    def run(self, run_id, workflow="factory", parent=None, input_json=None):
        self.conn.execute("INSERT INTO workflow_runs VALUES (?,?,?,?,?,?,?)", (run_id, workflow, "completed", run_id, None, parent, input_json))

    def step(self, run_id, name, thread):
        self.conn.execute("INSERT INTO workflow_steps VALUES (?,?,?,?,?,?,?,?,?,?)", (run_id, name, "agent", "completed", 1, None, thread, None, "2026-12-20T10:00:00Z", None))

    def item(self, item_id, thread, ordinal, payload, type_="assistant_message"):
        self.conn.execute(
            "INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?,?,?)",
            (item_id, thread, "r", "pt1", None, ordinal, type_, "completed", "now", json.dumps(payload)),
        )

    def freeze(self, rid="root"):
        return archive.freeze_run(self.conn, rid, self.runs_root)

    def doc(self, rid="root"):
        return json.loads((self.runs_root / rid / "artifacts/metrics.json").read_text())


class FreezeTest(unittest.TestCase):
    def setUp(self):
        self.f = Fixture()
        self.f.run("root")
        self.f.run("pre", "pre-check", parent="root")
        self.f.step("pre", "tech-lead", "thread:tl")

    def tearDown(self):
        self.f.tmp.cleanup()

    def test_a_value_once_captured_is_never_replaced_by_a_missing_one(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1")]}}
        self.f.freeze()
        # A day later T3 compacted its events: context and speed are gone, and so is a whole turn.
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t2", contextUsed=None, speedTps=None)]}}
        self.f.freeze()
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", contextUsed=None, contextMax=None, speedTps=None), turn("t2", contextUsed=None)]}}
        self.f.freeze()
        steps = self.f.doc()["steps"]
        t1 = next(t for t in steps[0]["metrics"]["turnsDetail"] if t["providerTurnId"] == "t1")
        self.assertEqual((t1["contextUsed"], t1["contextMax"], t1["speedTps"]), (4000, 100000, 40.0))
        self.assertEqual(steps[0]["metrics"]["turns"], 2)
        # A new value does replace an old one.
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", outputTokens=99)]}}
        self.f.freeze()
        t1 = next(t for t in self.f.doc()["steps"][0]["metrics"]["turnsDetail"] if t["providerTurnId"] == "t1")
        self.assertEqual(t1["outputTokens"], 99)

    def test_counts_of_vanished_items_and_live_snapshots_do_not_overwrite(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", toolCalls=7, toolMs=900, errors=1)]}}
        self.f.freeze()
        # The turn's items are gone: the counts read 0, which is not the truth.
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", toolCalls=0, toolMs=0, errors=0)]}}
        self.f.freeze()
        t1 = self.f.doc()["steps"][0]["metrics"]["turnsDetail"][0]
        self.assertEqual((t1["toolCalls"], t1["toolMs"], t1["errors"]), (7, 900, 1))
        # Frozen while running (live snapshot), then finished without totals: the snapshot is not the total.
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t2", status="running", usageStatus="pending", inputTokens=40)]}}
        self.f.freeze()
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t2", usageStatus="unavailable", inputTokens=None, cachedInputTokens=None, outputTokens=None, reasoningTokens=None, cacheHitRatio=None)]}}
        self.f.freeze()
        t2 = next(t for t in self.f.doc()["steps"][0]["metrics"]["turnsDetail"] if t["providerTurnId"] == "t2")
        self.assertEqual((t2["usageStatus"], t2["inputTokens"], t2["outputTokens"]), ("unavailable", None, None))

    def test_a_recovered_turn_keeps_its_place(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", ordinal=1, contextUsed=1000), turn("t2", ordinal=2, contextUsed=9000)]}}
        self.f.freeze()
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t2", ordinal=2, contextUsed=9000)]}}
        self.f.freeze()
        m = self.f.doc()["steps"][0]["metrics"]
        self.assertEqual([t["providerTurnId"] for t in m["turnsDetail"]], ["t1", "t2"])
        self.assertEqual(m["usedTokens"], 9000)

    def test_runs_t3_no_longer_lists_are_kept(self):
        self.f.freeze()
        self.f.conn.execute("DELETE FROM workflow_runs WHERE run_id = 'pre'")
        self.f.freeze()
        self.assertEqual(sorted(r["runId"] for r in self.f.doc()["runs"]), ["pre", "root"])

    def test_a_failed_read_fails_the_freeze_instead_of_freezing_nothing(self):
        self.f.freeze()
        self.assertEqual(self.f.strict_calls, [True])
        with self.assertRaises(sqlite3.Error):
            archive.server._rows(self.f.conn, "SELECT * FROM missing_table", [], strict=True)
        # The UI stays tolerant: importing archive changes nothing for it.
        self.assertEqual(archive.server._rows(self.f.conn, "SELECT * FROM missing_table", []), [])

    def test_a_missing_runs_folder_is_created_private(self):
        runs_root = self.f.runs_root / "not-yet"
        archive.freeze_run(self.f.conn, "root", runs_root)
        self.assertEqual(runs_root.stat().st_mode & 0o777, 0o700)
        self.assertTrue((runs_root / "root/artifacts/metrics.json").exists())

    def test_two_freezes_of_a_run_take_turns(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1")]}}
        self.f.freeze()
        lock = open(self.f.runs_root / "root/artifacts/.freeze.lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX)
        conn2 = self.f.conn
        done = []
        th = threading.Thread(target=lambda: done.append(archive.freeze_run(conn2, "root", self.f.runs_root)))
        th.start()
        time.sleep(0.3)
        self.assertEqual(done, [])  # waiting for the other freeze
        # Meanwhile the run ended: the waiting freeze must write what T3 says now.
        self.f.conn.execute("UPDATE workflow_runs SET status = 'cancelled' WHERE run_id = 'root'")
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()
        th.join(5)
        self.assertEqual(len(done), 1)
        self.assertEqual(next(r["status"] for r in self.f.doc()["runs"] if r["runId"] == "root"), "cancelled")

    def test_a_step_t3_no_longer_lists_is_kept(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1")]}}
        self.f.freeze()
        self.f.conn.execute("DELETE FROM workflow_steps")
        self.f.metrics = {}
        self.f.freeze()
        doc = self.f.doc()
        self.assertEqual([s["name"] for s in doc["steps"]], ["tech-lead"])
        self.assertEqual(doc["totals"]["turns"], 1)

    def test_totals_add_up_every_step_and_model(self):
        self.f.step("pre", "advisor", "thread:adv")
        self.f.metrics = {
            ("pre", "tech-lead"): {"turnsDetail": [turn("t1"), turn("t2", inputTokens=None, cachedInputTokens=None, outputTokens=None, reasoningTokens=None, usageStatus="unavailable")]},
            ("pre", "advisor"): {"turnsDetail": [turn("t3", model="m2", inputTokens=300)]},
        }
        self.f.freeze()
        t = self.f.doc()["totals"]
        self.assertEqual((t["agentSteps"], t["turns"], t["turnsWithUsage"], t["inputTokens"], t["toolCalls"]), (2, 3, 2, 400, 6))
        self.assertEqual(t["usageStatus"], "partial")
        self.assertEqual(t["byModel"]["m2"]["inputTokens"], 300)
        self.assertEqual((t["byModel"]["m1"]["turns"], t["byModel"]["m1"]["turnsWithUsage"]), (2, 1))

    def test_a_model_without_reported_usage_is_not_counted_as_zero(self):
        self.f.metrics = {("pre", "tech-lead"): {"turnsDetail": [turn("t1", model="mx", inputTokens=None, cachedInputTokens=None, outputTokens=None, reasoningTokens=None)]}}
        self.f.freeze()
        mx = self.f.doc()["totals"]["byModel"]["mx"]
        self.assertEqual((mx["turns"], mx["turnsWithUsage"], mx["inputTokens"], mx["outputTokens"]), (1, 0, None, None))

    def test_every_iteration_and_its_children_belong_to_the_root(self):
        self.f.run("iter2", input_json=json.dumps({"rootRunId": "root", "iteration": 2}))
        self.f.run("impl2", "implementation", parent="iter2")
        self.f.step("impl2", "implement", "thread:w2")
        self.f.run("other", input_json=json.dumps({"rootRunId": "elsewhere"}))
        self.f.step("other", "implement", "thread:x")
        self.f.freeze()
        doc = self.f.doc()
        self.assertEqual(sorted(r["runId"] for r in doc["runs"]), ["impl2", "iter2", "pre", "root"])
        self.assertEqual(sorted(s["name"] for s in doc["steps"]), ["implement", "tech-lead"])

    def test_a_run_unknown_to_t3_writes_nothing(self):
        self.assertIn("skipped", self.f.freeze("nope"))
        self.assertFalse((self.f.runs_root / "nope").exists())

    def test_run_ids_cannot_leave_the_runs_folder(self):
        for bad in ["../x", "a/b", "..", "", "x" * 81]:
            with self.assertRaises(ValueError):
                archive.run_dir(bad, self.f.runs_root)


class CancelTest(unittest.TestCase):
    def test_a_run_cancelled_from_the_ui_is_frozen_under_its_root(self):
        f = Fixture()
        try:
            f.run("root")
            f.run("iter2", input_json=json.dumps({"rootRunId": "root", "iteration": 2}))
            f.step("iter2", "implement", "thread:w")
            f.metrics = {("iter2", "implement"): {"turnsDetail": [turn("t1")]}}
            srv = archive.server
            saved = (srv.connect_ro, srv.FACTORY_RUNS_DIR)
            srv.connect_ro, srv.FACTORY_RUNS_DIR = (lambda: f.conn), f.runs_root
            try:
                res = srv.freeze_after_cancel("iter2")
            finally:
                srv.connect_ro, srv.FACTORY_RUNS_DIR = saved
            self.assertEqual(res.get("rootRunId"), "root")
            self.assertEqual(f.doc("root")["totals"]["turns"], 1)
            # A failure never turns the done cancel into an error.
            srv.connect_ro = lambda: (_ for _ in ()).throw(sqlite3.OperationalError("locked"))
            try:
                self.assertIn("error", srv.freeze_after_cancel("iter2"))
            finally:
                srv.connect_ro = saved[0]
        finally:
            f.tmp.cleanup()


class ConversationTest(unittest.TestCase):
    def setUp(self):
        self.f = Fixture()
        self.f.run("root")
        self.f.step("root", "tech-lead", "thread:tl")

    def tearDown(self):
        self.f.tmp.cleanup()

    def conversation(self):
        rel = self.f.doc()["steps"][0]["conversation"]
        return [json.loads(l) for l in (self.f.runs_root / "root/artifacts" / rel).read_text().splitlines()]

    def test_items_are_merged_by_id_and_never_lost(self):
        self.f.item("i2", "thread:tl", 2, {"text": "second"})
        self.f.item("i1", "thread:tl", 1, {"text": "first"})
        self.f.freeze()
        self.assertEqual([i["payload"]["text"] for i in self.conversation()], ["first", "second"])
        # The thread was deleted in T3: what was frozen stays, and new items are added.
        self.f.conn.execute("DELETE FROM orchestration_v2_projection_turn_items")
        self.f.item("i1", "thread:tl", 1, {"text": "first, edited"})
        self.f.freeze()
        self.assertEqual([i["payload"]["text"] for i in self.conversation()], ["first, edited", "second"])

    def test_secrets_are_redacted_and_huge_outputs_cut(self):
        token = "eyJ" + "a" * 20 + "." + "b" * 20 + "." + "c" * 20
        self.f.item("i1", "thread:tl", 1, {"output": f"token {token}", "big": "x" * 100000}, "command_execution")
        self.f.freeze()
        payload = self.conversation()[0]["payload"]
        self.assertNotIn(token, json.dumps(payload))
        self.assertIn("[REDACTED_JWT]", payload["output"])
        self.assertLess(len(payload["big"]), archive.STRING_CAP + 200)
        self.assertIn("recortados", payload["big"])

    def test_redacting_a_huge_output_takes_linear_time(self):
        for text in ("a" * 300000, ("word" * 40 + " ") * 2000):
            t0 = time.time()
            archive.server.redact_secrets(text)
            self.assertLess(time.time() - t0, 0.5)
        self.assertEqual(archive.server.redact_secrets("go to xhttps://me:pw@host"), "go to xhttps://me:[REDACTED]@host")

    def test_a_secret_split_by_the_cut_is_still_redacted(self):
        jwt = "eyJ" + "a" * 20 + "." + "b" * 20 + "." + "c" * 20
        cap = archive.STRING_CAP
        # One JWT straddling the head cut, one straddling the tail cut.
        text = "x " * (cap // 4 - 20) + jwt + " " + "y " * (cap * 2) + jwt + " " + "z " * (cap // 8 - 40)
        self.f.item("i1", "thread:tl", 1, {"output": text}, "command_execution")
        self.f.freeze()
        out = self.conversation()[0]["payload"]["output"]
        for piece in ("a" * 12, "b" * 12, "c" * 12):
            self.assertNotIn(piece, out)

    def test_files_are_private_to_the_user(self):
        self.f.item("i1", "thread:tl", 1, {"text": "x"})
        self.f.freeze()
        for d in ("root", "root/artifacts", "root/artifacts/conversations"):
            self.assertEqual((self.f.runs_root / d).stat().st_mode & 0o777, 0o700, d)
        art = self.f.runs_root / "root/artifacts"
        self.assertEqual((art / "metrics.json").stat().st_mode & 0o777, 0o600)
        rel = self.f.doc()["steps"][0]["conversation"]
        self.assertEqual((art / rel).stat().st_mode & 0o777, 0o600)
        self.assertEqual([p.name for p in art.rglob(".*.tmp")], [])


if __name__ == "__main__":
    unittest.main()
