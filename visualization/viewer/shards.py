"""Background release discovery, shard download/extract, and indexing manager."""

from __future__ import annotations

from collections import defaultdict
import json
import os
from pathlib import Path
import sqlite3
import threading
import time
import urllib.error

import download_shards
from .indexer import _prune_missing_shards, ensure_index

# ---------------------------------------------------------------------------
# Shard manager (release listing, background download/extract/index)
# ---------------------------------------------------------------------------


def _empty_job_state() -> dict:
    return {
        "state": "idle",
        "kind": None,
        "phase": None,
        "dates": [],
        "completed_dates": [],
        "current_date": None,
        "current_index": 0,
        "total_dates": 0,
        "bytes_done": 0,
        "bytes_total": 0,
        "speed_bps": 0.0,
        "extract_done": 0,
        "extract_total": 0,
        "index_done": 0,
        "index_total": 0,
        "message": "",
        "error": None,
        "cancel_requested": False,
        "started_at": None,
        "finished_at": None,
    }


class ShardManager:
    """Manages remote release discovery and background shard download/index jobs."""

    _release_cache_ttl = 600.0

    def __init__(
        self,
        cache_dir: Path,
        db_path: Path,
        *,
        workers: int | None = None,
        cli_dates: list[str] | None = None,
        cli_shards: list[str] | None = None,
        release_api_url: str = download_shards.RELEASE_API_URL,
        on_index_updated=None,
    ) -> None:
        self.cache_dir = Path(cache_dir).resolve()
        self.db_path = Path(db_path).resolve()
        self.workers = workers
        self.cli_dates = list(cli_dates) if cli_dates else None
        self.cli_shards = list(cli_shards) if cli_shards else None
        self.release_api_url = release_api_url
        self.on_index_updated = on_index_updated

        self._release_lock = threading.Lock()
        self._release_assets: list[dict] = []
        self._release_fetched_at = 0.0

        self._job_lock = threading.Lock()
        self._job: dict = _empty_job_state()
        self._cancel_event: threading.Event | None = None

    def _get_release_assets(self, refresh: bool = False) -> tuple[list[dict], str | None]:
        with self._release_lock:
            now = time.monotonic()
            fresh = self._release_assets and (now - self._release_fetched_at) < self._release_cache_ttl
            if not refresh and fresh:
                return list(self._release_assets), None
            try:
                assets = download_shards.fetch_release_assets(self.release_api_url)
                self._release_assets = assets
                self._release_fetched_at = now
                return list(assets), None
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError, KeyError, ValueError) as exc:
                err = f"Failed to fetch release metadata: {exc}"
                return list(self._release_assets), err

    def _query_indexed_counts(self) -> tuple[dict[str, int], dict[str, int]]:
        indexed_shards: dict[str, int] = defaultdict(int)
        indexed_sessions: dict[str, int] = {}
        if not self.db_path.is_file():
            return indexed_shards, indexed_sessions
        try:
            conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, timeout=30.0)
            try:
                for (shard_path,) in conn.execute("SELECT path FROM shards"):
                    parent = os.path.basename(os.path.dirname(shard_path))
                    if parent.startswith("date="):
                        indexed_shards[parent[len("date="):]] += 1
                for date_str, cnt in conn.execute("SELECT date, COUNT(*) FROM sessions GROUP BY date"):
                    indexed_sessions[date_str] = int(cnt)
            finally:
                conn.close()
        except sqlite3.Error:
            pass
        return indexed_shards, indexed_sessions

    def prune_missing_shards(self) -> int:
        with self._job_lock:
            if self._job["state"] == "running":
                return 0
        if not self.db_path.is_file():
            return 0
        try:
            conn = sqlite3.connect(self.db_path, timeout=30.0)
            try:
                pruned = _prune_missing_shards(conn, allow_vacuum=False)
            finally:
                conn.close()
        except sqlite3.Error:
            return 0
        if pruned > 0:
            self._notify_index_updated()
        return pruned

    def list_shards(self, refresh: bool = False) -> dict:
        remote_assets, remote_error = self._get_release_assets(refresh=refresh)
        local_dates = download_shards.list_local_dates(self.cache_dir)
        indexed_shards, indexed_sessions = self._query_indexed_counts()
        needs_prune = refresh or any(
            cnt > local_dates.get(d, {}).get("shard_count", 0)
            for d, cnt in indexed_shards.items()
        )
        if needs_prune and self.prune_missing_shards() > 0:
            indexed_shards, indexed_sessions = self._query_indexed_counts()

        by_date: dict[str, dict] = {}
        for a in remote_assets:
            d = a["date"]
            by_date[d] = {
                "date": d,
                "name": a["name"],
                "archive_size": int(a.get("size", 0)),
                "url": a["url"],
            }
        for d in set(local_dates) | set(indexed_shards) | set(indexed_sessions):
            if d not in by_date:
                by_date[d] = {
                    "date": d,
                    "name": f"date.{d}.tar.gz",
                    "archive_size": 0,
                    "url": None,
                }

        merged = []
        for d in sorted(by_date):
            item = by_date[d]
            loc = local_dates.get(d, {"shard_count": 0, "size_bytes": 0})
            loc_cnt = int(loc["shard_count"])
            idx_cnt = int(indexed_shards.get(d, 0))
            sess_cnt = int(indexed_sessions.get(d, 0))
            if loc_cnt > 0 and idx_cnt >= loc_cnt:
                status = "indexed"
            elif loc_cnt > 0:
                status = "downloaded"
            else:
                status = "not_downloaded"
            merged.append({
                "date": d,
                "name": item["name"],
                "archive_size": item["archive_size"],
                "remote_available": item["url"] is not None,
                "local_shards": loc_cnt,
                "local_bytes": int(loc["size_bytes"]),
                "indexed_shards": idx_cnt,
                "indexed_sessions": sess_cnt,
                "status": status,
            })

        return {
            "cache_dir": str(self.cache_dir),
            "release_url": download_shards.RELEASE_PAGE_URL,
            "cli_filters": {"dates": self.cli_dates, "shards": self.cli_shards},
            "assets": merged,
            "remote_error": remote_error,
            "job": self.get_job_snapshot(),
        }

    def get_job_snapshot(self) -> dict:
        with self._job_lock:
            snap = dict(self._job)
            snap["dates"] = list(self._job["dates"])
            snap["completed_dates"] = list(self._job["completed_dates"])
            return snap

    def _update_job(self, **kwargs) -> None:
        with self._job_lock:
            self._job.update(kwargs)

    def _notify_index_updated(self) -> None:
        if self.on_index_updated is not None:
            self.on_index_updated()

    def start_download(self, dates: list[str], overwrite: bool = False) -> tuple[int, dict]:
        if not isinstance(dates, list) or not dates or not all(isinstance(d, str) and d.strip() for d in dates):
            return 400, {"error": "Provide a non-empty list of date strings."}

        remote_assets, remote_error = self._get_release_assets(refresh=False)
        if not remote_assets:
            return 502, {"error": remote_error or "No release assets available."}

        asset_map = {a["date"]: a for a in remote_assets}
        wanted = []
        seen = set()
        for d in dates:
            ds = d.strip()
            if ds not in asset_map:
                return 400, {"error": f"Unknown date '{ds}'. Available: {', '.join(sorted(asset_map))}"}
            if ds not in seen:
                seen.add(ds)
                wanted.append(asset_map[ds])
        wanted.sort(key=lambda a: a["date"])

        with self._job_lock:
            if self._job["state"] == "running":
                return 409, {"error": "A shard job is already running.", "job": dict(self._job)}
            cancel_event = threading.Event()
            self._cancel_event = cancel_event
            self._job = {
                **_empty_job_state(),
                "state": "running",
                "kind": "download",
                "phase": "starting",
                "dates": [a["date"] for a in wanted],
                "total_dates": len(wanted),
                "current_date": wanted[0]["date"],
                "current_index": 0,
                "message": f"Preparing {len(wanted)} date archive(s)…",
                "started_at": time.time(),
            }
            snap = dict(self._job)
            snap["dates"] = list(self._job["dates"])
            snap["completed_dates"] = list(self._job["completed_dates"])

        threading.Thread(
            target=self._run_download_job,
            args=(wanted, bool(overwrite), cancel_event),
            daemon=True,
        ).start()
        return 202, {"job": snap}

    def _run_download_job(self, assets: list[dict], overwrite: bool, cancel_event: threading.Event) -> None:
        completed: list[str] = []
        try:
            for idx, asset in enumerate(assets, 1):
                if cancel_event.is_set():
                    raise download_shards.DownloadCancelled("Download cancelled.")
                date_str = asset["date"]
                dl_start = time.monotonic()

                def _on_stage(stage: str, _d=date_str, _i=idx) -> None:
                    label = "Downloading" if stage == "downloading" else "Extracting"
                    self._update_job(
                        phase=stage,
                        current_date=_d,
                        current_index=_i,
                        bytes_done=0 if stage == "downloading" else self._job.get("bytes_done", 0),
                        bytes_total=asset["size"] if stage == "downloading" else self._job.get("bytes_total", 0),
                        speed_bps=0.0,
                        extract_done=0,
                        extract_total=0,
                        index_done=0,
                        index_total=0,
                        message=f"{label} {_d} ({_i}/{len(assets)})…",
                    )

                def _on_dl(done: int, total: int, _t0=dl_start) -> None:
                    elapsed = max(0.001, time.monotonic() - _t0)
                    speed = done / elapsed if done > 0 else 0.0
                    self._update_job(bytes_done=done, bytes_total=total, speed_bps=speed)

                def _on_ext(done: int, total: int) -> None:
                    self._update_job(extract_done=done, extract_total=total)

                self._update_job(
                    current_date=date_str,
                    current_index=idx,
                    phase="starting",
                    bytes_done=0,
                    bytes_total=asset["size"],
                    speed_bps=0.0,
                    extract_done=0,
                    extract_total=0,
                    index_done=0,
                    index_total=0,
                    message=f"Starting {date_str} ({idx}/{len(assets)})…",
                )

                download_shards.download_and_extract_asset(
                    asset,
                    self.cache_dir,
                    overwrite=overwrite,
                    on_download_progress=_on_dl,
                    on_extract_progress=_on_ext,
                    on_stage=_on_stage,
                    cancel_event=cancel_event,
                )

                if cancel_event.is_set():
                    raise download_shards.DownloadCancelled("Download cancelled.")

                self._update_job(
                    phase="indexing",
                    current_date=date_str,
                    current_index=idx,
                    speed_bps=0.0,
                    index_done=0,
                    index_total=0,
                    message=f"Indexing {date_str} ({idx}/{len(assets)})…",
                )

                def _on_idx(done: int, total: int) -> None:
                    self._update_job(index_done=done, index_total=total)

                ensure_index(
                    self.db_path,
                    str(self.cache_dir),
                    dates=[date_str],
                    workers=self.workers,
                    allow_empty=True,
                    on_progress=_on_idx,
                    cancel_event=cancel_event,
                    use_spawn=True,
                )

                completed.append(date_str)
                self._update_job(completed_dates=list(completed))
                self._notify_index_updated()

            self._update_job(
                state="done",
                phase=None,
                speed_bps=0.0,
                message=f"Completed {len(completed)} date archive(s).",
                finished_at=time.time(),
            )
        except download_shards.DownloadCancelled:
            self._update_job(
                state="cancelled",
                phase=None,
                speed_bps=0.0,
                message="Cancelled by user.",
                finished_at=time.time(),
            )
        except Exception as exc:
            self._update_job(
                state="error",
                phase=None,
                speed_bps=0.0,
                error=str(exc),
                message=f"Failed: {exc}",
                finished_at=time.time(),
            )

    def start_index(self, dates: list[str] | None = None) -> tuple[int, dict]:
        local_dates = download_shards.list_local_dates(self.cache_dir)
        if not local_dates:
            return 400, {"error": f"No local trace shards found under {self.cache_dir}."}

        if dates is not None:
            if not isinstance(dates, list) or not dates or not all(isinstance(d, str) and d.strip() for d in dates):
                return 400, {"error": "dates must be a non-empty list of date strings."}
            selected = sorted({d.strip() for d in dates})
            missing = [d for d in selected if d not in local_dates]
            if missing:
                return 400, {"error": f"No local shards for date(s): {', '.join(missing)}"}
        else:
            selected = sorted(local_dates)

        with self._job_lock:
            if self._job["state"] == "running":
                return 409, {"error": "A shard job is already running.", "job": dict(self._job)}
            cancel_event = threading.Event()
            self._cancel_event = cancel_event
            self._job = {
                **_empty_job_state(),
                "state": "running",
                "kind": "index",
                "phase": "indexing",
                "dates": list(selected),
                "total_dates": len(selected),
                "current_date": selected[0] if len(selected) == 1 else None,
                "current_index": 1,
                "message": f"Indexing {len(selected)} local date(s)…",
                "started_at": time.time(),
            }
            snap = dict(self._job)
            snap["dates"] = list(self._job["dates"])
            snap["completed_dates"] = list(self._job["completed_dates"])

        threading.Thread(
            target=self._run_index_job,
            args=(selected, cancel_event),
            daemon=True,
        ).start()
        return 202, {"job": snap}

    def _run_index_job(self, dates: list[str], cancel_event: threading.Event) -> None:
        try:
            def _on_idx(done: int, total: int) -> None:
                self._update_job(index_done=done, index_total=total)

            ensure_index(
                self.db_path,
                str(self.cache_dir),
                dates=dates,
                workers=self.workers,
                allow_empty=True,
                on_progress=_on_idx,
                cancel_event=cancel_event,
                use_spawn=True,
            )
            self._notify_index_updated()
            self._update_job(
                state="done",
                phase=None,
                completed_dates=list(dates),
                message=f"Indexed {len(dates)} local date(s).",
                finished_at=time.time(),
            )
        except download_shards.DownloadCancelled:
            self._update_job(
                state="cancelled",
                phase=None,
                message="Indexing cancelled.",
                finished_at=time.time(),
            )
        except Exception as exc:
            self._update_job(
                state="error",
                phase=None,
                error=str(exc),
                message=f"Indexing failed: {exc}",
                finished_at=time.time(),
            )

    def cancel(self) -> dict:
        with self._job_lock:
            if self._job["state"] == "running" and self._cancel_event is not None:
                self._cancel_event.set()
                self._job["cancel_requested"] = True
                self._job["message"] = "Cancelling…"
            snap = dict(self._job)
            snap["dates"] = list(self._job["dates"])
            snap["completed_dates"] = list(self._job["completed_dates"])
        return {"job": snap}

