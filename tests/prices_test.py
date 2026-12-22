"""The price reader: what it takes from OpenRouter's catalogue, and what it keeps."""
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "apps" / "factory-ui"))
from prices import Prices, merge_history, parse_catalogue, price_of  # noqa: E402

OPUS = {"prompt": "0.000004", "completion": "0.00002", "input_cache_read": "0.0000002", "input_cache_write": "0.000005", "input_cache_write_1h": "0.000008", "web_search": "0.01"}
PRICE = {"fresh": 4.0, "output": 20.0, "read": 0.2, "write": 5.0, "write1h": 8.0}


def cat(**models):
    return {"data": [{"id": k.replace("__", "/"), "pricing": v} for k, v in models.items()]}


class Reading(unittest.TestCase):
    def test_per_million_and_only_what_a_turn_uses(self):
        self.assertEqual(price_of(OPUS), PRICE)

    def test_nothing_to_use_is_no_price(self):
        for p in (None, {}, {"prompt": "0", "completion": "0"}, {"prompt": "-1", "completion": "-1"}, {"prompt": "x", "completion": "0.1"}, {"prompt": "0.000001"}):
            self.assertIsNone(price_of(p))

    def test_long_requests_and_dear_hours(self):
        dear = {k: str(float(v) * 2) for k, v in OPUS.items()}
        self.assertEqual(price_of({**OPUS, "overrides": [{"min_prompt_tokens": 272000, **dear}]})["longFrom"], 272000)
        self.assertTrue(price_of({**OPUS, "overrides": [{"utc_days": ["monday"], **dear}]})["varies"])
        # The same price, or a cheaper one, is not worth a "more or less".
        self.assertEqual(price_of({**OPUS, "overrides": [{"utc_days": ["sunday"], **OPUS}, "x"]}), PRICE)

    def test_variants_aliases_and_doubtful_names_are_left_out(self):
        data = {"data": [{"id": i, "pricing": p} for i, p in (
            ("a/opus-5.5", OPUS), ("a/opus-5.5:batch", {"prompt": "0.000001", "completion": "0.000001"}), ("~a/opus-latest", OPUS),
            ("a/twin", OPUS), ("b/twin", {"prompt": "0.000001", "completion": "0.000001"}), ("a/same", OPUS), ("b/same", OPUS))] + ["junk", {"id": 3}]}
        self.assertEqual(parse_catalogue(data), {"opus-5.5": PRICE, "same": PRICE})
        for junk in (None, [], {"data": None}):
            self.assertEqual(parse_catalogue(junk), {})


class History(unittest.TestCase):
    def test_a_change_starts_that_day_and_the_old_one_stays(self):
        one, two, three = {"fresh": 1}, {"fresh": 2}, {"fresh": 3}
        h = merge_history({}, {"m": one, "gone": one}, "2026-01-01")
        self.assertEqual(h, {"m": [one], "gone": [one]})
        self.assertEqual(merge_history(h, {"m": one}, "2026-01-02"), h)
        h2 = merge_history(h, {"m": two}, "2026-01-03")
        self.assertEqual(h2, {"m": [one, {**two, "from": "2026-01-03"}], "gone": [one]})
        self.assertEqual(h["m"], [one])
        self.assertEqual(merge_history(h2, {"m": two}, "2026-01-04"), h2)
        self.assertEqual(merge_history(h2, {"m": three}, "2026-01-03")["m"], [one, {**three, "from": "2026-01-03"}])


