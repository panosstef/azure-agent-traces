# Azure Agent Traces Visualizer

Interactive local web visualizer, shard downloader, and JSONL parser for exploring the [Microsoft Azure GitHub Copilot Coding Agent trace dataset (`ghcp-coding-agent-2026`)](https://github.com/Azure/AzurePublicDataset/releases/tag/ghcp-coding-agent-2026) (`2026-06-01` .. `2026-06-07`).

## Quickstart

1. **Launch the interactive trace viewer**:

   ```bash
   python3 visualization/trace_viewer.py
   ```

   Open `http://127.0.0.1:8765` in your browser. You can start with an empty `traces/` folder — click **Download Shards** in the header (or the empty-state button) to browse, download, extract, and automatically index daily archives from the upstream release directly in the Web UI.

   *(Tip: once shards are downloaded, pass `--shards 0 1 2` for an instant startup on a small subset of shards.)*

2. **Optional — download trace shards from the CLI** into `traces/`:

   ```bash
   # List available date archives and compressed sizes
   python3 download_shards.py --list

   # Download a single day to try it out (~119 MiB)
   python3 download_shards.py --dates 2026-06-06

   # Or download all 7 days (~3.0 GiB compressed)
   python3 download_shards.py
   ```

3. **Optional — split JSONL shards into individual per-session JSON files**:

   ```bash
   python3 parsing/split_shards.py --dates 2026-06-06 --shards 0 1
   ```

## Repository Structure

| Folder / File | Purpose | Usage Guide |
|---------------|---------|-------------|
| [`visualization/`](visualization/) | Local web timeline viewer, parallel SQLite shard indexer, and on-demand metrics server (`trace_viewer.py`, `viewer/`, `trace_viewer.html`, `static/`) | [`visualization/README.md`](visualization/README.md) |
| [`download_shards.py`](download_shards.py) | Stdlib-only downloader that fetches and extracts `date=YYYY-MM-DD/*.jsonl.gz` shards from the upstream release | `python3 download_shards.py --help` |
| [`parsing/`](parsing/) | Parallel JSONL-to-JSON shard splitter (`split_shards.py`) | [`parsing/README.md`](parsing/README.md) |
| [`LICENSE`](LICENSE) | GNU General Public License v3.0 (`GPL-3.0`) for the tooling in this repository | — |
| `traces/` | *(gitignored)* Downloaded `.jsonl.gz` / `.jsonl` trace shards partitioned by `date=YYYY-MM-DD/` | — |
| `traces_json/` | *(gitignored)* Split per-session JSON files produced by `parsing/split_shards.py` | — |

## Upstream Dataset Reference

This project does **not** bundle or republish the trace dataset or Microsoft's paper plotting code. Shards are downloaded directly from Microsoft's official release:

- **Dataset Release**: [`Azure/AzurePublicDataset` — `ghcp-coding-agent-2026`](https://github.com/Azure/AzurePublicDataset/releases/tag/ghcp-coding-agent-2026)
- **Trace JSON Schema**: [`schema.json`](https://github.com/Azure/AzurePublicDataset/blob/master/analysis/GitHubCopilotCodingAgents/schema.json)
- **Upstream Paper Analysis**: [`GitHubCopilotCodingAgents`](https://github.com/Azure/AzurePublicDataset/tree/master/analysis/GitHubCopilotCodingAgents)

Each line in a shard file is one anonymized agentic coding session (`session_id`, `date`, and `turns` containing `llm_calls` and `tool_batches` with timings, anonymized model IDs, token/cache counts, and prompt segment metadata — no source code or text content).

## License

Copyright (C) 2026 Panagiotis Stefanis. Released under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0`).
