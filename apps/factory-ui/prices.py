"""Model prices from OpenRouter's public catalogue, for what a run would cost at API prices.

Kept in `<runs>/prices.json` with their history: when a price changes the new one starts that day, so older
runs keep theirs (the first one known stands for everything before it). Read once a day (every hour while it
fails), in the background: a page never waits for it, and without network the last prices stay. Nothing about the runs is sent.
`FACTORY_UI_PRICES=off` never asks.
"""

from __future__ import annotations

import fcntl
import json
import math
import os
import re
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

URL = "https://openrouter.ai/api/v1/models"
MAX_AGE = 24 * 3600
RETRY_AFTER = 3600
MAX_BYTES = 20 * 1024 * 1024
# OpenRouter's name -> ours, in USD per million tokens.
FIELDS = {
    "prompt": "fresh",
    "completion": "output",
    "input_cache_read": "read",
    "input_cache_write": "write",
    "input_cache_write_1h": "write1h",
}


def _numbers(pricing: dict[str, Any]) -> dict[str, float]:
    out = {}
    for theirs, ours in FIELDS.items():
        try:
            value = float(pricing[theirs])
        except (KeyError, TypeError, ValueError):
            continue
        if 0 <= value < 1:
            out[ours] = round(value * 1e6, 6)
    return out


def price_of(pricing: Any) -> dict[str, Any] | None:
    """One model's price, or None when it has none to use (free, negative or variable ones)."""
    if not isinstance(pricing, dict):
        return None
    price: dict[str, Any] = _numbers(pricing)
    if not price.get("fresh") or not price.get("output"):
        return None
    for extra in pricing.get("overrides") or []:
        if not isinstance(extra, dict):
            continue
        other = _numbers(extra)
        if not any(other.get(k, 0) > price.get(k, 0) for k in other):
            continue
        over = extra.get("min_prompt_tokens")
        if isinstance(over, int) and over > 0:
            # Long requests cost more: from how many tokens.
            price["longFrom"] = min(over, price.get("longFrom", over))
        else:
            # Dearer at some hours or days: what it says here is the least.
            price["varies"] = True
    return price


def parse_catalogue(data: Any) -> dict[str, dict[str, Any]]:
    """Slug without its vendor -> price. Variants (`:batch`, `:free`) and aliases (`~x-latest`) are left out."""
    out: dict[str, dict[str, Any]] = {}
    clash = set()
    for m in data.get("data") or [] if isinstance(data, dict) else []:
        mid = m.get("id") if isinstance(m, dict) else None
        if not isinstance(mid, str) or ":" in mid or mid.startswith("~"):
            continue
        name = mid.split("/")[-1].lower()
        price = price_of(m.get("pricing"))
        if price is None:
            continue
        if name in out and out[name] != price:
            clash.add(name)
        out[name] = price
    # Two vendors, one name, different prices: neither is sure.
    return {k: v for k, v in out.items() if k not in clash}


def merge_history(models: dict[str, Any], fresh: dict[str, dict[str, Any]], day: str) -> dict[str, Any]:
    """Adds what changed. A model that left the catalogue keeps its last price."""
    out = {k: list(v) for k, v in models.items()}
    for name, price in fresh.items():
        known = out.setdefault(name, [])
        if not known:
            known.append(price)
            continue
        last = {k: v for k, v in known[-1].items() if k != "from"}
        if last == price:
            continue
        # Twice in a day: the last one stands for it.
        if known[-1].get("from") == day:
            known.pop()
        known.append({**price, "from": day})
    return out


def clean_history(models: Any) -> dict[str, list[dict[str, Any]]]:
    """What is usable of a saved file: a damaged model is dropped, not the page or the rest."""
    out = {}
    number = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0
    for name, prices in models.items() if isinstance(models, dict) else []:
        good = [
            p
            for p in (prices if isinstance(prices, list) else [])
            if isinstance(p, dict) and p.get("fresh") and p.get("output") and all(number(p[k]) for k in FIELDS.values() if k in p)
            and ("from" not in p or re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(p["from"])))
        ]
        if good:
            out[name] = good
    return out


class Prices:
    def __init__(self, path: Path, fetch: Any = None, now: Any = time.time):
        self.path = path
        self.now = now
        self._fetch = fetch or self._download
        self._lock = threading.Lock()
        self._busy = False

    @staticmethod
    def _download() -> Any:
        req = urllib.request.Request(URL, headers={"Accept": "application/json", "User-Agent": "Mozilla/5.0 (compatible)"})
        with urllib.request.urlopen(req, timeout=20) as res:
            body = res.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            raise ValueError("catálogo demasiado grande")
        return json.loads(body)

    def saved(self) -> dict[str, Any]:
        try:
            data = json.loads(self.path.read_text("utf-8"))
        except (OSError, ValueError):
            data = None
        data = data if isinstance(data, dict) else {}
        return {"source": URL, "fetchedAt": data.get("fetchedAt"), "triedAt": data.get("triedAt"), "models": clean_history(data.get("models"))}

    def _since(self, when: Any) -> float:
        try:
            return self.now() - datetime.fromisoformat(str(when).replace("Z", "+00:00")).timestamp()
        except ValueError:
            return float("inf")

    def _due(self) -> bool:
        data = self.saved()
        return self._since(data["fetchedAt"]) >= MAX_AGE and self._since(data["triedAt"]) >= RETRY_AFTER

    def _stamp(self) -> str:
        return datetime.fromtimestamp(self.now(), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def _write(self, data: dict[str, Any]) -> bool:
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".prices-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            os.replace(tmp, self.path)
            return True
        except OSError as exc:
            Path(tmp).unlink(missing_ok=True)
            print(f"[factory-ui] precios de OpenRouter sin guardar: {exc}")
            return False

    def refresh(self) -> bool:
        """Reads the catalogue now. False: nothing usable came, and what was saved stays."""
        try:
            fresh = parse_catalogue(self._fetch())
        except Exception as exc:  # network, TLS, JSON: prices are an extra
            print(f"[factory-ui] precios de OpenRouter sin actualizar: {exc}")
            return False
        if not fresh:
            print("[factory-ui] precios de OpenRouter sin actualizar: catálogo vacío")
            return False
        at = self._stamp()
        return self._write({"source": URL, "fetchedAt": at, "triedAt": at, "models": merge_history(self.saved()["models"], fresh, at[:10])})

    def _refresh_alone(self) -> None:
        """One server at a time, and each try written down first: a restart does not ask again."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path.with_name(".prices.lock"), "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return
            # Another one may have just done it.
            if self._due() and self._write({**self.saved(), "triedAt": self._stamp()}):
                self.refresh()

    def refresh_if_old(self) -> threading.Thread | None:
        if os.environ.get("FACTORY_UI_PRICES", "").lower() == "off":
            return None
        with self._lock:
            if self._busy or not self._due():
                return None
            self._busy = True

        def work() -> None:
            try:
                self._refresh_alone()
            except OSError as exc:
                print(f"[factory-ui] precios de OpenRouter sin guardar: {exc}")
            finally:
                with self._lock:
                    self._busy = False

        t = threading.Thread(target=work, daemon=True)
        t.start()
        return t

    def get(self) -> dict[str, Any]:
        """What is known now; `pending` while the first prices are on their way."""
        thread = self.refresh_if_old()
        data = self.saved()
        return {**data, "pending": thread is not None or self._busy}
