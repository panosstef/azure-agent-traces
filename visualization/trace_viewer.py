#!/usr/bin/env python3
"""Local web viewer and on-demand metrics server for Azure agent traces.

Usage:
    python3 visualization/trace_viewer.py                       # index all shards (cached) & serve on :8765
    python3 visualization/trace_viewer.py --shards 0 1 2        # index only specific shards (fast start)
    python3 visualization/trace_viewer.py --port 8080           # custom port
    python3 visualization/trace_viewer.py --self-test           # run assert-based verification on shard-0000

Adding a new on-demand metric:
    Write a function ``fn(conn, where_sql, params, session=None)`` returning
    ``{"summary": [...], "chart": {...}, "table": {"columns": [...], "rows": [...]}}``
    and register it in ``METRICS`` below. It appears automatically in the web UI.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime, timezone
import errno
import glob
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import sqlite3
import sys
import threading
import time
from urllib.parse import parse_qs, urlparse

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parent
_HTML_PATH = _HERE / "trace_viewer.html"
_DEFAULT_DB = _HERE / ".trace_viewer.sqlite"
_DEFAULT_CACHE = os.environ.get(
    "TRACE_ANALYSIS_CACHE_DIR",
    str(_REPO_ROOT / "traces") if (_REPO_ROOT / "traces").is_dir() else str(_REPO_ROOT / "downloaded_data"),
)


def shard_paths(cache_dir: str = _DEFAULT_CACHE, dates: list[str] | None = None) -> list[str]:
    """Return sorted shard files under cache_dir/date=*."""
    paths = sorted(
        glob.glob(os.path.join(cache_dir, "date=*", "*.jsonl.gz"))
        + glob.glob(os.path.join(cache_dir, "date=*", "*.jsonl"))
    )
    if dates:
        wanted = set(dates)
        paths = [p for p in paths if os.path.basename(os.path.dirname(p))[len("date="):] in wanted]
    return paths

# Compaction detection thresholds (>=30% prompt drop from >=10K prompt tokens).
COMPACTION_MIN_PROMPT = 10_000
COMPACTION_MIN_DROP_PCT = 30.0
# Bump whenever indexed session timing/schema semantics change so stale DBs auto-rebuild.
_INDEX_VERSION = 3

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS shards (
    path TEXT PRIMARY KEY,
    mtime REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    shard_path TEXT NOT NULL,
    line_no INTEGER NOT NULL,
    byte_offset INTEGER NOT NULL,
    byte_len INTEGER NOT NULL,
    start_ms REAL NOT NULL,
    wall_ms REAL NOT NULL,
    turns INTEGER NOT NULL,
    llm_calls INTEGER NOT NULL,
    tool_batches INTEGER NOT NULL,
    tool_calls INTEGER NOT NULL,
    failed_llm INTEGER NOT NULL,
    failed_tools INTEGER NOT NULL,
    llm_sum_ms REAL NOT NULL,
    tool_sum_ms REAL NOT NULL,
    user_idle_ms REAL NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL,
    cache_pct REAL NOT NULL,
    max_prompt_tokens INTEGER NOT NULL,
    has_compaction INTEGER NOT NULL,
    models TEXT NOT NULL,
    tools TEXT NOT NULL,
    max_batch_size INTEGER NOT NULL,
    parallel_batches INTEGER NOT NULL,
    max_turn_llm INTEGER NOT NULL,
    max_turn_tools INTEGER NOT NULL,
    max_llm_ms REAL NOT NULL,
    max_tool_ms REAL NOT NULL,
    cancelled_llm INTEGER NOT NULL,
    distinct_models INTEGER NOT NULL,
    distinct_tools INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_tools (
    session_id TEXT NOT NULL,
    name TEXT NOT NULL,
    calls INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    dur_ms REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS session_models (
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    calls INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    dur_ms REAL NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date);
CREATE INDEX IF NOT EXISTS idx_sessions_wall ON sessions(wall_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_turns ON sessions(turns);
CREATE INDEX IF NOT EXISTS idx_session_tools_name ON session_tools(name, session_id);
CREATE INDEX IF NOT EXISTS idx_session_tools_sid ON session_tools(session_id);
CREATE INDEX IF NOT EXISTS idx_session_models_model ON session_models(model, session_id);
CREATE INDEX IF NOT EXISTS idx_session_models_sid ON session_models(session_id);
"""


