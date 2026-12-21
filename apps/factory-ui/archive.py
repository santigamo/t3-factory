#!/usr/bin/env python3
"""Freeze what T3 Code will not keep, next to each run's artifacts.

T3 compacts its event log about a day after the fact (the per-call detail behind context usage and
decode speed goes with it), and a deleted thread takes its conversation along. For a run under
~/.t3/factory-runs/<rootRunId>/artifacts/ this writes:

- metrics.json: the per-turn metrics of every agent step of the run (all iterations) plus totals.
  Each freeze merges into the previous one: a value once captured is never replaced by a missing one.
- conversations/<thread>.jsonl: every turn item of each agent thread (messages, reasoning, tool calls
  and their output), secrets redacted and very long strings cut. Merged by item id, never shrunk.

Usage: python3 archive.py freeze <rootRunId>... | --all
Reads T3's SQLite read-only; never fails the factory (the caller treats it as best effort).
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402  (same folder; importing it starts nothing)

SCHEMA_VERSION = 1
STRING_CAP = 16 * 1024  # longer strings keep their head and tail
SAFE_ID = re.compile(r"^[A-Za-z0-9._-]{1,80}$")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def run_dir(root_run_id: str, runs_root: Path) -> Path:
    if not SAFE_ID.match(root_run_id or "") or ".." in root_run_id:
        raise ValueError(f"rootRunId inválido: {root_run_id!r}")
    base = runs_root.resolve()
    target = (base / root_run_id).resolve()
    if target.parent != base:
        raise ValueError(f"rootRunId inválido: {root_run_id!r}")
    return target


def private_dirs(path: Path, root: Path) -> None:
    """Create root, path and every missing folder between them as 0700 (mkdir's mode only applies to the leaf)."""
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    missing = []
    p = path
    while p != root and p != p.parent and not p.exists():
        missing.append(p)
        p = p.parent
    for d in reversed(missing):
        d.mkdir(mode=0o700, exist_ok=True)


def write_atomic(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


def cap_strings(val: Any, depth: int = 0) -> Any:
    if depth > 40:
        return val
    if isinstance(val, str):
        if len(val) <= STRING_CAP:
            return val
        head, tail = val[: STRING_CAP // 2], val[-STRING_CAP // 4 :]
        return f"{head}\n[… {len(val) - len(head) - len(tail)} caracteres recortados …]\n{tail}"
    if isinstance(val, list):
        return [cap_strings(v, depth + 1) for v in val]
    if isinstance(val, dict):
        return {k: cap_strings(v, depth + 1) for k, v in val.items()}
    return val


def thread_file_name(thread_id: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", thread_id)[-60:].strip("-.") or "thread"
    return f"{slug}-{hashlib.sha256(thread_id.encode()).hexdigest()[:10]}.jsonl"


def factory_run_rows(conn: sqlite3.Connection, root_run_id: str) -> list[sqlite3.Row]:
    """Every workflow run of this root: the factory run of each iteration and all their children."""
    return conn.execute(
        """
        WITH RECURSIVE tree(run_id) AS (
          SELECT run_id FROM workflow_runs
          WHERE run_id = ?
             OR (parent_run_id IS NULL AND json_valid(input_json) AND json_extract(input_json, '$.rootRunId') = ?)
          UNION
          SELECT w.run_id FROM workflow_runs w JOIN tree t ON w.parent_run_id = t.run_id
        )
        SELECT r.run_id, r.workflow, r.status, r.started_at, r.ended_at, r.parent_run_id
        FROM workflow_runs r JOIN tree USING (run_id)
        ORDER BY r.started_at ASC
        """,
        (root_run_id, root_run_id),
    ).fetchall()


# Counted from the turn's items: a later 0 means the items are gone, not that there were none.
ITEM_COUNTS = ("toolCalls", "toolMs", "errors")
# Token figures of a running turn are a live snapshot, not the turn's totals.
USAGE_FIELDS = ("inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens", "cacheHitRatio")


def merge_turn(prev: dict[str, Any] | None, cur: dict[str, Any]) -> dict[str, Any]:
    if not prev:
        return cur
    out = dict(prev)
    if prev.get("usageStatus") == "pending" and cur.get("usageStatus") != "pending":
        for k in USAGE_FIELDS:
            out[k] = None
    for k, v in cur.items():
        if k in ITEM_COUNTS and not v and prev.get(k):
            continue
        if v is not None or k not in out:
            out[k] = v
    return out


def turn_order(t: dict[str, Any]) -> tuple:
    o = t.get("ordinal")
    return (o is None, o if isinstance(o, int) else 0, t.get("startedAt") or "", t.get("providerTurnId") or "")


def merge_turns(prev_turns: list[dict[str, Any]], cur_turns: list[dict[str, Any]]) -> list[dict[str, Any]]:
    prev_by_id = {t.get("providerTurnId"): t for t in prev_turns if t.get("providerTurnId")}
    merged = [merge_turn(prev_by_id.get(t.get("providerTurnId")), t) for t in cur_turns]
    seen = {t.get("providerTurnId") for t in cur_turns}
    # A turn T3 no longer reports stays as it was captured, in its place (the step's context is its last turn's).
    merged += [t for t in prev_turns if t.get("providerTurnId") not in seen]
    return sorted(merged, key=turn_order)


def totals(steps: list[dict[str, Any]]) -> dict[str, Any]:
    turns = [t for s in steps for t in (s.get("metrics") or {}).get("turnsDetail", [])]
    with_usage = [t for t in turns if t.get("inputTokens") is not None]
    by_model: dict[str, dict[str, Any]] = {}
    token_keys = ("inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens")
    for t in turns:
        m = by_model.setdefault(t.get("model") or "?", {"turns": 0, "turnsWithUsage": 0, **{k: None for k in token_keys}})
        m["turns"] += 1
        if t.get("inputTokens") is None:
            continue  # no usage reported: never counted as 0
        m["turnsWithUsage"] += 1
        for k in token_keys:
            m[k] = (m[k] or 0) + (t.get(k) or 0)

    def total(key: str) -> int | None:
        return sum(t.get(key) or 0 for t in with_usage) if with_usage else None

    return {
        "agentSteps": len(steps),
        "turns": len(turns),
        "turnsWithUsage": len(with_usage),
        "usageStatus": server.step_usage_status(turns) if turns else "unavailable",
        "inputTokens": total("inputTokens"),
        "cachedInputTokens": total("cachedInputTokens"),
        "outputTokens": total("outputTokens"),
        "reasoningTokens": total("reasoningTokens"),
        "toolCalls": sum(t.get("toolCalls") or 0 for t in turns),
        "errors": sum(t.get("errors") or 0 for t in turns),
        "turnDurationMs": sum(t.get("durationMs") or 0 for t in turns),
        "byModel": by_model,
    }


def merge_runs(prev_runs: list[Any], rows: list[sqlite3.Row]) -> list[dict[str, Any]]:
    cur = [
        {"runId": r["run_id"], "workflow": r["workflow"], "status": r["status"], "startedAt": r["started_at"], "endedAt": r["ended_at"], "parentRunId": r["parent_run_id"]}
        for r in rows
    ]
    seen = {r["runId"] for r in cur}
    return cur + [r for r in prev_runs if isinstance(r, dict) and r.get("runId") not in seen]


def conversation_items(conn: sqlite3.Connection, thread_id: str) -> list[dict[str, Any]]:
    items = []
    for it in conn.execute(
        """
        SELECT turn_item_id, run_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ?
        ORDER BY ordinal ASC, turn_item_id ASC
        """,
        (thread_id,),
    ):
        payload = server.parse_json(it["payload_json"]) if isinstance(it["payload_json"], str) else None
        items.append(
            {
                "turnItemId": it["turn_item_id"],
                "runId": it["run_id"],
                "providerTurnId": it["provider_turn_id"],
                "parentItemId": it["parent_item_id"],
                "ordinal": it["ordinal"],
                "type": it["type"],
                "status": it["status"],
                "updatedAt": it["updated_at"],
                # Redact first: a cut could split a secret and leave part of it unmatched.
                "payload": cap_strings(server.redact_value(payload)),
            }
        )
    return items


def merge_conversation(path: Path, items: list[dict[str, Any]]) -> int:
    by_id: dict[str, dict[str, Any]] = {}
    if path.exists():
        for line in path.read_text("utf-8").splitlines():
            try:
                old = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(old, dict) and old.get("turnItemId"):
                by_id[old["turnItemId"]] = old
    for it in items:
        by_id[it["turnItemId"]] = it
    ordered = sorted(by_id.values(), key=lambda x: (x.get("ordinal") is None, x.get("ordinal") or 0, x.get("turnItemId") or ""))
    write_atomic(path, "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in ordered))
    return len(ordered)


def freeze_run(conn: sqlite3.Connection, root_run_id: str, runs_root: Path) -> dict[str, Any]:
    rdir = run_dir(root_run_id, runs_root)
    runs = factory_run_rows(conn, root_run_id)
    if not runs:
        return {"rootRunId": root_run_id, "skipped": "sin runs en T3"}
    private_dirs(rdir / "artifacts" / "conversations", runs_root.resolve())
    # One freeze of a run at a time: each one reads, merges and rewrites the files.
    with open(rdir / "artifacts" / ".freeze.lock", "a") as lock:
        os.chmod(lock.name, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            # Read again under the lock: a freeze that waited must not write an older picture.
            return _freeze_locked(conn, root_run_id, rdir / "artifacts", factory_run_rows(conn, root_run_id))
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def _freeze_locked(conn: sqlite3.Connection, root_run_id: str, art: Path, runs: list[sqlite3.Row]) -> dict[str, Any]:
    run_ids = [r["run_id"] for r in runs]
    workflow_by_run = {r["run_id"]: r["workflow"] for r in runs}
    ph = ",".join("?" for _ in run_ids)
    step_rows = conn.execute(
        f"""
        SELECT run_id, name, kind, status, attempts, detail, thread_id, turn_id, started_at, ended_at
        FROM workflow_steps WHERE run_id IN ({ph}) ORDER BY started_at ASC
        """,
        run_ids,
    ).fetchall()
    # strict: a failed read (busy database, changed schema) fails the freeze instead of freezing "no data".
    metrics = server.turn_metrics_for_steps(conn, step_rows, strict=True)

    metrics_path = art / "metrics.json"
    previous: dict[str, Any] = {}
    if metrics_path.exists():
        try:
            previous = json.loads(metrics_path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            previous = {}
    prev_steps = {(s.get("runId"), s.get("name")): s for s in previous.get("steps", []) if isinstance(s, dict)}

    steps: list[dict[str, Any]] = []
    threads: dict[str, str] = {}
    for r in step_rows:
        if not r["thread_id"]:
            continue
        key = (r["run_id"], r["name"])
        prev = prev_steps.pop(key, None)
        cur = metrics.get(key)
        prev_turns = ((prev or {}).get("metrics") or {}).get("turnsDetail", [])
        turns = merge_turns(prev_turns, (cur or {}).get("turnsDetail", []))
        conv = threads.setdefault(r["thread_id"], f"conversations/{thread_file_name(r['thread_id'])}")
        steps.append(
            {
                "runId": r["run_id"],
                "workflow": workflow_by_run.get(r["run_id"]),
                "name": r["name"],
                "kind": r["kind"],
                "status": r["status"],
                "attempts": r["attempts"],
                "startedAt": r["started_at"],
                "endedAt": r["ended_at"],
                "threadId": r["thread_id"],
                "conversation": conv,
                "metrics": server.step_metrics_from_turns(turns) if turns else None,
            }
        )
    # Steps T3 no longer lists stay as they were captured.
    steps += list(prev_steps.values())

    conversations = {}
    for thread_id, rel in threads.items():
        conversations[rel] = merge_conversation(art / rel, conversation_items(conn, thread_id))

    doc = {
        "schemaVersion": SCHEMA_VERSION,
        "rootRunId": root_run_id,
        "firstFrozenAt": previous.get("firstFrozenAt") or now_iso(),
        "frozenAt": now_iso(),
        "runs": merge_runs(previous.get("runs", []), runs),
        "totals": totals(steps),
        "steps": steps,
    }
    write_atomic(metrics_path, json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    t = doc["totals"]
    return {
        "rootRunId": root_run_id,
        "steps": len(steps),
        "turns": t["turns"],
        "turnsWithUsage": t["turnsWithUsage"],
        "conversations": len(conversations),
        "items": sum(conversations.values()),
    }


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[0] != "freeze":
        print("uso: archive.py freeze <rootRunId>... | --all", file=sys.stderr)
        return 2
    runs_root = server.FACTORY_RUNS_DIR
    ids = argv[1:]
    if ids == ["--all"]:
        ids = sorted(p.name for p in runs_root.iterdir() if p.is_dir()) if runs_root.exists() else []
    if not server.DB_PATH.exists():
        print(json.dumps({"error": f"No existe {server.DB_PATH}"}), file=sys.stderr)
        return 1
    failed = 0
    with server.connect_ro() as conn:
        for rid in ids:
            try:
                print(json.dumps(freeze_run(conn, rid, runs_root), ensure_ascii=False), flush=True)
            except (ValueError, OSError, sqlite3.Error) as exc:
                failed += 1
                print(json.dumps({"rootRunId": rid, "error": str(exc)}, ensure_ascii=False), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
