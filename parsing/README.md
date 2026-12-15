# JSONL-to-JSON Parsing Tools

Utilities for splitting multi-line JSONL trace shards into individual, human-readable per-session JSON files.

## Files

| File | Description |
|------|-------------|
| [`split_shards.py`](split_shards.py) | Parallel shard converter: splits each line of `date=YYYY-MM-DD/shard-XXXX.jsonl[.gz]` into its own JSON file |

## Requirements

Python 3 standard library only — no third-party dependencies are required.

## Usage

Run from the repository root (or from inside `parsing/`):

```bash
# Convert all shards from traces/ into traces_json/
python3 parsing/split_shards.py

# Convert only specific dates and/or shards
python3 parsing/split_shards.py --dates 2026-06-01 --shards 0 1 2
python3 parsing/split_shards.py --shards shard-0000 shard-0001

# Use compact single-line JSON (no indentation) and 8 worker processes
python3 parsing/split_shards.py --indent 0 --workers 8

# Force re-writing shards whose output folders already contain JSON files
python3 parsing/split_shards.py --overwrite

# Custom input and output directories
python3 parsing/split_shards.py --input /path/to/traces --output /path/to/traces_json
```

## CLI Options

| Flag | Default | Description |
|------|---------|-------------|
| `--input` | `<repo>/traces` | Root directory containing `date=YYYY-MM-DD/*.jsonl[.gz]` shards |
| `--output` | `<repo>/traces_json` | Destination root directory for per-session JSON files |
| `--dates` | *(all)* | Optional space-separated UTC date filter(s), e.g. `2026-06-01` |
| `--shards` | *(all)* | Optional space-separated shard filter(s), e.g. `0 1` or `shard-0000` |
| `--indent` | `2` | Spaces for JSON pretty-printing (`0` writes compact single-line JSON) |
| `--workers` | CPU count | Number of parallel worker processes (`ProcessPoolExecutor`) |
| `--overwrite` | `false` | Re-write shards even if the target folder already contains `.json` files |

## Output Structure & Resume Behavior

Each line (one agentic session matching the [upstream `schema.json`](https://github.com/Azure/AzurePublicDataset/blob/master/analysis/GitHubCopilotCodingAgents/schema.json)) is written to:

```text
<output>/
└── date=YYYY-MM-DD/
    └── shard-XXXX/
        ├── 0000_<session_id>.json
        ├── 0001_<session_id>.json
        └── ...
```

By default, any shard whose destination folder already contains files is skipped, making interrupted runs safe to resume. Pass `--overwrite` to regenerate existing shards.