class Keeping(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "runs" / "prices.json"
        self.clock = 1_800_000_000.0
        self.calls = 0
        self.answer = cat(a__m=OPUS)

    def tearDown(self):
        os.environ.pop("FACTORY_UI_PRICES", None)
        self.dir.cleanup()

    def fetch(self):
        self.calls += 1
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    def prices(self):
        return Prices(self.path, fetch=self.fetch, now=lambda: self.clock)

    def ask(self, p):
        t = p.refresh_if_old()
        if t:
            t.join(5)
        return p.saved()

    def test_once_a_day(self):
        p = self.prices()
        self.assertEqual(self.ask(p)["models"], {"m": [PRICE]})
        self.clock += 23 * 3600
        self.ask(self.prices())
        self.assertEqual(self.calls, 1)
        self.clock += 2 * 3600
        self.ask(self.prices())
        self.assertEqual(self.calls, 2)

    def test_a_failure_keeps_what_there_was_and_waits_to_try_again(self):
        self.ask(self.prices())
        before = self.prices().saved()
        self.clock += 2 * 86400
        p = self.prices()
        for bad in (OSError("sin red"), {"data": []}):
            self.answer = bad
            self.ask(p)
            after = p.saved()
            self.assertEqual((after["models"], after["fetchedAt"]), (before["models"], before["fetchedAt"]))
            self.clock += 3600
        calls = self.calls
        self.clock -= 3600
        # Not even another server, or this one after a restart.
        self.ask(self.prices())
        self.assertEqual(self.calls, calls)

    def test_a_slow_answer_is_not_overtaken(self):
        go = threading.Event()
        p = Prices(self.path, fetch=lambda: (go.wait(5), self.fetch())[1], now=lambda: self.clock)
        first = p.refresh_if_old()
        for _ in range(200):
            if self.path.exists():
                break
            threading.Event().wait(0.01)
        self.clock += 2 * 3600
        self.assertIsNone(p.refresh_if_old())
        self.assertTrue(p.get()["pending"])
        # Another server finds it taken, and asks nobody.
        self.ask(self.prices())
        self.assertEqual(self.calls, 0)
        go.set()
        first.join(5)
        self.assertEqual((self.calls, p.saved()["models"]), (1, {"m": [PRICE]}))

    def test_a_damaged_model_is_dropped_and_the_rest_goes_on(self):
        self.path.parent.mkdir(parents=True)
        good = {"fresh": 2, "output": 4}
        self.path.write_text(json.dumps({"models": {"m": good, "ok": [good, {**good, "from": "2026-01-01"}], "n": [None, {"fresh": "2", "output": 4}, {**good, "from": 3}, {**good, "from": "zz"}, {**good, "read": float("inf")}], "e": []}}))
        self.assertEqual(self.prices().saved()["models"], {"ok": [good, {**good, "from": "2026-01-01"}]})
        self.assertEqual(self.ask(self.prices())["models"]["m"], [PRICE])
        for junk in ("[]", '{"models": []}', "null"):
            self.path.write_text(junk)
            self.assertEqual(self.prices().saved()["models"], {})

    def test_a_page_does_not_wait_and_two_do_not_ask_twice(self):
        go = threading.Event()
        p = Prices(self.path, fetch=lambda: (go.wait(5), self.fetch())[1], now=lambda: self.clock)
        first = p.get()
        self.assertEqual((first["models"], first["pending"]), ({}, True))
        self.assertTrue(p.get()["pending"])
        self.assertIsNone(p.refresh_if_old())
        go.set()
        for t in threading.enumerate():
            if t is not threading.current_thread() and t.daemon:
                t.join(5)
        self.assertEqual((self.calls, p.get()["pending"], list(p.get()["models"])), (1, False, ["m"]))

    def test_off_asks_nobody_and_a_broken_file_is_no_prices(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text("{broken")
        os.environ["FACTORY_UI_PRICES"] = "off"
        p = self.prices()
        self.assertEqual((p.get()["models"], p.get()["pending"], self.calls), ({}, False, 0))
        os.environ.pop("FACTORY_UI_PRICES")
        self.assertEqual(self.ask(p)["models"], {"m": [PRICE]})
        self.assertEqual([f.name for f in self.path.parent.iterdir() if f.name != ".prices.lock"], ["prices.json"])


if __name__ == "__main__":
    unittest.main()
