async function init() {
  await refreshMeta(true);
  try {
    const status = await fetchJson("/api/shards/status");
    state.metaVersion = status.meta_version;
    updateShardsJobUI(status.job);
    if (status.job?.state === "running") {
      startShardsPolling();
    }
  } catch {
    // Shard status endpoint is optional if unavailable.
  }
}

// ---------------------------------------------------------------------------
// Wire UI controls
// ---------------------------------------------------------------------------

document.querySelectorAll(".tab").forEach((t) => {
  t.onclick = () => switchTab(t.dataset.tab);
});
function switchTab(tabId) {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === tabId));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `tab-${tabId}`));
  if (tabId === "timeline" && state.session) {
    renderMinimap();
    renderTimeline();
  }
  updateTourFocusClass();
  if (tabId === "timeline" && state.tourMode) {
    positionTourBanner({ animate: false });
    requestAnimationFrame(() => positionTourBanner({ animate: false }));
  }
}

$("filterForm").onsubmit = (e) => {
  e.preventDefault();
  loadSessions(0);
  if (state.activeMetric && state.activeMetric !== "session_deep") runMetric(state.activeMetric);
};
$("sqlHelpToggle").onclick = (e) => {
  e.preventDefault();
  $("sqlHelp").classList.toggle("open");
};
$("fSql").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("filterForm").requestSubmit();
  }
});
$("resetBtn").onclick = () => {
  $("filterForm").reset();
  $("filterError").style.display = "none";
  loadSessions(0);
  if (state.activeMetric && state.activeMetric !== "session_deep") runMetric(state.activeMetric);
};
$("prevBtn").onclick = () => loadSessions(Math.max(0, state.offset - state.limit));
$("nextBtn").onclick = () => loadSessions(state.offset + state.limit);

$("modeBtn").onclick = () => {
  state.compressed = !state.compressed;
  $("modeBtn").textContent = state.compressed ? "Compressed gaps" : "Real time";
  if (state.session) {
    state.timeModel = buildTimeModel(state.session);
    assignVisualCoords();
    state.viewStart = 0;
    state.viewEnd = 1;
    $("zoomLabel").textContent = "1.0×";
    renderMinimap();
    renderTimeline();
  }
};
document.querySelectorAll("#tsModeToggle button").forEach((btn) => {
  btn.onclick = () => setTimestampMode(btn.dataset.tsMode);
});
$("zoomInBtn").onclick = () => { if (state.packed) zoomAround((state.viewStart + state.viewEnd) / 2, 1 / 1.7); };
$("zoomOutBtn").onclick = () => { if (state.packed) zoomAround((state.viewStart + state.viewEnd) / 2, 1.7); };
$("zoomFitBtn").onclick = () => { if (state.packed) setViewport(0, 1); };
$("matchPrevBtn").onclick = () => stepMatch(-1);
$("matchNextBtn").onclick = () => stepMatch(1);
$("matchFocusBtn").onclick = () => {
  const m = getSelectedCategoryEvents();
  if (m[state.matchIdx]) focusEvent(m[state.matchIdx]);
};
$("evFocusBtn").onclick = () => { if (state.selectedEvent) focusEvent(state.selectedEvent); };

