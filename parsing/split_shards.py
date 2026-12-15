#!/usr/bin/env python3
"""Convert JSONL trace shards into per-shard folders of individual JSON files.

Each line (agentic session/conversation) in a shard ``date=YYYY-MM-DD/shard-XXXX.jsonl``
is written as ``<output>/date=YYYY-MM-DD/shard-XXXX/<idx:04d>_<session_id>.json``.
"""

import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
import glob
import gzip
import json
import os
from pathlib import Path
import sys

_REPO_ROOT = Path(__file__).resolve().parent.parent


def _print_error(msg: str) -> None:
    use_color = not os.environ.get("NO_COLOR") and (
        bool(os.environ.get("FORCE_COLOR")) or (hasattr(sys.stderr, "isatty") and sys.stderr.isatty())
    )
    prefix = "\033[1;31mError:\033[0m \033[31m" if use_color else "Error: "
    suffix = "\033[0m" if use_color else ""
    print(f"{prefix}{msg}{suffix}", file=sys.stderr)


def find_shards(input_dir: Path, dates: set[str] | None = None, shards: set[str] | None = None) -> list[Path]:
    """Return sorted shard paths matching optional date and shard filters."""
    patterns = [
        str(input_dir / "date=*" / "*.jsonl"),
        str(input_dir / "date=*" / "*.jsonl.gz"),
    ]
    paths = sorted(Path(p) for pat in patterns for p in glob.glob(pat))
    if dates:
        paths = [p for p in paths if p.parent.name.removeprefix("date=") in dates]
    if shards:
        normalized = set()
        for s in shards:
            if s.isdigit():
                normalized.add(f"shard-{int(s):04d}")
            else:
                normalized.add(s.removesuffix(".gz").removesuffix(".jsonl"))
        paths = [p for p in paths if p.name.removesuffix(".gz").removesuffix(".jsonl") in normalized]
    return paths


def _shard_stem(path: Path) -> str:
    name = path.name
    for suffix in (".gz", ".jsonl"):
        name = name.removesuffix(suffix)
    return name


def convert_shard(
    shard_path: Path,
    output_dir: Path,
    indent: int | None = 2,
    overwrite: bool = False,
) -> tuple[str, int, bool]:
    """Split one shard file into a directory of per-conversation JSON files.

    Returns ``(relative_shard_dir, count_written, skipped)``.
    """
    date_dir = shard_path.parent.name
    shard_name = _shard_stem(shard_path)
    target_dir = output_dir / date_dir / shard_name

    if target_dir.exists() and not overwrite and any(target_dir.iterdir()):
        existing = sum(1 for _ in target_dir.glob("*.json"))
        return f"{date_dir}/{shard_name}", existing, True

    target_dir.mkdir(parents=True, exist_ok=True)
    open_fn = gzip.open if shard_path.suffix == ".gz" else open

    count = 0
    with open_fn(shard_path, "rt", encoding="utf-8") as fh:
        for idx, line in enumerate(fh):
            line = line.strip()
            if not line:
                continue
            record = json.loads(line)
            session_id = record.get("session_id") or f"unknown_{idx:04d}"
            out_file = target_dir / f"{idx:04d}_{session_id}.json"
            with open(out_file, "w", encoding="utf-8") as out:
                json.dump(record, out, indent=indent, ensure_ascii=False)
                out.write("\n")
            count += 1

    return f"{date_dir}/{shard_name}", count, False


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert JSONL trace shards into folders of per-conversation JSON files.")
    parser.add_argument("--input", type=Path, default=_REPO_ROOT / "traces", help="Root traces directory (default: <repo>/traces)")
    parser.add_argument("--output", type=Path, default=_REPO_ROOT / "traces_json", help="Output root directory (default: <repo>/traces_json)")
    parser.add_argument("--dates", nargs="*", help="Optional date filter(s), e.g. 2026-06-01")
    parser.add_argument("--shards", nargs="*", help="Optional shard filter(s), e.g. 0 1 or shard-0000")
    parser.add_argument("--indent", type=int, default=2, help="JSON indentation spaces (0 for compact, default: 2)")
    parser.add_argument("--workers", type=int, default=os.cpu_count() or 4, help="Parallel worker processes")
    parser.add_argument("--overwrite", action="store_true", help="Re-write shards even if output folder already has JSON files")
    args = parser.parse_args()

    indent = None if args.indent <= 0 else args.indent
    dates = set(args.dates) if args.dates else None
    shards = set(args.shards) if args.shards else None

    shard_paths = find_shards(args.input, dates=dates, shards=shards)
    if not shard_paths:
        _print_error(f"No matching shards found under {args.input}")
        raise SystemExit(1)

    print(f"Converting {len(shard_paths)} shard(s) from {args.input} -> {args.output} (workers={args.workers})...")

    total_written = 0
    skipped_count = 0
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        futures = [
            pool.submit(convert_shard, p, args.output, indent, args.overwrite)
            for p in shard_paths
        ]
        for i, fut in enumerate(as_completed(futures), 1):
            rel_dir, count, skipped = fut.result()
            total_written += count
            if skipped:
                skipped_count += 1
            if i % 20 == 0 or i == len(futures):
                print(f"  [{i}/{len(futures)}] {rel_dir}: {count} conversations" + (" (skipped)" if skipped else ""))

    print(f"Done. Total conversations: {total_written:,} across {len(shard_paths)} shard(s) ({skipped_count} skipped).")


if __name__ == "__main__":
    main()
