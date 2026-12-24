"""Assert-based end-to-end self-test for indexing, HTTP routes, and shard downloads."""

from __future__ import annotations

import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import time

from .indexer import ensure_index, shard_paths, summarize_session
from .metrics import METRICS
from .mock_session import MOCK_SESSION_ID, _MOCK_TUTORIAL_SESSION
from .server import make_handler
from .shards import ShardManager

def run_self_test(cache_dir: str) -> None:
    """Assert-based self-check against shard-0000 including live HTTP routes."""
    import tempfile
    import threading
    from urllib.request import urlopen

    with tempfile.TemporaryDirectory() as td:
        effective_cache_dir = cache_dir
        if not shard_paths(cache_dir):
            fallback_cache = Path(td) / "fallback_traces"
            fallback_date_dir = fallback_cache / "date=2026-06-01"
            fallback_date_dir.mkdir(parents=True)
            sample_sess = dict(_MOCK_TUTORIAL_SESSION)
            sample_sess["session_id"] = "selftest-session-1"
            with gzip.open(fallback_date_dir / "shard-0000.jsonl.gz", "wt", encoding="utf-8") as fh:
                fh.write(json.dumps(sample_sess) + "\n")
            effective_cache_dir = str(fallback_cache)
        db = Path(td) / "test.sqlite"
        ensure_index(db, effective_cache_dir, shards=["0"], workers=1)
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(db))
        port = server.server_address[1]
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        try:
            base = f"http://127.0.0.1:{port}"
            html = urlopen(f"{base}/").read().decode("utf-8")
            assert "<title>Azure Agent Trace Viewer</title>" in html
            assert "https://github.com/panosstef/azure-agent-traces" in html
            assert 'id="tab-tutorial"' in html
            assert 'id="shardsBtn"' in html
            assert 'id="shardsModal"' in html

            css_resp = urlopen(f"{base}/static/styles.css")
            assert css_resp.status == 200 and "text/css" in css_resp.headers.get("Content-Type", "")
            js_resp = urlopen(f"{base}/static/app.js")
            assert js_resp.status == 200 and "javascript" in js_resp.headers.get("Content-Type", "")
            from urllib.error import HTTPError
            try:
                urlopen(f"{base}/static/../trace_viewer.py")
                raise AssertionError("Expected 404 for static path traversal")
            except HTTPError as e:
                assert e.code == 404, f"Expected 404, got {e.code}"
            mock_detail = json.loads(urlopen(f"{base}/api/session/{MOCK_SESSION_ID}").read())
            assert mock_detail["session_id"] == MOCK_SESSION_ID and len(mock_detail["turns"]) == 4
            mock_sum, _, _ = summarize_session(_MOCK_TUTORIAL_SESSION, "mock", 0, 0, 0)
            # Verify mock session covers compaction (idx 22), max_batch_size>=3 (idx 25), cancelled (idx 31), 2 models (idx 32).
            assert mock_sum[22] == 1 and mock_sum[25] == 3 and mock_sum[31] == 1 and mock_sum[32] == 2
            mock_raw = json.loads(urlopen(f"{base}/api/session/{MOCK_SESSION_ID}/raw").read())
            assert mock_raw["session_id"] == MOCK_SESSION_ID
            mock_deep = json.loads(urlopen(f"{base}/api/metrics/session_deep?session_id={MOCK_SESSION_ID}").read())
            assert len(mock_deep["table"]["rows"]) == 4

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

        # Verify empty startup + Web UI shard download/extract/index workflow offline.
        import io
        import tarfile
        from urllib.error import HTTPError
        from urllib.request import Request

        empty_cache = Path(td) / "empty_traces"
        empty_cache.mkdir()
        empty_db = Path(td) / "empty.sqlite"
        ensure_index(empty_db, str(empty_cache), workers=1, allow_empty=True)

        # Build synthetic tar.gz containing date=2026-06-09/shard-0000.jsonl.gz with 2 sessions.
        sess_lines = []
        for i in (1, 2):
            sess_lines.append(
                json.dumps(
                    {
                        "session_id": f"synthetic-dl-{i}",
                        "date": "2026-06-09",
                        "turns": [
                            {
                                "turn_id": f"t-{i}",
                                "llm_calls": [
                                    {
                                        "message_id": f"m-{i}",
                                        "timestamp": f"2026-06-09T12:00:0{i}.500Z",
                                        "duration_ms": 500.0,
                                        "initiator_type": "user",
                                        "model": "Model Test",
                                        "result": "Success",
                                        "status_code": "OK",
                                        "tokens": {"total": 110, "prompt": 100, "completion": 10, "cached": 50},
                                        "message_metadata": [],
                                    }
                                ],
                                "tool_batches": [],
                            }
                        ],
                    }
                )
            )
        shard_gz_bytes = gzip.compress(("\n".join(sess_lines) + "\n").encode("utf-8"))
        tar_buf = io.BytesIO()
        with tarfile.open(fileobj=tar_buf, mode="w:gz") as tf:
            info = tarfile.TarInfo(name="date=2026-06-09/shard-0000.jsonl.gz")
            info.size = len(shard_gz_bytes)
            tf.addfile(info, io.BytesIO(shard_gz_bytes))
        archive_bytes = tar_buf.getvalue()

        class MockReleaseHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path == "/release.json":
                    port_local = self.server.server_address[1]
                    payload = json.dumps(
                        {
                            "assets": [
                                {
                                    "name": "date.2026-06-09.tar.gz",
                                    "size": len(archive_bytes),
                                    "browser_download_url": f"http://127.0.0.1:{port_local}/date.2026-06-09.tar.gz",
                                }
                            ]
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path == "/date.2026-06-09.tar.gz":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/gzip")
                    self.send_header("Content-Length", str(len(archive_bytes)))
                    self.end_headers()
                    self.wfile.write(archive_bytes)
                else:
                    self.send_response(404)
                    self.end_headers()

        mock_srv = ThreadingHTTPServer(("127.0.0.1", 0), MockReleaseHandler)
        mock_port = mock_srv.server_address[1]
        threading.Thread(target=mock_srv.serve_forever, daemon=True).start()

        sm = ShardManager(
            empty_cache,
            empty_db,
            workers=1,
            release_api_url=f"http://127.0.0.1:{mock_port}/release.json",
        )
        viewer_srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(empty_db, shard_manager=sm))
        vport = viewer_srv.server_address[1]
        threading.Thread(target=viewer_srv.serve_forever, daemon=True).start()
        try:
            vbase = f"http://127.0.0.1:{vport}"
            empty_meta = json.loads(urlopen(f"{vbase}/api/meta").read())
            assert empty_meta["total_sessions"] == 0, empty_meta

            shards_before = json.loads(urlopen(f"{vbase}/api/shards").read())
            assert len(shards_before["assets"]) == 1
            assert shards_before["assets"][0]["date"] == "2026-06-09"
            assert shards_before["assets"][0]["status"] == "not_downloaded"

            bad_req = Request(
                f"{vbase}/api/shards/download",
                data=json.dumps({"dates": ["1999-01-01"]}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                urlopen(bad_req)
                raise AssertionError("Expected 400 for unknown date")
            except HTTPError as e:
                assert e.code == 400, f"Expected 400, got {e.code}"

            ok_req = Request(
                f"{vbase}/api/shards/download",
                data=json.dumps({"dates": ["2026-06-09"]}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(ok_req) as resp:
                assert resp.status == 202, f"Expected 202, got {resp.status}"

            deadline = time.monotonic() + 15.0
            final_status = None
            while time.monotonic() < deadline:
                st = json.loads(urlopen(f"{vbase}/api/shards/status").read())
                if st["job"]["state"] != "running":
                    final_status = st
                    break
                time.sleep(0.05)
            assert final_status is not None and final_status["job"]["state"] == "done", final_status

            after_meta = json.loads(urlopen(f"{vbase}/api/meta").read())
            assert after_meta["total_sessions"] == 2, after_meta
            assert "2026-06-09" in after_meta["dates"], after_meta

            shards_after = json.loads(urlopen(f"{vbase}/api/shards").read())
            assert shards_after["assets"][0]["status"] == "indexed", shards_after
            assert shards_after["assets"][0]["indexed_sessions"] == 2, shards_after

            # Verify deleted shards are pruned from SQLite and return 404 cleanly.
            extracted_shard = empty_cache / "date=2026-06-09" / "shard-0000.jsonl.gz"
            extracted_shard.unlink()
            shards_after_delete = json.loads(urlopen(f"{vbase}/api/shards?refresh=1").read())
            assert shards_after_delete["assets"][0]["status"] == "not_downloaded", shards_after_delete
            assert shards_after_delete["assets"][0]["indexed_sessions"] == 0, shards_after_delete
            meta_after_delete = json.loads(urlopen(f"{vbase}/api/meta").read())
            assert meta_after_delete["total_sessions"] == 0, meta_after_delete
            try:
                urlopen(f"{vbase}/api/session/synthetic-dl-1")
                raise AssertionError("Expected 404 for pruned session")
            except HTTPError as e:
                assert e.code == 404, f"Expected 404, got {e.code}"

            # Also verify startup ensure_index pruning handles a stale DB with deleted shards.
            with sqlite3.connect(empty_db) as conn:
                conn.execute("INSERT INTO shards VALUES (?, ?)", (str(extracted_shard), 1.0))
            ensure_index(empty_db, str(empty_cache), workers=1, allow_empty=True)
            with sqlite3.connect(empty_db) as conn:
                assert conn.execute("SELECT COUNT(*) FROM shards").fetchone()[0] == 0
                assert conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
        finally:
            viewer_srv.shutdown()
            viewer_srv.server_close()
            mock_srv.shutdown()
            mock_srv.server_close()
    print(f"Self-test passed ({meta['total_sessions']} sessions indexed, HTTP + {len(METRICS)} metrics + shard download/prune verified).")

