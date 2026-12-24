"""Modular backend package for the Azure Agent Trace Viewer."""

from __future__ import annotations

import os
from pathlib import Path
import sys

VIS_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = VIS_DIR.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

HTML_PATH = VIS_DIR / "trace_viewer.html"
STATIC_DIR = VIS_DIR / "static"
DEFAULT_DB = VIS_DIR / ".trace_viewer.sqlite"
DEFAULT_CACHE = os.environ.get(
    "TRACE_ANALYSIS_CACHE_DIR",
    str(REPO_ROOT / "downloaded_data")
    if not (REPO_ROOT / "traces").is_dir() and (REPO_ROOT / "downloaded_data").is_dir()
    else str(REPO_ROOT / "traces"),
)
