"""Read-only SQLite connection helper and sidebar filter WHERE builder."""

from __future__ import annotations

from pathlib import Path
import sqlite3
import time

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
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30.0)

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