def parse_ts_ms(ts: str | None) -> float | None:
    """Parse an ISO-8601 timestamp (including 9-digit fractional seconds) to epoch ms."""
    if not ts:
        return None
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    # Python <3.11 or 9-digit nanoseconds: trim fractional seconds to 6 digits.
    dot = s.find(".")
    if dot != -1:
        end = dot + 1
        while end < len(s) and s[end].isdigit():
            end += 1
        frac = s[dot + 1 : end][:6].ljust(6, "0")
        s = s[: dot + 1] + frac + s[end:]
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def summarize_session(
    sess: dict, shard_path: str, line_no: int, byte_offset: int, byte_len: int
) -> tuple[tuple, list[tuple], list[tuple]]:
    """Extract compact index rows for one session dict."""
    sid = sess.get("session_id") or f"{os.path.basename(shard_path)}:{line_no}"
    date = sess.get("date") or ""
    turns = sess.get("turns") or []

    turn_spans: list[tuple[float, float]] = []
    llm_calls = tool_batches = tool_calls = failed_llm = failed_tools = 0
    max_batch_size = parallel_batches = max_turn_llm = max_turn_tools = cancelled_llm = 0
    llm_sum_ms = tool_sum_ms = max_llm_ms = max_tool_ms = 0.0
    prompt_tok = comp_tok = cached_tok = max_prompt = 0
    has_compaction = 0
    tool_agg: dict[str, list[float]] = {}
    model_agg: dict[str, list[float]] = {}
    prompt_seq: list[tuple[float, int]] = []

    for turn in turns:
        t_start = math.inf
        t_end = -math.inf
        t_llm = 0
        t_tools = 0

        for c in turn.get("llm_calls") or []:
            llm_calls += 1
            t_llm += 1
            dur = max(0.0, float(c.get("duration_ms") or 0.0))
            llm_sum_ms += dur
            if dur > max_llm_ms:
                max_llm_ms = dur
            # Telemetry timestamps are logged on completion (end time), so start = ts - dur.
            ts_ms = parse_ts_ms(c.get("timestamp"))
            if ts_ms is not None:
                ev_start = ts_ms - dur
                if ev_start < t_start:
                    t_start = ev_start
                if ts_ms > t_end:
                    t_end = ts_ms
            res = c.get("result") or "Success"
            is_fail = 1 if res != "Success" else 0
            failed_llm += is_fail
            if res == "UserCancel":
                cancelled_llm += 1

            tok = c.get("tokens") or {}
            p = int(tok.get("prompt") or 0)
            cm = int(tok.get("completion") or 0)
            ca = int(tok.get("cached") or 0)
            prompt_tok += p
            comp_tok += cm
            cached_tok += ca
            if p > max_prompt:
                max_prompt = p
            if p > 0 and ts_ms is not None:
                prompt_seq.append((ts_ms - dur, p))

            mdl = c.get("model") or "unknown"
            m = model_agg.get(mdl)
            if m is None:
                model_agg[mdl] = [1, is_fail, dur, p, cm, ca]
            else:
                m[0] += 1
                m[1] += is_fail
                m[2] += dur
                m[3] += p
                m[4] += cm
                m[5] += ca

        for b in turn.get("tool_batches") or []:
            fcs = b.get("function_calls") or []
            if not fcs:
                continue
            tool_batches += 1
            bsize = len(fcs)
            if bsize > max_batch_size:
                max_batch_size = bsize
            if bsize >= 2:
                parallel_batches += 1
            bdur = max(0.0, float(b.get("duration_ms") or 0.0))
            tool_sum_ms += bdur
            ts_ms = parse_ts_ms(b.get("timestamp"))
            if ts_ms is not None:
                ev_start = ts_ms - bdur
                if ev_start < t_start:
                    t_start = ev_start
                if ts_ms > t_end:
                    t_end = ts_ms
            for fc in fcs:
                tool_calls += 1
                t_tools += 1
                is_fail = 1 if fc.get("status") == 2 else 0
                failed_tools += is_fail
                fdur = max(0.0, float(fc.get("duration_ms") or 0.0))
                if fdur > max_tool_ms:
                    max_tool_ms = fdur
                tname = fc.get("name") or "unknown"
                ta = tool_agg.get(tname)
                if ta is None:
                    tool_agg[tname] = [1, is_fail, fdur]
                else:
                    ta[0] += 1
                    ta[1] += is_fail
                    ta[2] += fdur

        if t_llm > max_turn_llm:
            max_turn_llm = t_llm
        if t_tools > max_turn_tools:
            max_turn_tools = t_tools
        if t_start < math.inf and t_end > -math.inf:
            turn_spans.append((t_start, t_end))

    # Detect context compaction (>=30% prompt token drop after reaching >=10K tokens).
    if len(prompt_seq) >= 2:
        prompt_seq.sort(key=lambda x: x[0])
        prev_p = prompt_seq[0][1]
        for _, cur_p in prompt_seq[1:]:
            if prev_p >= COMPACTION_MIN_PROMPT and cur_p < prev_p:
                if (prev_p - cur_p) * 100.0 / prev_p >= COMPACTION_MIN_DROP_PCT:
                    has_compaction = 1
                    break
            prev_p = cur_p

    if turn_spans:
        turn_spans.sort(key=lambda x: x[0])
        start_ms = turn_spans[0][0]
        end_ms = max(e for _, e in turn_spans)
        wall_ms = max(0.0, end_ms - start_ms)
        user_idle_ms = 0.0
        prev_end = turn_spans[0][1]
        for s_ms, e_ms in turn_spans[1:]:
            if s_ms > prev_end:
                user_idle_ms += s_ms - prev_end
            if e_ms > prev_end:
                prev_end = e_ms
    else:
        start_ms = wall_ms = user_idle_ms = 0.0

    cache_pct = round(cached_tok * 100.0 / prompt_tok, 2) if prompt_tok > 0 else 0.0
    models_str = ",".join(sorted(model_agg))
    tools_str = ",".join(sorted(tool_agg))

    sess_row = (
        sid, date, shard_path, line_no, byte_offset, byte_len,
        start_ms, wall_ms, len(turns), llm_calls, tool_batches, tool_calls,
        failed_llm, failed_tools, llm_sum_ms, tool_sum_ms, user_idle_ms,
        prompt_tok, comp_tok, cached_tok, cache_pct, max_prompt,
        has_compaction, models_str, tools_str,
        max_batch_size, parallel_batches, max_turn_llm, max_turn_tools,
        max_llm_ms, max_tool_ms, cancelled_llm, len(model_agg), len(tool_agg),
    )
    tool_rows = [(sid, name, int(v[0]), int(v[1]), v[2]) for name, v in tool_agg.items()]
    model_rows = [
        (sid, mdl, int(v[0]), int(v[1]), v[2], int(v[3]), int(v[4]), int(v[5]))
        for mdl, v in model_agg.items()
    ]
    return sess_row, tool_rows, model_rows


def _index_one_shard(shard_path: str) -> tuple[str, float, list[tuple], list[tuple], list[tuple]]:
    mtime = os.path.getmtime(shard_path)
    is_gz = shard_path.endswith(".gz")
    sess_rows, tool_rows, model_rows = [], [], []
    if is_gz:
        with gzip.open(shard_path, "rb") as fh:
            for line_no, raw in enumerate(fh):
                if not raw.strip():
                    continue
                s, tr, mr = summarize_session(json.loads(raw), shard_path, line_no, -1, len(raw))
                sess_rows.append(s)
                tool_rows.extend(tr)
                model_rows.extend(mr)
    else:
        with open(shard_path, "rb") as fh:
            line_no = 0
            while True:
                offset = fh.tell()
                raw = fh.readline()
                if not raw:
                    break
                if raw.strip():
                    s, tr, mr = summarize_session(json.loads(raw), shard_path, line_no, offset, len(raw))
                    sess_rows.append(s)
                    tool_rows.extend(tr)
                    model_rows.extend(mr)
                line_no += 1
    return shard_path, mtime, sess_rows, tool_rows, model_rows


def _filter_shards(paths: list[str], shards: list[str] | None) -> list[str]:
    if not shards:
        return paths
    wanted = set()
    for s in shards:
        wanted.add(f"shard-{int(s):04d}" if s.isdigit() else s.removesuffix(".gz").removesuffix(".jsonl"))
    return [
        p for p in paths
        if os.path.basename(p).removesuffix(".gz").removesuffix(".jsonl") in wanted
    ]


