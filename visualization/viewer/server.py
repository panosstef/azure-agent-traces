"""HTTP server handler for the trace viewer API and static web assets."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import sqlite3
import threading
import time
from urllib.parse import parse_qs, unquote, urlparse

from . import HTML_PATH as _HTML_PATH, STATIC_DIR as _STATIC_DIR
from .filters import _QUERY_SCHEMA, _SORT_COLS, _open_readonly_conn, build_filter_where
from .indexer import enrich_session, load_raw_session
from .metrics import METRICS
from .shards import ShardManager, _empty_job_state

_STATIC_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
}

# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------

_MAX_POST_BYTES = 64 * 1024


def make_handler(db_path: Path, shard_manager: ShardManager | None = None):
    meta_lock = threading.Lock()
    meta_cache: dict | None = None
    meta_version = 0

    def invalidate_meta() -> None:
        nonlocal meta_cache, meta_version
        with meta_lock:
            meta_cache = None
            meta_version += 1

    if shard_manager is not None:
        shard_manager.on_index_updated = invalidate_meta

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
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _read_json_body(self) -> dict:
            raw_len = self.headers.get("Content-Length") or "0"
            try:
                length = int(raw_len)
            except ValueError:
                raise ValueError("Invalid Content-Length header.")
            if length < 0 or length > _MAX_POST_BYTES:
                raise ValueError("Request body too large.")
            if length == 0:
                return {}
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(body, dict):
                raise ValueError("JSON body must be an object.")
            return body

        def _conn(self, timeout_s: float | None = 15.0) -> sqlite3.Connection:
            return _open_readonly_conn(db_path, timeout_s=timeout_s)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            if shard_manager is None:
                self._send_json({"error": "Shard manager is not available."}, status=503)
                return

            if path not in ("/api/shards/download", "/api/shards/index", "/api/shards/cancel"):
                self._send_json({"error": "Not found"}, status=404)
                return

            try:
                body = self._read_json_body()
            except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                self._send_json({"error": f"Invalid JSON request: {exc}"}, status=400)
                return

            if path == "/api/shards/download":
                status, payload = shard_manager.start_download(
                    body.get("dates"),
                    overwrite=bool(body.get("overwrite", False)),
                )
                self._send_json(payload, status=status)
                return

            if path == "/api/shards/index":
                status, payload = shard_manager.start_index(dates=body.get("dates"))
                self._send_json(payload, status=status)
                return

            if path == "/api/shards/cancel":
                self._send_json(shard_manager.cancel())
                return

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
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    return
                return

            if path.startswith("/static/"):
                rel = unquote(path[len("/static/"):])
                static_root = _STATIC_DIR.resolve()
                target = (static_root / rel).resolve()
                if not target.is_relative_to(static_root) or not target.is_file():
                    self._send_json({"error": "Not found"}, status=404)
                    return
                ctype = _STATIC_TYPES.get(target.suffix.lower())
                if not ctype:
                    self._send_json({"error": "Not found"}, status=404)
                    return
                body = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    return
                return

            if path == "/api/shards/status":
                with meta_lock:
                    mv = meta_version
                job = shard_manager.get_job_snapshot() if shard_manager is not None else _empty_job_state()
                self._send_json({"job": job, "meta_version": mv})
                return

            if path == "/api/shards":
                if shard_manager is None:
                    self._send_json({"error": "Shard manager is not available."}, status=503)
                    return
                refresh = (qs.get("refresh") or [""])[0] in ("1", "true")
                self._send_json(shard_manager.list_shards(refresh=refresh))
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

