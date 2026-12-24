"""On-demand aggregate and per-session metrics over indexed traces.

Adding a new on-demand metric:
    Write a function ``fn(conn, where_sql, params, session=None)`` returning
    ``{"summary": [...], "chart": {...}, "table": {"columns": [...], "rows": [...]}}``
    and register it in ``METRICS`` below. It appears automatically in the web UI.
"""

from __future__ import annotations

from collections import defaultdict
import math
import sqlite3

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
            {"label": "Median wall time", "value": _fmt_dur(_pctile(walls, 50))},
            {"label": "P95 wall time", "value": _fmt_dur(_pctile(walls, 95))},
            {"label": "LLM share", "value": f"{tot_llm * 100 / denom:.1f}%"},
            {"label": "Tool share", "value": f"{tot_tool * 100 / denom:.1f}%"},
            {"label": "User idle share", "value": f"{tot_idle * 100 / denom:.1f}%"},
        ],
        "chart": {
            "type": "bar",
            "title": "Session wall-clock duration",
            "labels": [b[0] for b in buckets],
            "values": counts,
            "unit": "sessions",
        },
        "table": {
            "columns": ["Duration bucket", "Sessions", "% of filtered"],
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
            {"label": "Top-25 tool calls", "value": f"{tot_calls:,}"},
            {"label": "Failed calls", "value": f"{tot_fail:,}"},
            {"label": "Overall fail rate", "value": f"{(tot_fail * 100 / tot_calls) if tot_calls else 0:.2f}%"},
            {"label": "Distinct tools shown", "value": str(len(rows))},
        ],
        "chart": {
            "type": "bar",
            "title": "Top 15 tools by calls",
            "labels": [r[0] for r in rows[:15]],
            "values": [r[1] for r in rows[:15]],
            "unit": "calls",
        },
        "table": {
            "columns": ["Tool", "Calls", "Sessions", "Failed", "Fail %", "Avg duration (ms)"],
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
            {"label": "Active models", "value": str(len(rows))},
            {"label": "Total LLM calls", "value": f"{tot_calls:,}"},
            {"label": "Top model", "value": rows[0][0] if rows else "-"},
        ],
        "chart": {
            "type": "bar",
            "title": "Average LLM latency by model",
            "labels": [r[0] for r in rows[:12]],
            "values": [round(r[4] / r[2], 1) if r[2] else 0 for r in rows[:12]],
            "unit": "ms",
        },
        "table": {
            "columns": ["Model", "Sessions", "LLM calls", "Fail %", "Avg latency (ms)", "Avg prompt tokens", "Cache %"],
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
        return {"summary": [{"label": "Sessions with tokens", "value": "0"}], "chart": None, "table": None}

    tot_p = sum(r[1] for r in rows)
    tot_c = sum(r[2] for r in rows)
    comp_cnt = sum(r[3] for r in rows)
    bins = [(f"{i}-{i+10}%", i, i + 10.0001 if i == 90 else i + 10) for i in range(0, 100, 10)]
    counts = [sum(1 for r in rows if lo <= r[0] < hi) for _, lo, hi in bins]

    return {
        "summary": [
            {"label": "Sessions with tokens", "value": f"{n:,}"},
            {"label": "Weighted cache hit", "value": f"{tot_c * 100 / tot_p:.1f}%" if tot_p else "0%"},
            {"label": "Total prompt tokens", "value": f"{tot_p / 1e6:.2f}M"},
            {"label": "Sessions with compaction", "value": f"{comp_cnt:,} ({comp_cnt * 100 / n:.1f}%)"},
        ],
        "chart": {
            "type": "bar",
            "title": "KV cache hit rate",
            "labels": [b[0] for b in bins],
            "values": counts,
            "unit": "sessions",
        },
        "table": {
            "columns": ["Cache hit bucket", "Sessions", "% of filtered"],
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
            {"label": "Avg turns / session", "value": f"{avg_turns_all:.2f}"},
            {"label": "Avg LLM calls / turn", "value": f"{avg_llm_per_turn:.2f}"},
            {"label": "Sessions with errors", "value": f"{sum(1 for r in rows if r[3] or r[4]) * 100 / n:.1f}%"},
        ],
        "chart": {
            "type": "bar",
            "title": "Sessions with errors",
            "labels": [b[0] for b in buckets],
            "values": err_rates,
            "unit": "%",
        },
        "table": {
            "columns": ["Tool calls bucket", "Sessions", "Avg turns", "Avg LLM calls", "Sessions with errors", "Error rate"],
            "rows": table_rows,
        },
    }


def metric_session_deep(conn: sqlite3.Connection, where: str, params: list, session: dict | None = None) -> dict:
    if not session:
        return {"summary": [{"label": "Note", "value": "Select a session first"}], "chart": None, "table": None}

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
            {"label": "Wall clock", "value": _fmt_dur(session["wall_ms"])},
            {"label": "Turns", "value": str(len(turns))},
            {"label": "User idle total", "value": _fmt_dur(sum(g["duration_ms"] for g in session["user_gaps"]))},
            {"label": "Slowest tool", "value": top_tool},
        ],
        "chart": {
            "type": "bar",
            "title": "Active turn span",
            "labels": chart_labels,
            "values": chart_vals,
            "unit": "s",
        },
        "table": {
            "columns": ["Turn", "User wait before", "Active span", "LLM calls", "LLM sum", "Tool calls", "Tool sum", "Cache %"],
            "rows": turn_rows,
        },
    }


METRICS = {
    "time_breakdown": {
        "title": "Time breakdown",
        "description": "Wall-clock duration distribution and share of time spent waiting on user, LLM, and tools.",
        "scope": "filter",
        "fn": metric_time_breakdown,
    },
    "tool_usage": {
        "title": "Tool usage & failures",
        "description": "Top tools by call count, failure rate, and average execution latency.",
        "scope": "filter",
        "fn": metric_tool_usage,
    },
    "model_comparison": {
        "title": "Model latency & caching",
        "description": "Per-model call volume, failure rate, mean latency, prompt size, and KV cache hit rate.",
        "scope": "filter",
        "fn": metric_model_comparison,
    },
    "cache_efficiency": {
        "title": "KV cache & compaction",
        "description": "Distribution of prompt cache hit rate and frequency of context compaction events.",
        "scope": "filter",
        "fn": metric_cache_efficiency,
    },
    "agent_depth": {
        "title": "Error rate by tool depth",
        "description": "How session error rates scale with the number of tool calls in an agentic loop.",
        "scope": "filter",
        "fn": metric_agent_depth,
    },
    "session_deep": {
        "title": "Per-turn breakdown",
        "description": "Per-turn user wait, active span, LLM/tool time, and cache % for the selected session.",
        "scope": "session",
        "fn": metric_session_deep,
    },
}