def ensure_index(
    db_path: Path,
    cache_dir: str,
    dates: list[str] | None = None,
    shards: list[str] | None = None,
    reindex: bool = False,
    workers: int | None = None,
) -> None:
    if reindex and db_path.exists():
        db_path.unlink()

    paths = _filter_shards(shard_paths(cache_dir, dates), shards)
    if not paths:
        raise FileNotFoundError(f"No matching shards found under {cache_dir}")

    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    ver = conn.execute("PRAGMA user_version").fetchone()[0]
    if ver != _INDEX_VERSION:
        conn.executescript(
            "DROP TABLE IF EXISTS shards; DROP TABLE IF EXISTS sessions;"
            "DROP TABLE IF EXISTS session_tools; DROP TABLE IF EXISTS session_models;"
        )
        conn.execute(f"PRAGMA user_version = {_INDEX_VERSION}")
    conn.executescript(_SCHEMA_SQL)

    indexed = dict(conn.execute("SELECT path, mtime FROM shards").fetchall())
    todo = [p for p in paths if indexed.get(p) != os.path.getmtime(p)]
    if not todo:
        total = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
        print(f"Index ready ({total:,} sessions in {db_path.name}).", flush=True)
        conn.close()
        return

    t0 = time.perf_counter()
    max_workers = min(workers or (os.cpu_count() or 4), len(todo))
    print(f"Indexing {len(todo)} shard(s) into {db_path.name} (workers={max_workers})...", flush=True)

    # shortcut: single worker in-process when indexing 1 shard to avoid fork overhead, upgrade if shard size grows.
    if max_workers == 1:
        results = (_index_one_shard(p) for p in todo)
        _write_index_results(conn, results, len(todo), t0)
    else:
        with ProcessPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_index_one_shard, p) for p in todo]
            _write_index_results(conn, (f.result() for f in as_completed(futs)), len(todo), t0)

    total = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    print(f"Indexed {total:,} total sessions in {time.perf_counter() - t0:.1f}s.", flush=True)
    conn.close()


def _write_index_results(conn: sqlite3.Connection, results, total_shards: int, t0: float) -> None:
    for i, (shard_path, mtime, sess_rows, tool_rows, model_rows) in enumerate(results, 1):
        with conn:
            old_sids = [r[0] for r in conn.execute("SELECT session_id FROM sessions WHERE shard_path=?", (shard_path,))]
            if old_sids:
                conn.executemany("DELETE FROM session_tools WHERE session_id=?", [(s,) for s in old_sids])
                conn.executemany("DELETE FROM session_models WHERE session_id=?", [(s,) for s in old_sids])
                conn.execute("DELETE FROM sessions WHERE shard_path=?", (shard_path,))
            conn.executemany(
                "INSERT OR REPLACE INTO sessions VALUES (" + ",".join("?" * 34) + ")",
                sess_rows,
            )
            conn.executemany("INSERT INTO session_tools VALUES (?,?,?,?,?)", tool_rows)
            conn.executemany("INSERT INTO session_models VALUES (?,?,?,?,?,?,?,?)", model_rows)
            conn.execute("INSERT OR REPLACE INTO shards VALUES (?,?)", (shard_path, mtime))
        if i % 10 == 0 or i == total_shards:
            print(f"  [{i}/{total_shards}] {time.perf_counter() - t0:.1f}s", flush=True)


def load_raw_session(conn: sqlite3.Connection, session_id: str) -> dict | None:
    row = conn.execute(
        "SELECT shard_path, line_no, byte_offset, byte_len FROM sessions WHERE session_id=?",
        (session_id,),
    ).fetchone()
    if not row:
        return None
    shard_path, line_no, byte_offset, byte_len = row
    if byte_offset >= 0 and not shard_path.endswith(".gz"):
        with open(shard_path, "rb") as fh:
            fh.seek(byte_offset)
            raw = fh.read(byte_len)
        return json.loads(raw)
    open_fn = gzip.open if shard_path.endswith(".gz") else open
    with open_fn(shard_path, "rb") as fh:
        for idx, raw in enumerate(fh):
            if idx == line_no:
                return json.loads(raw)
    return None


def enrich_session(sess: dict) -> dict:
    """Attach parsed epoch-ms timestamps, turn spans, and user-idle gaps for the timeline."""
    turns_out = []
    min_ms = math.inf
    max_ms = -math.inf

    for t_idx, turn in enumerate(sess.get("turns") or []):
        t_start = math.inf
        t_end = -math.inf
        llm_out = []
        batches_out = []
        user_msg_tokens = None

        for c_idx, c in enumerate(turn.get("llm_calls") or []):
            # Telemetry timestamps are completion (emit) times, so start = ts - duration_ms.
            ts_ms = parse_ts_ms(c.get("timestamp"))
            dur = max(0.0, float(c.get("duration_ms") or 0.0))
            end_ms = ts_ms
            start_ms = ts_ms - dur if ts_ms is not None else None
            if start_ms is not None and end_ms is not None:
                t_start = min(t_start, start_ms)
                t_end = max(t_end, end_ms)

            # Aggregate message_metadata by segment type (keeps payload small & clear).
            seg_totals: dict[str, int] = {}
            seg_counts: dict[str, int] = {}
            for seg in c.get("message_metadata") or []:
                st = seg.get("type") or "Other"
                seg_totals[st] = seg_totals.get(st, 0) + int(seg.get("token_len") or 0)
                seg_counts[st] = seg_counts.get(st, 0) + 1
            if c.get("initiator_type") == "user" and user_msg_tokens is None:
                user_msg_tokens = seg_totals.get("UserMessage")

            llm_out.append({
                "idx": c_idx,
                "message_id": c.get("message_id"),
                "timestamp": c.get("timestamp"),
                "start_ms": start_ms,
                "end_ms": end_ms,
                "duration_ms": dur,
                "initiator_type": c.get("initiator_type") or "agent",
                "model": c.get("model") or "unknown",
                "result": c.get("result") or "Success",
                "status_code": c.get("status_code") or "",
                "tokens": c.get("tokens") or {},
                "segment_tokens": seg_totals,
                "segment_counts": seg_counts,
            })

        for b_idx, b in enumerate(turn.get("tool_batches") or []):
            fcs = b.get("function_calls") or []
            if not fcs:
                continue
            ts_ms = parse_ts_ms(b.get("timestamp"))
            dur = max(0.0, float(b.get("duration_ms") or 0.0))
            end_ms = ts_ms
            start_ms = ts_ms - dur if ts_ms is not None else None
            if start_ms is not None and end_ms is not None:
                t_start = min(t_start, start_ms)
                t_end = max(t_end, end_ms)
            batches_out.append({
                "idx": b_idx,
                "request_id": b.get("request_id"),
                "timestamp": b.get("timestamp"),
                "start_ms": start_ms,
                "end_ms": end_ms,
                "duration_ms": dur,
                "auto_continue": b.get("auto_continue"),
                "result": b.get("result") or "Success",
                "function_calls": [
                    {
                        "name": fc.get("name") or "unknown",
                        "status": fc.get("status"),
                        "duration_ms": float(fc.get("duration_ms") or 0.0),
                    }
                    for fc in fcs
                ],
            })

        if t_start < math.inf:
            min_ms = min(min_ms, t_start)
            max_ms = max(max_ms, t_end)
        turns_out.append({
            "turn_idx": t_idx,
            "turn_id": turn.get("turn_id"),
            "start_ms": None if t_start == math.inf else t_start,
            "end_ms": None if t_end == -math.inf else t_end,
            "user_msg_tokens": user_msg_tokens,
            "llm_calls": llm_out,
            "tool_batches": batches_out,
        })

    # Compute user-idle gaps between consecutive turns.
    user_gaps = []
    prev_end = None
    for t in turns_out:
        if prev_end is not None and t["start_ms"] is not None and t["start_ms"] > prev_end:
            user_gaps.append({
                "before_turn": t["turn_idx"],
                "start_ms": prev_end,
                "end_ms": t["start_ms"],
                "duration_ms": t["start_ms"] - prev_end,
            })
        if t["end_ms"] is not None:
            prev_end = max(prev_end, t["end_ms"]) if prev_end is not None else t["end_ms"]

    return {
        "session_id": sess.get("session_id"),
        "date": sess.get("date"),
        "start_ms": None if min_ms == math.inf else min_ms,
        "end_ms": None if max_ms == -math.inf else max_ms,
        "wall_ms": 0.0 if min_ms == math.inf else max(0.0, max_ms - min_ms),
        "turns": turns_out,
        "user_gaps": user_gaps,
    }


