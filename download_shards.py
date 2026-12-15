#!/usr/bin/env python3
"""Download and extract Azure GitHub Copilot Coding Agent trace shards.

Fetches the ``ghcp-coding-agent-2026`` release archives from
``Azure/AzurePublicDataset`` and extracts ``date=YYYY-MM-DD/*.jsonl.gz``
shards into ``traces/`` (or a custom output directory).

Requires Python 3 standard library only — no third-party dependencies.

Usage:
    python3 download_shards.py                          # download all 7 days (~3.2 GB compressed)
    python3 download_shards.py --list                   # list available date archives and sizes
    python3 download_shards.py --dates 2026-06-06       # download only specific UTC date(s)
    python3 download_shards.py --output downloaded_data # extract into downloaded_data/ instead of traces/
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tarfile
import urllib.error
import urllib.request

RELEASE_API_URL = (
    "https://api.github.com/repos/Azure/AzurePublicDataset/releases/tags/ghcp-coding-agent-2026"
)
_REPO_ROOT = Path(__file__).resolve().parent
_DEFAULT_OUTPUT = _REPO_ROOT / "traces"
_CHUNK_BYTES = 1024 * 1024  # 1 MiB


def _print_error(msg: str) -> None:
    use_color = not os.environ.get("NO_COLOR") and (
        bool(os.environ.get("FORCE_COLOR")) or (hasattr(sys.stderr, "isatty") and sys.stderr.isatty())
    )
    prefix = "\033[1;31mError:\033[0m \033[31m" if use_color else "Error: "
    suffix = "\033[0m" if use_color else ""
    print(f"{prefix}{msg}{suffix}", file=sys.stderr)


def _fmt_bytes(n: int) -> str:
    """Format a byte count as a human-readable string."""
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if n < 1024 or unit == "TiB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n:.1f} TiB"


def fetch_release_assets(api_url: str = RELEASE_API_URL) -> list[dict]:
    """Return sorted ``date.YYYY-MM-DD.tar.gz`` release assets from GitHub."""
    req = urllib.request.Request(
        api_url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "azure-agent-traces-downloader",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.load(resp)

    assets = []
    for asset in data.get("assets", []):
        name = asset.get("name", "")
        if name.startswith("date.") and name.endswith(".tar.gz"):
            date_str = name[len("date.") : -len(".tar.gz")]
            assets.append(
                {
                    "date": date_str,
                    "name": name,
                    "size": int(asset.get("size", 0)),
                    "url": asset["browser_download_url"],
                }
            )
    return sorted(assets, key=lambda a: a["date"])


def _download_file(url: str, dest: Path, expected_size: int) -> None:
    """Stream ``url`` to ``dest`` atomically via a ``.part`` file with progress."""
    tmp_path = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "azure-agent-traces-downloader"})
    downloaded = 0

    with urllib.request.urlopen(req, timeout=60) as resp, open(tmp_path, "wb") as fh:
        total = int(resp.headers.get("Content-Length") or expected_size or 0)
        while True:
            chunk = resp.read(_CHUNK_BYTES)
            if not chunk:
                break
            fh.write(chunk)
            downloaded += len(chunk)
            if total > 0:
                pct = min(100.0, downloaded * 100.0 / total)
                print(
                    f"\r  downloading {dest.name}: {_fmt_bytes(downloaded)} / {_fmt_bytes(total)} ({pct:5.1f}%)",
                    end="",
                    flush=True,
                )
            else:
                print(f"\r  downloading {dest.name}: {_fmt_bytes(downloaded)}", end="", flush=True)
    print()
    os.replace(tmp_path, dest)


def _safe_extract(archive_path: Path, output_dir: Path) -> int:
    """Safely extract ``archive_path`` into ``output_dir`` and return shard file count."""
    root = output_dir.resolve()
    shard_count = 0
    with tarfile.open(archive_path, "r:gz") as tf:
        members = tf.getmembers()
        for member in members:
            target = (root / member.name).resolve()
            if target != root and root not in target.parents:
                raise RuntimeError(f"Refusing to extract unsafe path: {member.name}")
            if member.isfile() and (
                member.name.endswith(".jsonl.gz") or member.name.endswith(".jsonl")
            ):
                shard_count += 1
        try:
            tf.extractall(path=root, members=members, filter="data")
        except TypeError:
            tf.extractall(path=root, members=members)
    return shard_count


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download Azure GitHub Copilot Coding Agent trace shards."
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=_DEFAULT_OUTPUT,
        help=f"Destination root directory for date=YYYY-MM-DD/ shards (default: {_DEFAULT_OUTPUT})",
    )
    parser.add_argument(
        "--dates",
        nargs="+",
        metavar="YYYY-MM-DD",
        help="Optional space-separated UTC date(s) to download (default: all available dates)",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Re-download and re-extract dates even if the target date= folder already has shards",
    )
    parser.add_argument(
        "--keep-archives",
        action="store_true",
        help="Keep downloaded .tar.gz archives under <output>/.archives/ after extraction",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List available date archives and sizes from the GitHub release and exit",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)

    try:
        assets = fetch_release_assets()
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        _print_error(f"Failed fetching release metadata from {RELEASE_API_URL}: {exc}")
        return 1

    if not assets:
        _print_error("No date.*.tar.gz assets found in release.")
        return 1

    if args.dates:
        wanted = set(args.dates)
        available = {a["date"] for a in assets}
        missing = sorted(wanted - available)
        if missing:
            _print_error(
                f"Unknown date(s): {', '.join(missing)}. Available: {', '.join(sorted(available))}"
            )
            return 1
        assets = [a for a in assets if a["date"] in wanted]

    total_bytes = sum(a["size"] for a in assets)
    if args.list:
        print("Available trace archives (ghcp-coding-agent-2026):")
        for a in assets:
            print(f"  {a['date']}  {_fmt_bytes(a['size']):>10}  {a['name']}")
        print(f"Total ({len(assets)} archive(s)): {_fmt_bytes(total_bytes)}")
        return 0

    output_dir = args.output.resolve()
    archives_dir = output_dir / ".archives"
    output_dir.mkdir(parents=True, exist_ok=True)
    archives_dir.mkdir(parents=True, exist_ok=True)

    print(
        f"Preparing {len(assets)} archive(s) ({_fmt_bytes(total_bytes)} compressed) -> {output_dir}"
    )

    for asset in assets:
        date_dir = output_dir / f"date={asset['date']}"
        existing_shards = (
            list(date_dir.glob("*.jsonl.gz")) + list(date_dir.glob("*.jsonl"))
            if date_dir.is_dir()
            else []
        )
        if existing_shards and not args.overwrite:
            print(
                f"[skip] {asset['date']} already has {len(existing_shards)} shard(s) in {date_dir}"
            )
            continue

        archive_path = archives_dir / asset["name"]
        if archive_path.is_file() and archive_path.stat().st_size == asset["size"] and not args.overwrite:
            print(f"[reuse] {archive_path.name} ({_fmt_bytes(asset['size'])})")
        else:
            _download_file(asset["url"], archive_path, asset["size"])

        print(f"  extracting {archive_path.name} -> {output_dir} ...", flush=True)
        n_shards = _safe_extract(archive_path, output_dir)
        print(f"  [ok] {asset['date']}: extracted {n_shards} shard(s)")

        if not args.keep_archives:
            archive_path.unlink(missing_ok=True)

    if not args.keep_archives:
        try:
            archives_dir.rmdir()
        except OSError:
            pass

    print("Done.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
