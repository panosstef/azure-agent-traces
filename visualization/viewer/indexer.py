"""SQLite shard indexer, raw session loader, and session enrichment."""

from __future__ import annotations

from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import datetime, timezone
import glob
import gzip
import json
import math
import multiprocessing
import os
from pathlib import Path
import sqlite3
import threading
import time

from . import DEFAULT_CACHE as _DEFAULT_CACHE
from .mock_session import MOCK_SESSION_ID, _MOCK_TUTORIAL_SESSION
import download_shards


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


def _prune_missing_shards(conn: sqlite3.Connection, *, allow_vacuum: bool = False) -> int:
    """Remove indexed shards (and their sessions/stats) whose files no longer exist on disk."""
    indexed_paths = [r[0] for r in conn.execute("SELECT path FROM shards").fetchall()]
    missing = [p for p in indexed_paths if not os.path.isfile(p)]
    if not missing:
        return 0
    if len(missing) == len(indexed_paths):
        if allow_vacuum:
            conn.executescript(
                "DROP TABLE IF EXISTS session_tools; DROP TABLE IF EXISTS session_models;"
                "DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS shards;"
            )
            conn.executescript(_SCHEMA_SQL)
            conn.execute("VACUUM")
        else:
            with conn:
                conn.execute("DELETE FROM session_tools")
                conn.execute("DELETE FROM session_models")
                conn.execute("DELETE FROM sessions")
                conn.execute("DELETE FROM shards")
    else:
        with conn:
            for shard_path in missing:
                old_sids = [
                    (r[0],)
                    for r in conn.execute("SELECT session_id FROM sessions WHERE shard_path=?", (shard_path,))
                ]
                if old_sids:
                    conn.executemany("DELETE FROM session_tools WHERE session_id=?", old_sids)
                    conn.executemany("DELETE FROM session_models WHERE session_id=?", old_sids)
                    conn.execute("DELETE FROM sessions WHERE shard_path=?", (shard_path,))
                conn.execute("DELETE FROM shards WHERE path=?", (shard_path,))
    return len(missing)


def ensure_index(
    db_path: Path,
    cache_dir: str,
    dates: list[str] | None = None,
    shards: list[str] | None = None,
    reindex: bool = False,
    workers: int | None = None,
    *,
    allow_empty: bool = True,
    on_progress=None,
    cancel_event: threading.Event | None = None,
    use_spawn: bool = False,
) -> None:
    if reindex and db_path.exists():
        db_path.unlink()

    paths = _filter_shards(shard_paths(cache_dir, dates), shards)

    conn = sqlite3.connect(db_path, timeout=30.0)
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

    pruned = _prune_missing_shards(conn, allow_vacuum=not use_spawn)
    if pruned:
        print(f"Pruned {pruned} deleted shard(s) from {db_path.name}.", flush=True)

    if not paths:
        total = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
        conn.close()
        if allow_empty:
            if total == 0:
                print(
                    f"No trace shards found under {cache_dir} yet (0 sessions indexed). "
                    "Open the Web UI to download shards.",
                    flush=True,
                )
            else:
                print(
                    f"No matching shards found under {cache_dir} ({total:,} other session(s) remain in {db_path.name}).",
                    flush=True,
                )
            return
        raise FileNotFoundError(f"No matching shards found under {cache_dir}")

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
    if on_progress is not None:
        on_progress(0, len(todo))

    # shortcut: single worker in-process when indexing 1 shard to avoid fork/spawn overhead, upgrade if shard size grows.
    if max_workers == 1:
        def _iter_single():
            for p in todo:
                if cancel_event is not None and cancel_event.is_set():
                    raise download_shards.DownloadCancelled("Indexing cancelled.")
                yield _index_one_shard(p)

        _write_index_results(conn, _iter_single(), len(todo), t0, on_progress=on_progress, cancel_event=cancel_event)
    else:
        pool_kwargs = {"max_workers": max_workers}
        if use_spawn:
            pool_kwargs["mp_context"] = multiprocessing.get_context("spawn")
        pool = ProcessPoolExecutor(**pool_kwargs)
        cancelled = False
        try:
            futs = [pool.submit(_index_one_shard, p) for p in todo]
            _write_index_results(
                conn,
                (f.result() for f in as_completed(futs)),
                len(todo),
                t0,
                on_progress=on_progress,
                cancel_event=cancel_event,
            )
        except download_shards.DownloadCancelled:
            cancelled = True
            pool.shutdown(wait=False, cancel_futures=True)
            raise
        finally:
            if not cancelled:
                pool.shutdown(wait=True)

    total = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    print(f"Indexed {total:,} total sessions in {time.perf_counter() - t0:.1f}s.", flush=True)
    conn.close()


def _write_index_results(
    conn: sqlite3.Connection,
    results,
    total_shards: int,
    t0: float,
    *,
    on_progress=None,
    cancel_event: threading.Event | None = None,
) -> None:
    for i, (shard_path, mtime, sess_rows, tool_rows, model_rows) in enumerate(results, 1):
        if cancel_event is not None and cancel_event.is_set():
            raise download_shards.DownloadCancelled("Indexing cancelled.")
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
        if on_progress is not None:
            on_progress(i, total_shards)
        if i % 10 == 0 or i == total_shards:
            print(f"  [{i}/{total_shards}] {time.perf_counter() - t0:.1f}s", flush=True)


def load_raw_session(conn: sqlite3.Connection, session_id: str) -> dict | None:
    if session_id == MOCK_SESSION_ID:
        return _MOCK_TUTORIAL_SESSION
    row = conn.execute(
        "SELECT shard_path, line_no, byte_offset, byte_len FROM sessions WHERE session_id=?",
        (session_id,),
    ).fetchone()
    if not row:
        return None
    shard_path, line_no, byte_offset, byte_len = row
    try:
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
    except (FileNotFoundError, OSError):
        return None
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