# ---------------------------------------------------------------------------
# Filter builder (shared by /api/sessions and /api/metrics)
# ---------------------------------------------------------------------------

_SORT_COLS = {
    "wall_ms": "s.wall_ms",
    "turns": "s.turns",
    "llm_calls": "s.llm_calls",
    "tool_calls": "s.tool_calls",
    "max_batch_size": "s.max_batch_size",
    "prompt_tokens": "s.prompt_tokens",
    "cache_pct": "s.cache_pct",
    "failed_tools": "(s.failed_tools + s.failed_llm)",
    "start_ms": "s.start_ms",
}

_ALLOWED_READ_TABLES = {"sessions", "session_tools", "session_models"}
_QUERY_SCHEMA = {
    "sessions": [
        "session_id", "date", "start_ms", "wall_ms", "turns", "llm_calls",
        "tool_batches", "tool_calls", "max_batch_size", "parallel_batches",
        "max_turn_llm", "max_turn_tools", "failed_llm", "failed_tools",
        "cancelled_llm", "llm_sum_ms", "tool_sum_ms", "user_idle_ms",
        "max_llm_ms", "max_tool_ms", "prompt_tokens", "completion_tokens",
        "cached_tokens", "cache_pct", "max_prompt_tokens", "has_compaction",
        "distinct_models", "distinct_tools", "models", "tools",
    ],
    "session_tools": ["session_id", "name", "calls", "failed", "dur_ms"],
    "session_models": [
        "session_id", "model", "calls", "failed", "dur_ms",
        "prompt_tokens", "completion_tokens", "cached_tokens",
    ],
}


def _open_readonly_conn(db_path: Path, timeout_s: float | None = 15.0) -> sqlite3.Connection:
    """Open a strictly read-only SQLite connection safe for user-supplied WHERE expressions."""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)

    def _authorizer(action, arg1, arg2, dbname, source):
        if action == sqlite3.SQLITE_SELECT or action == sqlite3.SQLITE_FUNCTION:
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_READ:
            return sqlite3.SQLITE_OK if arg1 in _ALLOWED_READ_TABLES else sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_DENY

    conn.set_authorizer(_authorizer)
    if timeout_s is not None:
        deadline = time.monotonic() + timeout_s
        conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 50_000)
    return conn


def build_filter_where(qs: dict[str, list[str]]) -> tuple[str, list]:
    clauses = ["1=1"]
    params: list = []

    def get(k: str) -> str:
        vals = qs.get(k)
        return vals[0].strip() if vals and vals[0] else ""

    if v := get("search"):
        clauses.append("s.session_id LIKE ?")
        params.append(f"%{v}%")
    if v := get("date"):
        clauses.append("s.date = ?")
        params.append(v)
    if v := get("model"):
        clauses.append("EXISTS (SELECT 1 FROM session_models sm WHERE sm.session_id = s.session_id AND sm.model = ?)")
        params.append(v)
    if v := get("tool"):
        clauses.append("EXISTS (SELECT 1 FROM session_tools st WHERE st.session_id = s.session_id AND st.name = ?)")
        params.append(v)

    num_filters = [
        ("min_turns", "s.turns >= ?", int),
        ("max_turns", "s.turns <= ?", int),
        ("min_llm", "s.llm_calls >= ?", int),
        ("max_llm", "s.llm_calls <= ?", int),
        ("min_tools", "s.tool_calls >= ?", int),
        ("max_tools", "s.tool_calls <= ?", int),
        ("min_wall_s", "s.wall_ms >= ?", lambda x: float(x) * 1000.0),
        ("max_wall_s", "s.wall_ms <= ?", lambda x: float(x) * 1000.0),
        ("max_cache", "s.cache_pct <= ?", float),
    ]
    for key, sql, cast in num_filters:
        if raw := get(key):
            try:
                params.append(cast(raw))
                clauses.append(sql)
            except ValueError:
                pass

    if get("has_errors") in ("1", "true"):
        clauses.append("(s.failed_llm > 0 OR s.failed_tools > 0)")
    if get("has_compaction") in ("1", "true"):
        clauses.append("s.has_compaction = 1")

    if raw_sql := get("sql"):
        if ";" in raw_sql:
            raise ValueError("Semicolons are not allowed in SQL WHERE expressions.")
        # Wrap in a subquery on `sessions s` so bare column names stay unambiguous in metric JOINs.
        clauses.append(f"s.session_id IN (SELECT s.session_id FROM sessions s WHERE ({raw_sql}))")

    return " AND ".join(clauses), params


# ---------------------------------------------------------------------------
# On-demand metrics registry (add your own metric functions here!)
# ---------------------------------------------------------------------------

