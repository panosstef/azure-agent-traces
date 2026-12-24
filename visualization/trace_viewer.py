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
    and register it in ``METRICS`` in ``visualization/viewer/metrics.py``. It appears automatically in the web UI.
"""

from __future__ import annotations

import argparse
import errno
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import sys

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from viewer import DEFAULT_CACHE as _DEFAULT_CACHE, DEFAULT_DB as _DEFAULT_DB  # noqa: E402
from viewer.indexer import ensure_index  # noqa: E402
from viewer.selftest import run_self_test  # noqa: E402
from viewer.server import make_handler  # noqa: E402
from viewer.shards import ShardManager  # noqa: E402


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

    shard_manager = ShardManager(
        Path(args.cache_dir).resolve(),
        args.db,
        workers=args.workers,
        cli_dates=args.dates,
        cli_shards=args.shards,
    )

    try:
        server = ThreadingHTTPServer((args.host, args.port), make_handler(args.db, shard_manager=shard_manager))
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
        ensure_index(
            args.db,
            args.cache_dir,
            dates=args.dates,
            shards=args.shards,
            reindex=args.reindex,
            workers=args.workers,
            allow_empty=True,
        )
        print(f"Serving trace viewer at http://{args.host}:{args.port}  (Ctrl+C to stop)", flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