// Direct canvas wheel zoom (anchored at cursor X) + horizontal pan + hover crosshair.
let timelineDragged = false;
{
  const wrap = $("timelineWrap");
  wrap.addEventListener("wheel", (e) => {
    if (!state.packed) return;
    e.preventDefault();
    const rect = wrap.getBoundingClientRect();
    const innerW = Math.max(120, rect.width - TL_LEFT - TL_RIGHT);
    const span = state.viewEnd - state.viewStart;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const du = (delta / innerW) * span * 1.1;
      setViewport(state.viewStart + du, state.viewEnd + du);
    } else {
      const relX = clamp((e.clientX - rect.left - TL_LEFT) / innerW, 0, 1);
      const uAtCursor = state.viewStart + relX * span;
      const factor = e.deltaY > 0 ? 1.24 : 1 / 1.24;
      zoomAround(uAtCursor, factor);
    }
  }, { passive: false });

  wrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || !state.packed) return;
    const startX = e.clientX;
    const startV0 = state.viewStart, startV1 = state.viewEnd, span = startV1 - startV0;
    const innerW = Math.max(120, wrap.clientWidth - TL_LEFT - TL_RIGHT);
    timelineDragged = false;
    const onMove = (mv) => {
      const dx = mv.clientX - startX;
      if (!timelineDragged && Math.abs(dx) > 4) {
        timelineDragged = true;
        wrap.classList.add("panning");
      }
      if (timelineDragged) {
        const du = -(dx / innerW) * span;
        setViewport(startV0 + du, startV1 + du);
      }
    };
    const onUp = () => {
      wrap.classList.remove("panning");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (timelineDragged) setTimeout(() => { timelineDragged = false; }, 0);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  wrap.addEventListener("mousemove", (e) => {
    const line = $("tlCrosshair");
    if (!line || !state.packed) return;
    const rect = wrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x >= TL_LEFT && x <= rect.width - TL_RIGHT) {
      line.style.display = "";
      line.setAttribute("x1", x);
      line.setAttribute("x2", x);
    } else {
      line.style.display = "none";
    }
  });
  wrap.addEventListener("mouseleave", () => {
    const line = $("tlCrosshair");
    if (line) line.style.display = "none";
  });
}

// Minimap interactions: drag viewport box to pan, drag outside to brush-zoom, click outside to jump.
{
  const mm = $("minimapWrap");
  mm.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || !state.packed) return;
    e.preventDefault();
    const rect = mm.getBoundingClientRect();
    const innerW = Math.max(100, rect.width - TL_LEFT - TL_RIGHT);
    const xToU = (clientX) => clamp((clientX - rect.left - TL_LEFT) / innerW, 0, 1);
    const startU = xToU(e.clientX);
    const insideView = startU >= state.viewStart && startU <= state.viewEnd;
    const origV0 = state.viewStart, origSpan = state.viewEnd - state.viewStart;
    let moved = false;

    const onMove = (mv) => {
      const curU = xToU(mv.clientX);
      if (Math.abs(curU - startU) > 0.004) moved = true;
      if (insideView) {
        const du = curU - startU;
        setViewport(origV0 + du, origV0 + origSpan + du);
      } else {
        const brush = $("mmBrush");
        if (brush) {
          const a = Math.min(startU, curU), b = Math.max(startU, curU);
          brush.style.display = "";
          brush.setAttribute("x", TL_LEFT + a * innerW);
          brush.setAttribute("width", Math.max(2, (b - a) * innerW));
        }
      }
    };
    const onUp = (up) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      const brush = $("mmBrush");
      if (brush) brush.style.display = "none";
      const endU = xToU(up.clientX);
      if (!insideView) {
        if (moved && Math.abs(endU - startU) > 0.006) {
          setViewport(Math.min(startU, endU), Math.max(startU, endU));
        } else {
          setViewport(startU - origSpan / 2, startU + origSpan / 2);
        }
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

// Keyboard navigation (Perfetto-style W/A/S/D, +/-, 0/F, [/] for match stepping).
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("jsonModal").classList.remove("open");
    closeShardsModal();
    return;
  }
  const tag = (e.target?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || !state.packed) return;
  if ($("jsonModal").classList.contains("open") || $("shardsModal").classList.contains("open")) return;
  const k = e.key.toLowerCase();
  const mid = (state.viewStart + state.viewEnd) / 2;
  const panStep = (state.viewEnd - state.viewStart) * 0.25;
  if (k === "w" || k === "+" || k === "=") { zoomAround(mid, 1 / 1.5); }
  else if (k === "s" || k === "-") { zoomAround(mid, 1.5); }
  else if (k === "a" || e.key === "ArrowLeft") { setViewport(state.viewStart - panStep, state.viewEnd - panStep); }
  else if (k === "d" || e.key === "ArrowRight") { setViewport(state.viewStart + panStep, state.viewEnd + panStep); }
  else if (k === "f" || k === "0") { setViewport(0, 1); }
  else if (e.key === "[") { stepMatch(-1); }
  else if (e.key === "]") { stepMatch(1); }
});