def _pctile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * p / 100.0
    lo = int(math.floor(k))
    hi = min(len(sorted_vals) - 1, lo + 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def _fmt_dur(ms: float) -> str:
    if ms < 1000:
        return f"{ms:.0f} ms"
    if ms < 60_000:
        return f"{ms / 1000:.1f} s"
    return f"{ms / 60_000:.1f} min"


def metric_time_breakdown(conn: sqlite3.Connection, where: str, params: list, session=None) -> dict:
    rows = conn.execute(
        f"SELECT wall_ms, llm_sum_ms, tool_sum_ms, user_idle_ms FROM sessions s WHERE {where}",
        params,
    ).fetchall()
    n = len(rows)
    if not n:
        return {"summary": [{"label": "Matching sessions", "value": "0"}], "chart": None, "table": None}

    walls = sorted(r[0] for r in rows)
    tot_llm = sum(r[1] for r in rows)
    tot_tool = sum(r[2] for r in rows)
    tot_idle = sum(r[3] for r in rows)
    denom = tot_llm + tot_tool + tot_idle or 1.0

    buckets = [
        ("<10s", 0, 10_000), ("10-30s", 10_000, 30_000), ("30s-2m", 30_000, 120_000),
        ("2-5m", 120_000, 300_000), ("5-15m", 300_000, 900_000),
        ("15-60m", 900_000, 3_600_000), (">60m", 3_600_000, math.inf),
    ]
    counts = [sum(1 for w in walls if lo <= w < hi) for _, lo, hi in buckets]

    return {
        "summary": [
            {"label": "Sessions", "value": f"{n:,}"},
            {"label": "Median Wall Time", "value": _fmt_dur(_pctile(walls, 50))},
            {"label": "P95 Wall Time", "value": _fmt_dur(_pctile(walls, 95))},
            {"label": "LLM Share", "value": f"{tot_llm * 100 / denom:.1f}%"},
            {"label": "Tool Share", "value": f"{tot_tool * 100 / denom:.1f}%"},
            {"label": "User Idle Share", "value": f"{tot_idle * 100 / denom:.1f}%"},
        ],
        "chart": {
            "type": "bar",
            "title": "Session Wall-Clock Duration Distribution",
            "labels": [b[0] for b in buckets],
            "values": counts,
            "unit": "sessions",
        },
        "table": {
            "columns": ["Duration Bucket", "Sessions", "% of Filtered"],
            "rows": [[b[0], c, f"{c * 100 / n:.1f}%"] for b, c in zip(buckets, counts)],
        },
    }


def metric_tool_usage(conn: sqlite3.Connection, where: str, params: list, session=None) -> dict:
    from_sql = (
        "FROM session_tools st"
        if where == "1=1"
        else f"FROM session_tools st JOIN sessions s ON s.session_id = st.session_id WHERE {where}"
    )
    rows = conn.execute(
        f"""
        SELECT st.name, SUM(st.calls) AS calls, SUM(st.failed) AS failed,
               SUM(st.dur_ms) AS dur_ms, COUNT(*) AS sess_cnt
        {from_sql}
        GROUP BY +st.name
        ORDER BY calls DESC
        LIMIT 25
        """,
        params,
    ).fetchall()
    tot_calls = sum(r[1] for r in rows)
    tot_fail = sum(r[2] for r in rows)
    return {
        "summary": [
            {"label": "Top-25 Tool Calls", "value": f"{tot_calls:,}"},
            {"label": "Failed Calls", "value": f"{tot_fail:,}"},
            {"label": "Overall Fail Rate", "value": f"{(tot_fail * 100 / tot_calls) if tot_calls else 0:.2f}%"},
            {"label": "Distinct Tools Shown", "value": str(len(rows))},
        ],
        "chart": {
            "type": "bar",
            "title": "Top 15 Tools by Invocation Count",
            "labels": [r[0] for r in rows[:15]],
            "values": [r[1] for r in rows[:15]],
            "unit": "calls",
        },
        "table": {
            "columns": ["Tool", "Calls", "Sessions", "Failed", "Fail %", "Avg Duration (ms)"],
            "rows": [
                [r[0], r[1], r[4], r[2], f"{r[2] * 100 / r[1]:.1f}%" if r[1] else "0%", round(r[3] / r[1], 1) if r[1] else 0]
                for r in rows
            ],
        },
    }


def metric_model_comparison(conn: sqlite3.Connection, where: str, params: list, session=None) -> dict:
    from_sql = (
        "FROM session_models sm"
        if where == "1=1"
        else f"FROM session_models sm JOIN sessions s ON s.session_id = sm.session_id WHERE {where}"
    )
    rows = conn.execute(
        f"""
        SELECT sm.model, COUNT(*) AS sess_cnt,
               SUM(sm.calls) AS calls, SUM(sm.failed) AS failed,
               SUM(sm.dur_ms) AS dur_ms, SUM(sm.prompt_tokens) AS pt,
               SUM(sm.completion_tokens) AS ct, SUM(sm.cached_tokens) AS cat
        {from_sql}
        GROUP BY +sm.model
        ORDER BY calls DESC
        LIMIT 25
        """,
        params,
    ).fetchall()
    tot_calls = sum(r[2] for r in rows)
    return {
        "summary": [
            {"label": "Models Active", "value": str(len(rows))},
            {"label": "Total LLM Calls", "value": f"{tot_calls:,}"},
            {"label": "Top Model", "value": rows[0][0] if rows else "-"},
        ],
        "chart": {
            "type": "bar",
            "title": "Avg LLM Latency (ms) by Top 12 Models",
            "labels": [r[0] for r in rows[:12]],
            "values": [round(r[4] / r[2], 1) if r[2] else 0 for r in rows[:12]],
            "unit": "ms",
        },
        "table": {
            "columns": ["Model", "Sessions", "LLM Calls", "Fail %", "Avg Latency (ms)", "Avg Prompt Tok", "Cache %"],
            "rows": [
                [
                    r[0], r[1], r[2],
                    f"{r[3] * 100 / r[2]:.1f}%" if r[2] else "0%",
                    round(r[4] / r[2], 1) if r[2] else 0,
                    int(r[5] / r[2]) if r[2] else 0,
                    f"{r[7] * 100 / r[5]:.1f}%" if r[5] else "0%",
                ]
                for r in rows
            ],
        },
    }


def metric_cache_efficiency(conn: sqlite3.Connection, where: str, params: list, session=None) -> dict:
    rows = conn.execute(
        f"SELECT cache_pct, prompt_tokens, cached_tokens, has_compaction FROM sessions s WHERE {where} AND prompt_tokens > 0",
        params,
    ).fetchall()
    n = len(rows)
    if not n:
        return {"summary": [{"label": "Sessions w/ tokens", "value": "0"}], "chart": None, "table": None}

    tot_p = sum(r[1] for r in rows)
    tot_c = sum(r[2] for r in rows)
    comp_cnt = sum(r[3] for r in rows)
    bins = [(f"{i}-{i+10}%", i, i + 10.0001 if i == 90 else i + 10) for i in range(0, 100, 10)]
    counts = [sum(1 for r in rows if lo <= r[0] < hi) for _, lo, hi in bins]

    return {
        "summary": [
            {"label": "Sessions w/ Tokens", "value": f"{n:,}"},
            {"label": "Weighted Cache Hit", "value": f"{tot_c * 100 / tot_p:.1f}%" if tot_p else "0%"},
            {"label": "Total Prompt Tokens", "value": f"{tot_p / 1e6:.2f}M"},
            {"label": "Sessions w/ Compaction", "value": f"{comp_cnt:,} ({comp_cnt * 100 / n:.1f}%)"},
        ],
        "chart": {
            "type": "bar",
            "title": "Per-Session KV Cache Hit Rate Distribution",
            "labels": [b[0] for b in bins],
            "values": counts,
            "unit": "sessions",
        },
        "table": {
            "columns": ["Cache Hit Bucket", "Sessions", "% of Filtered"],
            "rows": [[b[0], c, f"{c * 100 / n:.1f}%"] for b, c in zip(bins, counts)],
        },
    }


def metric_agent_depth(conn: sqlite3.Connection, where: str, params: list, session=None) -> dict:
    rows = conn.execute(
        f"SELECT turns, llm_calls, tool_calls, failed_tools, failed_llm FROM sessions s WHERE {where}",
        params,
    ).fetchall()
    n = len(rows)
    if not n:
        return {"summary": [{"label": "Sessions", "value": "0"}], "chart": None, "table": None}

    buckets = [
        ("0 tools", 0, 0), ("1-3", 1, 3), ("4-10", 4, 10),
        ("11-25", 11, 25), ("26-60", 26, 60), ("61+", 61, 10**9),
    ]
    table_rows = []
    err_rates = []
    for label, lo, hi in buckets:
        sub = [r for r in rows if lo <= r[2] <= hi]
        cnt = len(sub)
        err_sess = sum(1 for r in sub if r[3] > 0 or r[4] > 0)
        rate = round(err_sess * 100 / cnt, 1) if cnt else 0.0
        err_rates.append(rate)
        avg_llm = round(sum(r[1] for r in sub) / cnt, 1) if cnt else 0.0
        avg_turns = round(sum(r[0] for r in sub) / cnt, 1) if cnt else 0.0
        table_rows.append([label, cnt, avg_turns, avg_llm, err_sess, f"{rate}%"])

    avg_turns_all = sum(r[0] for r in rows) / n
    avg_llm_per_turn = sum(r[1] for r in rows) / max(1, sum(r[0] for r in rows))
    return {
        "summary": [
            {"label": "Sessions", "value": f"{n:,}"},
            {"label": "Avg Turns / Session", "value": f"{avg_turns_all:.2f}"},
            {"label": "Avg LLM Calls / Turn", "value": f"{avg_llm_per_turn:.2f}"},
            {"label": "Sessions w/ Any Error", "value": f"{sum(1 for r in rows if r[3] or r[4]) * 100 / n:.1f}%"},
        ],
        "chart": {
            "type": "bar",
            "title": "% of Sessions With Errors by Tool-Call Depth",
            "labels": [b[0] for b in buckets],
            "values": err_rates,
            "unit": "%",
        },
        "table": {
            "columns": ["Tool Calls Bucket", "Sessions", "Avg Turns", "Avg LLM Calls", "Sessions w/ Error", "Error Rate"],
            "rows": table_rows,
        },
    }


def metric_session_deep(conn: sqlite3.Connection, where: str, params: list, session: dict | None = None) -> dict:
    if not session:
        return {"summary": [{"label": "Note", "value": "Select a conversation first"}], "chart": None, "table": None}

    turns = session["turns"]
    turn_rows = []
    chart_labels, chart_vals = [], []
    tool_totals: dict[str, list[float]] = defaultdict(lambda: [0, 0, 0.0])

    for t in turns:
        llm_ms = sum(c["duration_ms"] for c in t["llm_calls"])
        tool_ms = sum(b["duration_ms"] for b in t["tool_batches"])
        span_ms = (t["end_ms"] - t["start_ms"]) if (t["start_ms"] is not None and t["end_ms"] is not None) else 0.0
        pt = sum(int((c["tokens"] or {}).get("prompt") or 0) for c in t["llm_calls"])
        ca = sum(int((c["tokens"] or {}).get("cached") or 0) for c in t["llm_calls"])
        n_tools = sum(len(b["function_calls"]) for b in t["tool_batches"])
        for b in t["tool_batches"]:
            for fc in b["function_calls"]:
                entry = tool_totals[fc["name"]]
                entry[0] += 1
                entry[1] += 1 if fc["status"] == 2 else 0
                entry[2] += fc["duration_ms"]
        gap = next((g["duration_ms"] for g in session["user_gaps"] if g["before_turn"] == t["turn_idx"]), 0.0)
        turn_rows.append([
            f"Turn {t['turn_idx'] + 1}", _fmt_dur(gap) if gap else "-",
            _fmt_dur(span_ms), len(t["llm_calls"]), _fmt_dur(llm_ms),
            n_tools, _fmt_dur(tool_ms), f"{ca * 100 / pt:.1f}%" if pt else "-",
        ])
        chart_labels.append(f"T{t['turn_idx'] + 1}")
        chart_vals.append(round(span_ms / 1000.0, 2))

    top_tool = max(tool_totals.items(), key=lambda kv: kv[1][2])[0] if tool_totals else "-"
    return {
        "summary": [
            {"label": "Session", "value": (session["session_id"] or "")[:12]},
            {"label": "Wall Clock", "value": _fmt_dur(session["wall_ms"])},
            {"label": "Turns", "value": str(len(turns))},
            {"label": "User Idle Total", "value": _fmt_dur(sum(g["duration_ms"] for g in session["user_gaps"]))},
            {"label": "Slowest Tool (Total)", "value": top_tool},
        ],
        "chart": {
            "type": "bar",
            "title": "Active Turn Span (seconds) Across This Conversation",
            "labels": chart_labels,
            "values": chart_vals,
            "unit": "s",
        },
        "table": {
            "columns": ["Turn", "User Wait Before", "Active Span", "LLM Calls", "LLM Sum", "Tool Calls", "Tool Sum", "Cache %"],
            "rows": turn_rows,
        },
    }


METRICS = {
    "time_breakdown": {
        "title": "Time Breakdown (User vs LLM vs Tool)",
        "description": "Wall-clock duration distribution and share of time spent waiting on user, LLM, and tools.",
        "scope": "filter",
        "fn": metric_time_breakdown,
    },
    "tool_usage": {
        "title": "Tool Usage & Failure Rate",
        "description": "Top tools by call count, failure rate, and average execution latency.",
        "scope": "filter",
        "fn": metric_tool_usage,
    },
    "model_comparison": {
        "title": "Model Latency & Caching",
        "description": "Per-model call volume, failure rate, mean latency, prompt size, and KV cache hit rate.",
        "scope": "filter",
        "fn": metric_model_comparison,
    },
    "cache_efficiency": {
        "title": "KV Cache & Compaction",
        "description": "Distribution of prompt cache hit rate and frequency of context compaction events.",
        "scope": "filter",
        "fn": metric_cache_efficiency,
    },
    "agent_depth": {
        "title": "Loop Depth vs Errors",
        "description": "How session error rates scale with the number of tool calls in an agentic loop.",
        "scope": "filter",
        "fn": metric_agent_depth,
    },
    "session_deep": {
        "title": "Current Convo Per-Turn Breakdown",
        "description": "Detailed per-turn user wait, active span, LLM/tool time, and cache % for the selected trace.",
        "scope": "session",
        "fn": metric_session_deep,
    },
}


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------

def make_handler(db_path: Path):
    meta_lock = threading.Lock()
    meta_cache: dict | None = None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            # Keep terminal quiet unless there is an error status.
            if args and str(args[1]).startswith(("4", "5")):
                super().log_message(fmt, *args)

        def _send_json(self, obj, status: int = 200) -> None:
            data = json.dumps(obj).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _conn(self, timeout_s: float | None = 15.0) -> sqlite3.Connection:
            return _open_readonly_conn(db_path, timeout_s=timeout_s)

        def do_GET(self) -> None:
            nonlocal meta_cache
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)
            has_custom_sql = bool((qs.get("sql") or [""])[0].strip())
            query_timeout = 5.0 if has_custom_sql else 15.0

            if path in ("/", "/index.html"):
                body = _HTML_PATH.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/api/meta":
                if meta_cache is None:
                    with meta_lock:
                        if meta_cache is None:
                            try:
                                with self._conn(timeout_s=None) as conn:
                                    total = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
                                    dates = [r[0] for r in conn.execute("SELECT DISTINCT date FROM sessions ORDER BY date")]
                                    models = [r[0] for r in conn.execute(
                                        "SELECT model FROM session_models GROUP BY +model ORDER BY SUM(calls) DESC LIMIT 50"
                                    )]
                                    tools = [r[0] for r in conn.execute(
                                        "SELECT name FROM session_tools GROUP BY +name ORDER BY SUM(calls) DESC LIMIT 80"
                                    )]
                            except sqlite3.Error as exc:
                                self._send_json({"error": f"Database error: {exc}"}, status=500)
                                return
                            metrics_meta = [
                                {"id": k, "title": v["title"], "description": v["description"], "scope": v["scope"]}
                                for k, v in METRICS.items()
                            ]
                            meta_cache = {
                                "total_sessions": total, "dates": dates, "models": models,
                                "tools": tools, "metrics": metrics_meta, "query_schema": _QUERY_SCHEMA,
                            }
                self._send_json(meta_cache)
                return

            if path == "/api/sessions":
                try:
                    where, params = build_filter_where(qs)
                    sort_key = (qs.get("sort") or ["wall_ms"])[0]
                    sort_col = _SORT_COLS.get(sort_key, "s.wall_ms")
                    order = "ASC" if (qs.get("order") or ["desc"])[0].lower() == "asc" else "DESC"
                    limit = min(max(int((qs.get("limit") or ["50"])[0]), 1), 200)
                    offset = max(int((qs.get("offset") or ["0"])[0]), 0)

                    with self._conn(timeout_s=query_timeout) as conn:
                        total = conn.execute(f"SELECT COUNT(*) FROM sessions s WHERE {where}", params).fetchone()[0]
                        rows = conn.execute(
                            f"""
                            SELECT s.session_id, s.date, s.start_ms, s.wall_ms, s.turns,
                                   s.llm_calls, s.tool_calls, s.failed_llm, s.failed_tools,
                                   s.llm_sum_ms, s.tool_sum_ms, s.user_idle_ms,
                                   s.prompt_tokens, s.completion_tokens, s.cache_pct,
                                   s.has_compaction, s.models, s.max_batch_size
                            FROM sessions s
                            WHERE {where}
                            ORDER BY {sort_col} {order}
                            LIMIT ? OFFSET ?
                            """,
                            params + [limit, offset],
                        ).fetchall()
                except (sqlite3.Error, ValueError) as exc:
                    self._send_json({"error": f"SQL query error: {exc}"}, status=400)
                    return
                cols = [
                    "session_id", "date", "start_ms", "wall_ms", "turns",
                    "llm_calls", "tool_calls", "failed_llm", "failed_tools",
                    "llm_sum_ms", "tool_sum_ms", "user_idle_ms",
                    "prompt_tokens", "completion_tokens", "cache_pct",
                    "has_compaction", "models", "max_batch_size",
                ]
                self._send_json({
                    "total": total, "limit": limit, "offset": offset,
                    "sessions": [dict(zip(cols, r)) for r in rows],
                })
                return

            if path.startswith("/api/session/"):
                rest = path[len("/api/session/"):].strip("/")
                want_raw = rest.endswith("/raw")
                sid = rest[:-4] if want_raw else rest
                with self._conn() as conn:
                    raw = load_raw_session(conn, sid)
                if raw is None:
                    self._send_json({"error": "Session not found"}, status=404)
                    return
                self._send_json(raw if want_raw else enrich_session(raw))
                return

            if path.startswith("/api/metrics/"):
                mid = path[len("/api/metrics/"):].strip("/")
                spec = METRICS.get(mid)
                if not spec:
                    self._send_json({"error": f"Unknown metric: {mid}"}, status=404)
                    return
                try:
                    where, params = build_filter_where(qs)
                    with self._conn(timeout_s=query_timeout) as conn:
                        sess = None
                        sid_vals = qs.get("session_id")
                        if sid_vals and sid_vals[0]:
                            raw = load_raw_session(conn, sid_vals[0])
                            if raw:
                                sess = enrich_session(raw)
                        t0 = time.perf_counter()
                        res = spec["fn"](conn, where, params, session=sess)
                except (sqlite3.Error, ValueError) as exc:
                    self._send_json({"error": f"SQL query error: {exc}"}, status=400)
                    return
                res["id"] = mid
                res["title"] = spec["title"]
                res["description"] = spec["description"]
                res["elapsed_ms"] = round((time.perf_counter() - t0) * 1000, 1)
                self._send_json(res)
                return

            self._send_json({"error": "Not found"}, status=404)

    return Handler


