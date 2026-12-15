# Trace Visualization Tools

Local web application for interactively inspecting individual Azure agentic coding traces and running on-demand aggregate metrics over filtered sessions.

## Files

| File | Description |
|------|-------------|
| [`trace_viewer.py`](trace_viewer.py) | Local HTTP server, parallel SQLite shard indexer, and on-demand metrics engine |
| [`trace_viewer.html`](trace_viewer.html) | Single-page web UI (timeline view, session browser/filters, raw JSON view, metrics panel) |

## Requirements

Python 3 standard library only — no third-party dependencies are required.

## Quick Start

Run from the repository root (or from inside `visualization/`):

```bash
# Index all shards under ../traces/ (cached in visualization/.trace_viewer.sqlite) and serve on :8765
python3 visualization/trace_viewer.py

# Fast start: index only specific shards
python3 visualization/trace_viewer.py --shards 0 1 2

# Serve on a custom host/port
python3 visualization/trace_viewer.py --host 0.0.0.0 --port 8080

# Run the built-in self-test (indexes shard-0000 in a temp dir and verifies all HTTP & metric endpoints)
python3 visualization/trace_viewer.py --self-test
```

Then open `http://127.0.0.1:8765` in your browser.

## CLI Options

| Flag | Default | Description |
|------|---------|-------------|
| `--cache-dir` | `../traces` (or `../downloaded_data`, or `$TRACE_ANALYSIS_CACHE_DIR`) | Root directory containing `date=YYYY-MM-DD/*.jsonl[.gz]` shards |
| `--db` | `visualization/.trace_viewer.sqlite` | Path to the SQLite index cache file |
| `--dates` | *(all)* | Optional space-separated date filter(s) for indexing, e.g. `--dates 2026-06-01` |
| `--shards` | *(all)* | Optional space-separated shard filter(s), e.g. `--shards 0 1 2` or `--shards shard-0000` |
| `--reindex` | `false` | Force rebuilding the SQLite index from scratch |
| `--workers` | CPU count | Number of parallel worker processes during indexing |
| `--host` | `127.0.0.1` | Bind address for the HTTP server |
| `--port` | `8765` | Bind port for the HTTP server |
| `--self-test` | `false` | Run assert-based verification against `shard-0000` and exit |

## Session Card Labels & Badges

Each session row in the left sidebar summarizes the conversation at a glance (hovering any label, badge, or the `? Labels` pill in the web UI also displays an interactive breakdown):

| Label / Badge | Meaning |
|---------------|---------|
| `e138aa9694f3` *(top-left)* | First 12 characters of the anonymized `session_id` (hover for full ID, UTC date, and models used) |
| `12m 34s` *(top-right, blue)* | End-to-end session wall-clock span from the first event to the final event, including user idle gaps between turns |
| `11T · 59 LLM · 33 tools` | Number of user **T**urns, **LLM** model invocations, and individual **tool** function calls |
| `cache 77.8%` | Session-wide prompt KV-cache hit rate (`cached_tokens / prompt_tokens` across all LLM calls) |
| `batch×N` | Shown when `max_batch_size >= 2`: maximum number of tool calls executed concurrently in a single parallel tool batch |
| `N err` *(red)* | Shown when `failed_llm + failed_tools > 0`: total failed/cancelled LLM calls plus failed/timed-out tool calls (`status == 2`) |
| `compact` *(amber)* | Context compaction detected: prompt token count dropped by `>= 30%` from `>= 10,000` tokens between consecutive LLM calls |

## Built-In On-Demand Metrics

Metrics run over the active sidebar filter (or the currently selected session) via `/api/metrics/<id>`:

| Metric ID | Scope | Description |
|-----------|-------|-------------|
| `time_breakdown` | Filtered sessions | Wall-clock duration distribution and share of time spent waiting on user, LLM, and tools |
| `tool_usage` | Filtered sessions | Top tools by invocation count, failure rate, and average execution latency |
| `model_comparison` | Filtered sessions | Per-model call volume, failure rate, mean latency, prompt size, and KV cache hit rate |
| `cache_efficiency` | Filtered sessions | Prompt KV cache hit-rate distribution and context compaction frequency |
| `agent_depth` | Filtered sessions | Session error rates by tool-call depth |
| `session_deep` | Selected session | Per-turn user wait, active span, LLM/tool time, and cache % for the active trace |

## Extending with Custom Metrics

1. Add a function in `visualization/trace_viewer.py` with signature:
   ```python
   def metric_my_metric(conn, where_sql, params, session=None):
       return {
           "summary": [...],
           "chart": {...},
           "table": {"columns": [...], "rows": [...]},
       }
   ```
2. Register it in the `METRICS` dictionary in `visualization/trace_viewer.py`. It will appear automatically in the web UI.