$("evJsonBtn").onclick = () => {
  state.showEventJson = !state.showEventJson;
  if (state.selectedEvent && state.session) renderInspector(state.selectedEvent, state.session.start_ms);
};
$("evJsonScopeBtn").onclick = () => {
  state.toolJsonBatch = !state.toolJsonBatch;
  if (state.selectedCategories.size > 0) applyCategorySelection(false);
  else if (state.selectedEvent && state.session) renderInspector(state.selectedEvent, state.session.start_ms);
  if (state.rightPane === "json") renderInlineConvoJson();
};
$("evCompactMeta").onchange = () => {
  if (state.selectedCategories.size > 0) applyCategorySelection(false);
  else if (state.selectedEvent && state.session && state.showEventJson) renderInspector(state.selectedEvent, state.session.start_ms);
};

document.querySelectorAll("#legendBar .leg-chip[data-cat]").forEach((btn) => {
  btn.onclick = () => {
    if (!state.session) return;
    const cat = btn.dataset.cat;
    state.selectedEvent = null;
    if (state.selectedCategories.has(cat)) state.selectedCategories.delete(cat);
    else state.selectedCategories.add(cat);
    applyCategorySelection(true);
  };
});
$("legClearBtn").onclick = () => {
  state.selectedCategories.clear();
  applyCategorySelection(false);
};

function setRightPane(mode) {
  state.rightPane = mode;
  $("rightSparkBtn").classList.toggle("active", mode === "spark");
  $("rightJsonBtn").classList.toggle("active", mode === "json");
  $("sparklineWrap").style.display = mode === "spark" ? "block" : "none";
  $("inlineJsonWrap").style.display = mode === "json" ? "block" : "none";
  $("rightJsonControls").style.display = mode === "json" ? "flex" : "none";
  if (mode === "json") renderInlineConvoJson();
}
$("rightSparkBtn").onclick = () => setRightPane("spark");
$("rightJsonBtn").onclick = () => setRightPane("json");
$("inlineCompactMeta").onchange = renderInlineConvoJson;
$("inlineJsonCopyBtn").onclick = () => copyText($("inlineJsonPre").textContent, $("inlineJsonCopyBtn"));
$("inlineJsonExpandBtn").onclick = () => $("convoJsonBtn").click();

// Drag-to-resize handles for sidebar width, inspector height, and inspector left/right split.
function attachResizer(handle, onMove, onEnd) {
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    handle.classList.add("dragging");
    document.body.classList.add("resizing");
    const move = (ev) => onMove(ev);
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("resizing");
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      if (onEnd) onEnd();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
}

attachResizer(
  $("resizerSidebar"),
  (ev) => {
    const w = Math.max(220, Math.min(620, ev.clientX));
    document.querySelector(".sidebar").style.width = `${w}px`;
  },
  () => { if (state.session) { renderMinimap(); renderTimeline(); } positionTourBanner({ animate: false }); }
);
attachResizer(
  $("resizerInspector"),
  (ev) => {
    const h = Math.max(140, Math.min(window.innerHeight - 240, window.innerHeight - ev.clientY));
    $("inspector").style.height = `${h}px`;
  },
  () => positionTourBanner({ animate: false })
);
attachResizer(
  $("resizerSplit"),
  (ev) => {
    const rect = $("inspector").getBoundingClientRect();
    const pct = Math.max(22, Math.min(78, ((ev.clientX - rect.left) / rect.width) * 100));
    $("inspLeft").style.flex = `0 0 ${pct.toFixed(1)}%`;
  }
);

window.addEventListener("resize", () => { if (state.session) { renderMinimap(); renderTimeline(); } });
init();