def run_self_test(cache_dir: str) -> None:
    """Assert-based self-check against shard-0000 including live HTTP routes."""
    import tempfile
    import threading
    from urllib.request import urlopen

    with tempfile.TemporaryDirectory() as td:
        db = Path(td) / "test.sqlite"
        ensure_index(db, cache_dir, shards=["0"], workers=1)
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(db))
        port = server.server_address[1]
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        try:
            base = f"http://127.0.0.1:{port}"
            html = urlopen(f"{base}/").read().decode("utf-8")
            assert "<title>Azure Agent Trace Viewer</title>" in html

            meta = json.loads(urlopen(f"{base}/api/meta").read())
            assert meta["total_sessions"] > 0 and len(meta["metrics"]) == len(METRICS)

            listing = json.loads(urlopen(f"{base}/api/sessions?min_turns=2&min_tools=1&limit=5").read())
            assert listing["total"] > 0 and listing["sessions"]
            sid = listing["sessions"][0]["session_id"]

            detail = json.loads(urlopen(f"{base}/api/session/{sid}").read())
            assert detail["session_id"] == sid and detail["wall_ms"] >= 0 and len(detail["turns"]) >= 2
            for t in detail["turns"]:
                for ev in t["llm_calls"] + t["tool_batches"]:
                    if ev["end_ms"] is not None:
                        assert abs((ev["end_ms"] - ev["start_ms"]) - ev["duration_ms"]) < 1e-3

            raw = json.loads(urlopen(f"{base}/api/session/{sid}/raw").read())
            assert raw["session_id"] == sid and len(raw["turns"]) == len(detail["turns"])

            # Verify custom SQL WHERE query (including max_batch_size >= 2) and read-only safety.
            from urllib.error import HTTPError
            from urllib.parse import urlencode
            q_ok = urlencode({"sql": "max_batch_size >= 2 AND parallel_batches >= 1", "limit": 5})
            sql_res = json.loads(urlopen(f"{base}/api/sessions?{q_ok}").read())
            assert sql_res["total"] > 0 and all(s["max_batch_size"] >= 2 for s in sql_res["sessions"])
            for bad_sql in ("1=1; DROP TABLE sessions", "no_such_col > 1", "EXISTS (SELECT 1 FROM sqlite_master)"):
                try:
                    urlopen(f"{base}/api/sessions?{urlencode({'sql': bad_sql})}")
                    raise AssertionError(f"Expected 400 for {bad_sql}")
                except HTTPError as e:
                    assert e.code == 400, f"Expected 400, got {e.code}"

            for mid in METRICS:
                q_m = urlencode({"min_turns": 2, "sql": "max_batch_size >= 2", "session_id": sid})
                m = json.loads(urlopen(f"{base}/api/metrics/{mid}?{q_m}").read())
                assert "summary" in m and isinstance(m["summary"], list), f"Metric {mid} bad output"
        finally:
            server.shutdown()
            server.server_close()
    print(f"Self-test passed ({meta['total_sessions']} sessions indexed, HTTP + {len(METRICS)} metrics verified).")


def _use_color() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    if os.environ.get("FORCE_COLOR"):
        return True
    return hasattr(sys.stderr, "isatty") and sys.stderr.isatty()


def _print_error(headline: str, detail: str | None = None, hint: str | None = None, cmd: str | None = None) -> None:
    if _use_color():
        R, B_R, Y, C, RST = "\033[31m", "\033[1;31m", "\033[33m", "\033[36m", "\033[0m"
    else:
        R = B_R = Y = C = RST = ""
    lines = [f"{B_R}Error:{RST} {R}{headline}{RST}"]
    if detail:
        lines.append(f"{R}{detail}{RST}")
    if hint:
        lines.append(f"{Y}{hint}{RST}")
    if cmd:
        lines.append(f"  {cmd}{RST}")
    print("\n".join(lines), file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser(description="Web timeline viewer & metrics server for Azure agent traces.")
    parser.add_argument("--cache-dir", default=_DEFAULT_CACHE, help="Traces root directory")
    parser.add_argument("--db", type=Path, default=_DEFAULT_DB, help="SQLite index file path")
    parser.add_argument("--dates", nargs="*", help="Optional date filter(s) for indexing")
    parser.add_argument("--shards", nargs="*", help="Optional shard filter(s) for indexing, e.g. 0 1 2")
    parser.add_argument("--reindex", action="store_true", help="Rebuild the SQLite index from scratch")
    parser.add_argument("--workers", type=int, default=None, help="Parallel indexing workers")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument("--self-test", action="store_true", help="Run verification self-test and exit")
    args = parser.parse_args()

    if args.self_test:
        run_self_test(args.cache_dir)
        return

    try:
        server = ThreadingHTTPServer((args.host, args.port), make_handler(args.db))
    except OSError as exc:
        if exc.errno in (errno.EADDRINUSE, 10048):  # 10048 == WSAEADDRINUSE on Windows
            _print_error(
                f"Address {args.host}:{args.port} is already in use.",
                detail=f"Something else is already running on port {args.port} (maybe another instance of trace_viewer.py).",
                hint="Stop the other process or choose a different port, e.g.:",
                cmd=f"python3 visualization/trace_viewer.py --port {args.port + 1}",
            )
        else:
            _print_error(f"Could not bind to {args.host}:{args.port} ({exc.strerror or exc}).")
        raise SystemExit(1)

    try:
        ensure_index(args.db, args.cache_dir, dates=args.dates, shards=args.shards, reindex=args.reindex, workers=args.workers)
        print(f"Serving trace viewer at http://{args.host}:{args.port}  (Ctrl+C to stop)", flush=True)
        server.serve_forever()
    except FileNotFoundError as exc:
        _print_error(
            str(exc),
            hint="Download trace shards first or pass --cache-dir, e.g.:",
            cmd="python3 download_shards.py",
        )
        raise SystemExit(1)
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
