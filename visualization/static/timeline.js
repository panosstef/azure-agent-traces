const TL_LEFT = 90;
const TL_RIGHT = 18;
const MIN_SPAN = 1 / 5000;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// Piecewise-linear time model mapping epoch ms <-> normalized visual coordinate u in [0, 1].
function buildTimeModel(sess) {
  const s0 = sess.start_ms ?? 0;
  const s1 = sess.end_ms ?? (s0 + 1000);
  const totalMs = Math.max(100, s1 - s0);
  const rawSegs = [];

  if (!state.compressed || !sess.user_gaps.length) {
    rawSegs.push({ ms0: s0, ms1: s1, vLen: totalMs });
  } else {
    const GAP_THRESHOLD = 4000;
    const activeMs = Math.max(1000, totalMs - sess.user_gaps.reduce((a, g) => a + Math.max(0, g.duration_ms - GAP_THRESHOLD), 0));
    const gapVisualMs = Math.min(Math.max(activeMs * 0.08, 2000), 12000);
    const gaps = [...sess.user_gaps]
      .filter((g) => g.duration_ms > GAP_THRESHOLD && g.duration_ms > gapVisualMs)
      .sort((a, b) => a.start_ms - b.start_ms);

    let cursor = s0;
    for (const g of gaps) {
      const gs = clamp(g.start_ms, cursor, s1);
      const ge = clamp(g.end_ms, gs, s1);
      if (gs > cursor) rawSegs.push({ ms0: cursor, ms1: gs, vLen: gs - cursor });
      if (ge > gs) rawSegs.push({ ms0: gs, ms1: ge, vLen: gapVisualMs });
      cursor = ge;
    }
    if (s1 > cursor || !rawSegs.length) rawSegs.push({ ms0: cursor, ms1: Math.max(cursor + 1, s1), vLen: Math.max(1, s1 - cursor) });
  }

  const totalV = rawSegs.reduce((a, seg) => a + seg.vLen, 0) || 1;
  let u = 0;
  const segs = rawSegs.map((seg) => {
    const u0 = u;
    u += seg.vLen / totalV;
    return { ms0: seg.ms0, ms1: seg.ms1, u0, u1: u };
  });
  segs[segs.length - 1].u1 = 1;

  function toU(ms) {
    if (ms <= s0) return 0;
    if (ms >= s1) return 1;
    for (const seg of segs) {
      if (ms <= seg.ms1) {
        const frac = seg.ms1 > seg.ms0 ? (ms - seg.ms0) / (seg.ms1 - seg.ms0) : 0;
        return seg.u0 + frac * (seg.u1 - seg.u0);
      }
    }
    return 1;
  }

  function uToMs(uv) {
    if (uv <= 0) return s0;
    if (uv >= 1) return s1;
    for (const seg of segs) {
      if (uv <= seg.u1) {
        const frac = seg.u1 > seg.u0 ? (uv - seg.u0) / (seg.u1 - seg.u0) : 0;
        return seg.ms0 + frac * (seg.ms1 - seg.ms0);
      }
    }
    return s1;
  }

  return { s0, s1, totalMs, toU, uToMs };
}

function packLanes(items) {
  // Greedy interval packing so overlapping LLM calls or parallel tool calls stack into sub-rows.
  const sorted = [...items].sort((a, b) => a.start_ms - b.start_ms || b.duration_ms - a.duration_ms);
  const laneEnds = [];
  for (const it of sorted) {
    let placed = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] <= it.start_ms) { placed = i; break; }
    }
    if (placed === -1) { placed = laneEnds.length; laneEnds.push(it.end_ms); }
    else laneEnds[placed] = it.end_ms;
    it._lane = placed;
  }
  return Math.max(1, laneEnds.length);
}

function assignVisualCoords() {
  const tm = state.timeModel;
  const pk = state.packed;
  if (!tm || !pk) return;
  for (const ev of pk.allEvents) {
    ev._u1 = tm.toU(ev.start_ms);
    ev._u2 = tm.toU(ev.end_ms ?? ev.start_ms);
  }
  for (const bb of pk.batchBoxes) {
    bb._u1 = tm.toU(bb.start_ms);
    bb._u2 = tm.toU(bb.end_ms ?? bb.start_ms);
  }
  for (const t of state.session.turns) {
    if (t.start_ms != null && t.end_ms != null) {
      t._u1 = tm.toU(t.start_ms);
      t._u2 = tm.toU(t.end_ms);
    }
  }
}

function applyTimestampMode(baseSess, mode) {
  if (!baseSess) return null;
  const isStart = mode === "start";
  let minMs = Infinity;
  let maxMs = -Infinity;

  const turns = (baseSess.turns || []).map((t) => {
    let tStart = Infinity;
    let tEnd = -Infinity;

    const llm_calls = (t.llm_calls || []).map((c) => {
      // Backend stores raw parsed `timestamp` in `c.end_ms` (end mode default).
      const tsMs = c.end_ms;
      const dur = Math.max(0, Number(c.duration_ms) || 0);
      const start_ms = tsMs == null ? null : (isStart ? tsMs : tsMs - dur);
      const end_ms = tsMs == null ? null : (isStart ? tsMs + dur : tsMs);
      if (start_ms != null && end_ms != null) {
        tStart = Math.min(tStart, start_ms);
        tEnd = Math.max(tEnd, end_ms);
      }
      return { ...c, start_ms, end_ms };
    });

    const tool_batches = (t.tool_batches || []).map((b) => {
      const tsMs = b.end_ms;
      const dur = Math.max(0, Number(b.duration_ms) || 0);
      const start_ms = tsMs == null ? null : (isStart ? tsMs : tsMs - dur);
      const end_ms = tsMs == null ? null : (isStart ? tsMs + dur : tsMs);
      if (start_ms != null && end_ms != null) {
        tStart = Math.min(tStart, start_ms);
        tEnd = Math.max(tEnd, end_ms);
      }
      return { ...b, start_ms, end_ms };
    });

    if (tStart < Infinity) {
      minMs = Math.min(minMs, tStart);
      maxMs = Math.max(maxMs, tEnd);
    }
    return {
      ...t,
      start_ms: tStart === Infinity ? null : tStart,
      end_ms: tEnd === -Infinity ? null : tEnd,
      llm_calls,
      tool_batches,
    };
  });

  const user_gaps = [];
  let prevEnd = null;
  for (const t of turns) {
    if (prevEnd != null && t.start_ms != null && t.start_ms > prevEnd) {
      user_gaps.push({
        before_turn: t.turn_idx,
        start_ms: prevEnd,
        end_ms: t.start_ms,
        duration_ms: t.start_ms - prevEnd,
      });
    }
    if (t.end_ms != null) {
      prevEnd = prevEnd != null ? Math.max(prevEnd, t.end_ms) : t.end_ms;
    }
  }

  return {
    ...baseSess,
    start_ms: minMs === Infinity ? null : minMs,
    end_ms: maxMs === -Infinity ? null : maxMs,
    wall_ms: minMs === Infinity ? 0 : Math.max(0, maxMs - minMs),
    turns,
    user_gaps,
  };
}

function findMatchingEvent(prevEv, pk) {
  if (!prevEv || !pk) return null;
  if (prevEv._type === "llm") {
    return pk.llmEvents.find((e) => e.turn_idx === prevEv.turn_idx && e.idx === prevEv.idx) || null;
  }
  if (prevEv._type === "user") {
    return pk.userMarkers.find((e) => e.turn_idx === prevEv.turn_idx && e.llm_idx === prevEv.llm_idx) || null;
  }
  if (prevEv._type === "tool") {
    return pk.toolEvents.find((e) => e.turn_idx === prevEv.turn_idx && e.batch?.idx === prevEv.batch?.idx && e.fc_idx === prevEv.fc_idx) || null;
  }
  if (prevEv._type === "idle") {
    return pk.idleEvents.find((e) => e.before_turn === prevEv.before_turn) || null;
  }
  return null;
}

function setTimestampMode(mode) {
  if (mode !== "end" && mode !== "start") return;
  if (state.tsMode === mode) return;
  state.tsMode = mode;
  document.querySelectorAll("#tsModeToggle button").forEach((btn) => {
    const active = btn.dataset.tsMode === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  if (!state.baseSession) return;
  const prevEv = state.selectedEvent;
  if (state.tourOverlay) {
    state.tourOverlay = null;
    updateTourFocusClass();
  }
  state.session = applyTimestampMode(state.baseSession, state.tsMode);
  prepareTimelineData(state.session);
  renderHeader();
  state.selectedEvent = findMatchingEvent(prevEv, state.packed);
  renderMinimap();
  renderTimeline();
  if (state.selectedCategories.size > 0) {
    applyCategorySelection(false);
  } else if (state.selectedEvent) {
    renderInspector(state.selectedEvent, state.session.start_ms);
    if (state.rightPane === "json") renderInlineConvoJson();
  } else if (prevEv) {
    $("evFocusBtn").style.display = "none";
    $("evJsonBtn").style.display = "none";
    $("evJsonCopyBtn").style.display = "none";
    $("evJsonScopeBtn").style.display = "none";
    $("evCompactMetaLbl").style.display = "none";
    $("inspectorDetail").innerHTML = `<span style="color:var(--muted)">Select a timeline bar to inspect it.</span>`;
    if (state.rightPane === "json") renderInlineConvoJson();
  }
}

function prepareTimelineData(sess) {
  if (!sess || sess.start_ms == null) {
    state.packed = null;
    state.timeModel = null;
    state.timelineEvents = [];
    updateLegendCounts();
    return;
  }
  const llmEvents = [], toolEvents = [], userMarkers = [], batchBoxes = [], idleEvents = [];
  let eid = 0;
  const eventById = new Map();
  const reg = (ev) => {
    ev._id = `ev_${eid++}`;
    ev._cat = eventCategory(ev);
    eventById.set(ev._id, ev);
    return ev;
  };

  for (const g of sess.user_gaps) {
    idleEvents.push(reg({ _type: "idle", ...g }));
  }
  for (const t of sess.turns) {
    for (const c of t.llm_calls) {
      if (c.start_ms == null) continue;
      llmEvents.push(reg({ ...c, _type: "llm", turn_idx: t.turn_idx, end_ms: c.end_ms ?? c.start_ms }));
      if (c.initiator_type === "user") {
        userMarkers.push(reg({
          _type: "user", turn_idx: t.turn_idx, llm_idx: c.idx, start_ms: c.start_ms, end_ms: c.start_ms,
          duration_ms: 0, user_msg_tokens: t.user_msg_tokens, message_id: c.message_id,
          timestamp: c.timestamp, model: c.model,
        }));
      }
    }
    for (const b of t.tool_batches) {
      if (b.start_ms == null) continue;
      const bStart = b.start_ms, bEnd = b.end_ms ?? bStart;
      const children = b.function_calls.map((fc, i) => reg({
        _type: "tool", turn_idx: t.turn_idx, batch: b, fc_idx: i,
        name: fc.name, status: fc.status, duration_ms: fc.duration_ms,
        start_ms: bStart,
        end_ms: bEnd > bStart ? Math.min(bEnd, bStart + Math.max(fc.duration_ms, 1)) : bStart + Math.max(fc.duration_ms, 1),
        request_id: b.request_id, timestamp: b.timestamp,
      }));
      toolEvents.push(...children);
      batchBoxes.push({ batch: b, children, start_ms: bStart, end_ms: bEnd });
    }
  }

  const llmLanes = packLanes(llmEvents);
  const toolLanes = packLanes(toolEvents);
  const allEvents = [...idleEvents, ...userMarkers, ...llmEvents, ...toolEvents];
  state.packed = { llmEvents, toolEvents, userMarkers, batchBoxes, idleEvents, allEvents, eventById, llmLanes, toolLanes };
  state.timelineEvents = allEvents;
  state.timeModel = buildTimeModel(sess);
  assignVisualCoords();
  updateLegendCounts();
}

function setViewport(v0, v1) {
  let span = clamp(v1 - v0, MIN_SPAN, 1);
  let s = clamp(v0, 0, 1 - span);
  state.viewStart = s;
  state.viewEnd = s + span;
  const zoomFactor = 1 / span;
  $("zoomLabel").textContent = zoomFactor < 10 ? `${zoomFactor.toFixed(1)}×` : `${Math.round(zoomFactor)}×`;
  renderTimeline();
  updateMinimapViewport();
}

function zoomAround(uCenter, factor) {
  const span = state.viewEnd - state.viewStart;
  const nextSpan = clamp(span * factor, MIN_SPAN, 1);
  const frac = span > 0 ? (uCenter - state.viewStart) / span : 0.5;
  setViewport(uCenter - frac * nextSpan, uCenter + (1 - frac) * nextSpan);
}

function focusRange(u1, u2, padRatio = 0.14) {
  const rawSpan = Math.max(u2 - u1, MIN_SPAN * 2);
  const pad = rawSpan * padRatio;
  setViewport(u1 - pad, u2 + pad);
}

function focusEvent(ev) {
  if (!ev || !state.timeModel) return;
  const u1 = ev._u1 ?? state.timeModel.toU(ev.start_ms);
  const u2 = ev._u2 ?? state.timeModel.toU(ev.end_ms ?? ev.start_ms);
  const evSpan = Math.max(0, u2 - u1);
  // Frame the event at ~18% of the viewport width so even 10ms tool calls become immediately legible.
  const targetSpan = evSpan > 0
    ? clamp(Math.max(evSpan * 5.5, MIN_SPAN * 4), MIN_SPAN, 1)
    : clamp(0.04, MIN_SPAN, 1);
  const mid = (u1 + u2) / 2;
  setViewport(mid - targetSpan / 2, mid + targetSpan / 2);
}

function fmtRulerTime(ms, spanMs) {
  if (spanMs < 5000) return `+${(ms / 1000).toFixed(3)}s`;
  if (spanMs < 60000) return `+${(ms / 1000).toFixed(1)}s`;
  return `+${fmtDur(ms)}`;
}

function renderMinimap() {
  const wrap = $("minimapWrap");
  const pk = state.packed;
  if (!pk || !state.session) { wrap.innerHTML = ""; return; }
  const W = Math.max(wrap.clientWidth, 400);
  const H = 38;
  const innerW = Math.max(100, W - TL_LEFT - TL_RIGHT);
  const toX = (u) => TL_LEFT + u * innerW;

  let svg = `<svg width="${W}" height="${H}" style="display:block">`;
  svg += `<rect x="0" y="0" width="${TL_LEFT}" height="${H}" fill="#0e1118"/>`;
  svg += `<text x="10" y="23" fill="var(--muted)" font-size="10" font-weight="600">OVERVIEW</text>`;
  svg += `<line x1="${TL_LEFT}" y1="0" x2="${TL_LEFT}" y2="${H}" stroke="var(--border)"/>`;

  for (const t of state.session.turns) {
    if (t._u1 == null) continue;
    const x1 = toX(t._u1), x2 = toX(t._u2);
    svg += `<rect x="${x1}" y="2" width="${Math.max(1, x2 - x1)}" height="${H - 4}" fill="${t.turn_idx % 2 === 0 ? "rgba(255,255,255,0.03)" : "rgba(91,156,246,0.05)"}"/>`;
  }
  const mmTourHl = state.selectedCategories.size === 0 ? state.tourOverlay : null;
  if (mmTourHl?.highlightTurns?.length) {
    for (const ht of mmTourHl.highlightTurns) {
      const t = state.session.turns[ht.turnIdx];
      if (!t || t._u1 == null) continue;
      const x1 = toX(t._u1), x2 = toX(t._u2);
      svg += `<rect x="${x1}" y="2" width="${Math.max(2, x2 - x1)}" height="${H - 4}" fill="${esc(ht.color)}" fill-opacity="0.16" stroke="${esc(ht.color)}" stroke-opacity="0.55" stroke-width="1"/>`;
    }
  }
  for (const c of pk.llmEvents) {
    const x1 = toX(c._u1), w = Math.max(1.5, toX(c._u2) - x1);
    const fill = c._cat === "failed" ? "var(--err)" : c._cat === "cancelled" ? "var(--cancel)" : "var(--llm-user)";
    svg += `<rect x="${x1}" y="9" width="${w}" height="6" fill="${fill}" opacity="0.8"/>`;
  }
  for (const tc of pk.toolEvents) {
    const x1 = toX(tc._u1), w = Math.max(1.5, toX(tc._u2) - x1);
    const fill = tc._cat === "failed" ? "var(--err)" : tc._cat === "tool_ok" ? "var(--tool-ok)" : "var(--gray)";
    svg += `<rect x="${x1}" y="20" width="${w}" height="6" fill="${fill}" opacity="0.85"/>`;
  }
  // High-contrast vertical pins for errors and currently matched/selected events so they pop out instantly.
  for (const ev of pk.allEvents) {
    if (ev._cat === "failed") {
      const x = toX((ev._u1 + ev._u2) / 2);
      svg += `<line x1="${x}" y1="2" x2="${x}" y2="${H - 2}" stroke="#ef4444" stroke-width="1.6" opacity="0.9"/>`;
    }
  }
  const mmPinned = new Set();
  const matched = state.selectedCategories.size ? getSelectedCategoryEvents() : (state.selectedEvent ? [state.selectedEvent] : []);
  for (const ev of matched) mmPinned.add(ev);
  if (mmTourHl?.highlightEventIds?.size) {
    for (const ev of pk.allEvents) {
      if (mmTourHl.highlightEventIds.has(ev._id)) mmPinned.add(ev);
    }
  }
  for (const ev of mmPinned) {
    const x = toX((ev._u1 + ev._u2) / 2);
    svg += `<line x1="${x}" y1="1" x2="${x}" y2="${H - 1}" stroke="#facc15" stroke-width="2"/>`;
  }

  // Viewport lens overlay (updated dynamically without re-rendering minimap bars).
  svg += `<rect id="mmShadeL" x="${TL_LEFT}" y="0" width="0" height="${H}" fill="rgba(0,0,0,0.52)" pointer-events="none"/>`;
  svg += `<rect id="mmShadeR" x="${TL_LEFT}" y="0" width="0" height="${H}" fill="rgba(0,0,0,0.52)" pointer-events="none"/>`;
  svg += `<rect id="mmView" x="${TL_LEFT}" y="1" width="${innerW}" height="${H - 2}" fill="rgba(91,156,246,0.14)" stroke="var(--accent)" stroke-width="1.5" rx="2" pointer-events="none"/>`;
  svg += `<rect id="mmBrush" x="0" y="0" width="0" height="${H}" fill="rgba(250,204,21,0.18)" stroke="#facc15" stroke-width="1" style="display:none" pointer-events="none"/>`;
  svg += `</svg>`;
  wrap.innerHTML = svg;
  updateMinimapViewport();
}

function updateMinimapViewport() {
  const wrap = $("minimapWrap");
  const viewRect = $("mmView");
  if (!viewRect) return;
  const W = Math.max(wrap.clientWidth, 400);
  const innerW = Math.max(100, W - TL_LEFT - TL_RIGHT);
  const x1 = TL_LEFT + state.viewStart * innerW;
  const x2 = TL_LEFT + state.viewEnd * innerW;
  const w = Math.max(6, x2 - x1);
  viewRect.setAttribute("x", x1);
  viewRect.setAttribute("width", w);
  $("mmShadeL").setAttribute("width", Math.max(0, x1 - TL_LEFT));
  $("mmShadeR").setAttribute("x", x1 + w);
  $("mmShadeR").setAttribute("width", Math.max(0, TL_LEFT + innerW - (x1 + w)));
}

function truncateAnnoText(str, maxChars) {
  const s = String(str ?? "");
  return s.length > maxChars ? s.slice(0, Math.max(1, maxChars - 1)) + "…" : s;
}

function layoutAnnotationRail(items, minX, maxX) {
  if (!items.length) return { placed: [], numRows: 0 };
  const GAP = 10;
  const availW = Math.max(110, maxX - minX);
  const sized = items.map((a) => {
    const badgeW = a.badge ? Math.max(22, a.badge.length * 7.8 + 12) + 8 : 0;
    const label = truncateAnnoText(a.label, 30);
    const sub = a.sub ? truncateAnnoText(a.sub, 34) : "";
    const textW = Math.max(label.length * 8.4, sub.length * 7.2);
    const boxW = Math.min(availW, clamp(Math.ceil(textW + badgeW + 22), 110, 310));
    const boxH = sub ? 46 : 30;
    return { ...a, label, sub, badgeW, boxW, boxH, x: 0, row: 0 };
  }).sort((a, b) => a.anchorX - b.anchorX);

  // Try single-row packing first with left-to-right and right-to-left relaxation.
  for (const it of sized) {
    it.x = clamp(it.anchorX - it.boxW / 2, minX, maxX - it.boxW);
    it.row = 0;
  }
  for (let i = 1; i < sized.length; i++) {
    const prev = sized[i - 1];
    if (sized[i].x < prev.x + prev.boxW + GAP) {
      sized[i].x = prev.x + prev.boxW + GAP;
    }
  }
  if (sized[sized.length - 1].x + sized[sized.length - 1].boxW > maxX) {
    sized[sized.length - 1].x = maxX - sized[sized.length - 1].boxW;
    for (let i = sized.length - 2; i >= 0; i--) {
      const next = sized[i + 1];
      if (sized[i].x + sized[i].boxW + GAP > next.x) {
        sized[i].x = next.x - sized[i].boxW - GAP;
      }
    }
  }
  if (sized[0].x >= minX) {
    return { placed: sized, numRows: 1 };
  }

  // Multi-row greedy fallback when annotations exceed single-row width.
  const rowEnds = [];
  for (const it of sized) {
    const desired = clamp(it.anchorX - it.boxW / 2, minX, maxX - it.boxW);
    let placedRow = -1;
    for (let r = 0; r < rowEnds.length; r++) {
      if (rowEnds[r] + GAP <= desired) { placedRow = r; break; }
    }
    if (placedRow === -1) {
      placedRow = rowEnds.length;
      rowEnds.push(desired + it.boxW);
    } else {
      rowEnds[placedRow] = desired + it.boxW;
    }
    it.row = placedRow;
    it.x = desired;
  }
  // Ensure no overlap within any multi-row lane.
  for (let r = 0; r < rowEnds.length; r++) {
    const lane = sized.filter((it) => it.row === r).sort((a, b) => a.x - b.x);
    for (let i = 1; i < lane.length; i++) {
      if (lane[i].x < lane[i - 1].x + lane[i - 1].boxW + GAP) {
        lane[i].x = lane[i - 1].x + lane[i - 1].boxW + GAP;
      }
    }
    if (lane.length && lane[lane.length - 1].x + lane[lane.length - 1].boxW > maxX) {
      lane[lane.length - 1].x = maxX - lane[lane.length - 1].boxW;
      for (let i = lane.length - 2; i >= 0; i--) {
        if (lane[i].x + lane[i].boxW + GAP > lane[i + 1].x) {
          lane[i].x = Math.max(minX, lane[i + 1].x - lane[i].boxW - GAP);
        }
      }
    }
  }
  return { placed: sized, numRows: Math.max(1, rowEnds.length) };
}

function renderTimeline() {
  const s = state.session;
  const pk = state.packed;
  const tm = state.timeModel;
  const wrap = $("timelineWrap");
  if (!s || !pk || !tm) {
    wrap.innerHTML = `<div class="empty">No timestamped events in this session.</div>`;
    return;
  }

  const W = Math.max(wrap.clientWidth, 460);
  const innerW = Math.max(120, W - TL_LEFT - TL_RIGHT);
  const v0 = state.viewStart, v1 = state.viewEnd, vSpan = Math.max(MIN_SPAN, v1 - v0);
  const uToX = (u) => TL_LEFT + ((u - v0) / vSpan) * innerW;

  const tourOv = state.tourOverlay;
  const tourHl = state.selectedCategories.size === 0 ? tourOv : null;
  const isDim = (ev) => !!(tourHl && tourHl.dimOthers && !tourHl.highlightEventIds.has(ev._id));
  const annoColorByEid = new Map();
  const topRaw = [], botRaw = [];
  if (tourOv?.annotations?.length) {
    for (const a of tourOv.annotations) {
      let targetU1 = null, targetU2 = null;
      if (a.kind === "event" && a.ev) {
        targetU1 = a.ev._u1;
        targetU2 = a.ev._u2 ?? a.ev._u1;
        if (a.color) annoColorByEid.set(a.ev._id, a.color);
      } else if (a.kind === "batch" && a.batchBox) {
        targetU1 = a.batchBox._u1;
        targetU2 = a.batchBox._u2 ?? a.batchBox._u1;
        for (const ch of a.batchBox.children || []) {
          if (a.color && !annoColorByEid.has(ch._id)) annoColorByEid.set(ch._id, a.color);
        }
      } else if (a.kind === "turn" && a.turn) {
        targetU1 = a.turn._u1;
        targetU2 = a.turn._u2 ?? a.turn._u1;
      }
      if (targetU1 == null || targetU2 < v0 || targetU1 > v1) continue;
      const visU1 = Math.max(v0, targetU1);
      const visU2 = Math.min(v1, targetU2);
      const anchorX = clamp(uToX((visU1 + visU2) / 2), TL_LEFT + 8, TL_LEFT + innerW - 8);
      const desc = { ...a, anchorX };
      if (a.rail === "bottom") botRaw.push(desc);
      else topRaw.push(desc);
    }
  }
  const railMinX = TL_LEFT + 6, railMaxX = TL_LEFT + innerW - 6;
  const topLayout = layoutAnnotationRail(topRaw, railMinX, railMaxX);
  const botLayout = layoutAnnotationRail(botRaw, railMinX, railMaxX);

  const RULER_H = 22, TURN_H = 18;
  const ANNO_ROW_STRIDE = 54;
  const annoTopH = topLayout.numRows > 0 ? topLayout.numRows * ANNO_ROW_STRIDE + 10 : 0;
  const annoBotH = botLayout.numRows > 0 ? botLayout.numRows * ANNO_ROW_STRIDE + 14 : 0;
  const TOP = RULER_H + TURN_H + 6 + annoTopH, ROW_H = 24, ROW_GAP = 5, SEC_GAP = 14;
  const userY = TOP;
  const userH = ROW_H + 6;
  const llmY = userY + userH + SEC_GAP;
  const llmH = pk.llmLanes * (ROW_H + ROW_GAP);
  const toolY = llmY + llmH + SEC_GAP;
  const toolH = pk.toolLanes * (ROW_H + ROW_GAP);
  const totalH = toolY + toolH + 22 + annoBotH;

  const turnHlMap = new Map();
  if (tourHl?.highlightTurns?.length) {
    for (const ht of tourHl.highlightTurns) turnHlMap.set(ht.turnIdx, ht.color);
  }
  const batchHlMap = new Map();
  if (tourHl?.highlightBatches?.length) {
    for (const hb of tourHl.highlightBatches) batchHlMap.set(hb.requestId, hb.color);
  }

  let svg = `<svg class="timeline" width="${W}" height="${totalH}" xmlns="http://www.w3.org/2000/svg">`;
  svg += `<defs>
    <clipPath id="tlClip"><rect x="${TL_LEFT}" y="0" width="${innerW}" height="${totalH}"/></clipPath>
    <pattern id="idlePat" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="8" height="8" fill="rgba(217,119,6,0.12)"/><line x1="0" y1="0" x2="0" y2="8" stroke="rgba(217,119,6,0.35)" stroke-width="2"/>
    </pattern>
  </defs>`;

  // Top time ruler + vertical gridlines.
  const dimChrome = !!(tourHl && tourHl.dimOthers);
  svg += `<rect x="0" y="0" width="${W}" height="${RULER_H}" fill="${dimChrome ? "#0b0f18" : "#111520"}"/>`;
  svg += `<line x1="0" y1="${RULER_H}" x2="${W}" y2="${RULER_H}" stroke="var(--border)"/>`;
  const visMs0 = tm.uToMs(v0), visMs1 = tm.uToMs(v1), visSpanMs = Math.max(1, visMs1 - visMs0);
  const tickCount = Math.max(4, Math.min(12, Math.floor(innerW / 95)));
  for (let i = 0; i <= tickCount; i++) {
    const u = v0 + (i / tickCount) * vSpan;
    const x = TL_LEFT + (i / tickCount) * innerW;
    const relMs = tm.uToMs(u) - tm.s0;
    svg += `<line x1="${x}" y1="${RULER_H - 4}" x2="${x}" y2="${totalH}" stroke="rgba(255,255,255,0.045)"/>`;
    if (i < tickCount) {
      svg += `<text x="${x + 3}" y="14" fill="#7c8aa6" font-size="10" class="mono"${dimChrome ? ` opacity="0.42"` : ""}>${esc(fmtRulerTime(relMs, visSpanMs))}</text>`;
    }
  }

  // Clipped viewport content (only render visible turns/events).
  svg += `<g clip-path="url(#tlClip)">`;

  for (const t of s.turns) {
    if (t._u1 == null || t._u2 < v0 || t._u1 > v1) continue;
    const x1 = uToX(t._u1), x2 = uToX(t._u2);
    const cx1 = Math.max(TL_LEFT, x1), cx2 = Math.min(TL_LEFT + innerW, x2);
    const w = Math.max(2, cx2 - cx1);
    const tHlColor = turnHlMap.get(t.turn_idx);
    const fill = t.turn_idx % 2 === 0 ? "rgba(255,255,255,0.025)" : "rgba(91,156,246,0.035)";
    svg += `<rect x="${cx1}" y="${RULER_H}" width="${w}" height="${totalH - RULER_H}" fill="${fill}"/>`;
    if (tHlColor) {
      svg += `<rect x="${cx1}" y="${RULER_H}" width="${w}" height="${totalH - RULER_H}" fill="${esc(tHlColor)}" fill-opacity="0.06" stroke="${esc(tHlColor)}" stroke-opacity="0.45" stroke-width="1" pointer-events="none"/>`;
      svg += `<rect x="${cx1}" y="${RULER_H}" width="${w}" height="3" fill="${esc(tHlColor)}" pointer-events="none"/>`;
    }
    if (x1 >= TL_LEFT) svg += `<line x1="${x1}" y1="${RULER_H}" x2="${x1}" y2="${totalH}" stroke="rgba(255,255,255,0.09)" stroke-dasharray="2 3"/>`;
    if (w > 28) {
      svg += `<text class="turn-hdr" data-tidx="${t.turn_idx}" x="${cx1 + 4}" y="${RULER_H + 14}" fill="${tHlColor ? "#e2e8f0" : "#9aa6bf"}" font-size="10.5" font-weight="600"${!tHlColor && dimChrome ? ` opacity="0.36"` : ""}>Turn ${t.turn_idx + 1} · ${fmtDur(t.end_ms - t.start_ms)}</text>`;
    }
  }

  // Track geometry of highlighted events so we can draw crisp halos above all bars.
  const haloShapes = [];
  const pushHalo = (ev, x, y, w, h, rx) => {
    if (!tourHl || !tourHl.highlightEventIds.has(ev._id)) return;
    const isPrim = !!tourHl.primaryEventIds?.has(ev._id);
    const color = annoColorByEid.get(ev._id) || "#facc15";
    haloShapes.push({ x, y, w, h, rx, color, isPrim });
  };

  // User-idle spans.
  for (const g of pk.idleEvents) {
    if (g._u2 < v0 || g._u1 > v1) continue;
    const x1 = uToX(g._u1), x2 = uToX(g._u2);
    const w = Math.max(4, x2 - x1);
    const dimCls = isDim(g) ? " tour-dimmed" : "";
    svg += `<rect class="ev-rect${dimCls}" data-eid="${g._id}" data-cat="${g._cat}" x="${x1}" y="${userY + 2}" width="${w}" height="${ROW_H - 2}" rx="4" fill="url(#idlePat)" stroke="var(--idle)" stroke-width="1" stroke-dasharray="4 2"/>`;
    const visL = Math.max(TL_LEFT, x1), visR = Math.min(TL_LEFT + innerW, x1 + w);
    if (visR - visL > 56) {
      svg += `<text class="${dimCls.trim()}" x="${(visL + visR) / 2}" y="${userY + 16}" text-anchor="middle" fill="#fcd34d" font-size="10.5" pointer-events="none">User ${fmtDur(g.duration_ms)}</text>`;
    }
    pushHalo(g, x1, userY + 2, w, ROW_H - 2, 4);
  }

  // User turn-initiating pins.
  for (const u of pk.userMarkers) {
    if (u._u1 < v0 - 0.01 || u._u1 > v1 + 0.01) continue;
    const x = uToX(u._u1);
    const dimCls = isDim(u) ? " tour-dimmed" : "";
    svg += `<line class="${dimCls.trim()}" x1="${x}" y1="${userY + ROW_H}" x2="${x}" y2="${llmY}" stroke="var(--user)" stroke-opacity="0.5" stroke-width="1"/>`;
    svg += `<rect class="ev-rect${dimCls}" data-eid="${u._id}" data-cat="${u._cat}" x="${x - 5}" y="${userY + 3}" width="10" height="${ROW_H - 4}" rx="3" fill="var(--user)"/>`;
    pushHalo(u, x - 5, userY + 3, 10, ROW_H - 4, 3);
  }

  // LLM call bars.
  for (const c of pk.llmEvents) {
    if (c._u2 < v0 || c._u1 > v1) continue;
    const x1 = uToX(c._u1), x2 = uToX(c._u2);
    const w = Math.max(5, x2 - x1);
    const y = llmY + c._lane * (ROW_H + ROW_GAP);
    const fill = c._cat === "failed" ? "var(--err)" : c._cat === "cancelled" ? "var(--cancel)"
      : c.initiator_type === "user" ? "var(--llm-user)" : "var(--llm-agent)";
    const cachePct = c.tokens?.cached_pct ?? 0;
    const dimCls = isDim(c) ? " tour-dimmed" : "";
    svg += `<rect class="ev-rect${dimCls}" data-eid="${c._id}" data-cat="${c._cat}" data-mid="${esc(c.message_id || "")}" x="${x1}" y="${y}" width="${w}" height="${ROW_H}" rx="4" fill="${fill}"/>`;
    if (cachePct > 0 && w > 8) {
      svg += `<rect class="${dimCls.trim()}" x="${x1}" y="${y + ROW_H - 3}" width="${Math.max(2, w * Math.min(100, cachePct) / 100)}" height="3" rx="1" fill="rgba(255,255,255,0.45)" pointer-events="none"/>`;
    }
    const visL = Math.max(TL_LEFT, x1), visW = Math.min(TL_LEFT + innerW, x1 + w) - visL;
    if (visW > 46) {
      const lbl = `${c.model} · ${fmtDur(c.duration_ms)}`;
      svg += `<text class="${dimCls.trim()}" x="${visL + 5}" y="${y + 15}" fill="#fff" font-size="10.5" pointer-events="none">${esc(lbl.slice(0, Math.floor(visW / 6.2)))}</text>`;
    }
    pushHalo(c, x1, y, w, ROW_H, 4);
  }

  // Tool batch envelopes.
  for (const bb of pk.batchBoxes) {
    if (bb.children.length < 2 || bb._u2 < v0 || bb._u1 > v1) continue;
    const x1 = uToX(bb._u1) - 2, x2 = uToX(bb._u2) + 2;
    const minL = Math.min(...bb.children.map((c) => c._lane));
    const maxL = Math.max(...bb.children.map((c) => c._lane));
    const y1 = toolY + minL * (ROW_H + ROW_GAP) - 2;
    const h = (maxL - minL + 1) * (ROW_H + ROW_GAP) - ROW_GAP + 4;
    const bw = Math.max(8, x2 - x1);
    const bHlColor = batchHlMap.get(bb.batch?.request_id);
    if (bHlColor) {
      svg += `<rect class="tour-pulse" x="${x1 - 3}" y="${y1 - 3}" width="${bw + 6}" height="${h + 6}" rx="7" fill="none" stroke="${esc(bHlColor)}" stroke-width="2.5" stroke-opacity="0.65"/>`;
      svg += `<rect x="${x1}" y="${y1}" width="${bw}" height="${h}" rx="5" fill="${esc(bHlColor)}" fill-opacity="0.14" stroke="${esc(bHlColor)}" stroke-width="2" stroke-dasharray="4 2" pointer-events="none"/>`;
    } else {
      svg += `<rect${dimChrome ? ` class="tour-dimmed"` : ""} x="${x1}" y="${y1}" width="${bw}" height="${h}" rx="5" fill="rgba(16,185,129,0.06)" stroke="rgba(16,185,129,0.35)" stroke-dasharray="3 2" pointer-events="none"/>`;
    }
  }

  // Individual tool call bars.
  for (const tc of pk.toolEvents) {
    if (tc._u2 < v0 || tc._u1 > v1) continue;
    const x1 = uToX(tc._u1), x2 = uToX(tc._u2);
    const w = Math.max(5, x2 - x1);
    const y = toolY + tc._lane * (ROW_H + ROW_GAP);
    const fill = tc.status === 1 ? "var(--tool-ok)" : tc.status === 2 ? "var(--err)" : "var(--gray)";
    const dimCls = isDim(tc) ? " tour-dimmed" : "";
    svg += `<rect class="ev-rect${dimCls}" data-eid="${tc._id}" data-cat="${tc._cat}" data-rid="${esc(tc.request_id || "")}" x="${x1}" y="${y}" width="${w}" height="${ROW_H}" rx="4" fill="${fill}"/>`;
    const visL = Math.max(TL_LEFT, x1), visW = Math.min(TL_LEFT + innerW, x1 + w) - visL;
    if (visW > 42) {
      const lbl = `${tc.name} · ${fmtDur(tc.duration_ms)}`;
      svg += `<text class="${dimCls.trim()}" x="${visL + 5}" y="${y + 15}" fill="#05130d" font-weight="600" font-size="10.5" pointer-events="none">${esc(lbl.slice(0, Math.floor(visW / 6.2)))}</text>`;
    }
    pushHalo(tc, x1, y, w, ROW_H, 4);
  }

  // Highlighted event halos & soft pulse rings.
  for (const hs of haloShapes) {
    if (hs.isPrim) {
      svg += `<rect class="tour-pulse" x="${hs.x - 4}" y="${hs.y - 4}" width="${hs.w + 8}" height="${hs.h + 8}" rx="${hs.rx + 3}" fill="none" stroke="${esc(hs.color)}" stroke-width="3" stroke-opacity="0.65"/>`;
    }
    svg += `<rect class="tour-halo" x="${hs.x - 2}" y="${hs.y - 2}" width="${hs.w + 4}" height="${hs.h + 4}" rx="${hs.rx + 1.5}" fill="none" stroke="${esc(hs.color)}" stroke-width="2"/>`;
  }

  // Tour callout annotations with leader lines.
  const resolveTargetY = (a, side) => {
    if (a.kind === "turn") return RULER_H + TURN_H + 1;
    if (a.kind === "event" && a.ev) {
      const ev = a.ev;
      if (ev._type === "idle") return side === "top" ? userY + 2 : userY + ROW_H;
      if (ev._type === "user") return side === "top" ? userY + 3 : userY + ROW_H - 1;
      if (ev._type === "llm") {
        const y = llmY + ev._lane * (ROW_H + ROW_GAP);
        return side === "top" ? y : y + ROW_H;
      }
      if (ev._type === "tool") {
        const y = toolY + ev._lane * (ROW_H + ROW_GAP);
        return side === "top" ? y : y + ROW_H;
      }
    }
    if (a.kind === "batch" && a.batchBox) {
      const lanes = (a.batchBox.children || []).map((c) => c._lane);
      const minL = lanes.length ? Math.min(...lanes) : 0;
      const maxL = lanes.length ? Math.max(...lanes) : 0;
      return side === "top"
        ? toolY + minL * (ROW_H + ROW_GAP) - 2
        : toolY + maxL * (ROW_H + ROW_GAP) + ROW_H + 2;
    }
    return side === "top" ? userY : toolY + toolH;
  };

  const drawAnno = (a, boxY, side) => {
    const targetY = resolveTargetY(a, side);
    const leaderStartX = clamp(a.anchorX, a.x + 10, a.x + a.boxW - 10);
    const leaderStartY = side === "top" ? boxY + a.boxH : boxY;
    const c = esc(a.color || "#5b9cf6");
    svg += `<line x1="${leaderStartX}" y1="${leaderStartY}" x2="${a.anchorX}" y2="${targetY}" stroke="${c}" stroke-width="1.8" stroke-opacity="0.85" stroke-dasharray="3 2" pointer-events="none"/>`;
    svg += `<circle cx="${a.anchorX}" cy="${targetY}" r="4" fill="${c}" stroke="#0c0e14" stroke-width="1.5" pointer-events="none"/>`;
    svg += `<g class="tour-anno" data-anno-eid="${esc(a.clickEv?._id || "")}">`;
    svg += `<rect class="tour-anno-box" x="${a.x}" y="${boxY}" width="${a.boxW}" height="${a.boxH}" rx="7" fill="#131826" stroke="${c}" stroke-width="1.6"/>`;
    let textX = a.x + 10;
    if (a.badge) {
      const bw = Math.max(22, a.badge.length * 7.8 + 12);
      const by = boxY + Math.round((a.boxH - 22) / 2);
      svg += `<rect x="${a.x + 8}" y="${by}" width="${bw}" height="22" rx="11" fill="${c}"/>`;
      svg += `<text x="${a.x + 8 + bw / 2}" y="${by + 15}" text-anchor="middle" fill="#09111f" font-size="11.5" font-weight="700">${esc(a.badge)}</text>`;
      textX = a.x + 8 + bw + 8;
    }
    if (a.sub) {
      svg += `<text x="${textX}" y="${boxY + 18}" fill="#f8fafc" font-size="13.5" font-weight="600">${esc(a.label)}</text>`;
      svg += `<text x="${textX}" y="${boxY + 36}" fill="#cbd5e1" font-size="12">${esc(a.sub)}</text>`;
    } else {
      svg += `<text x="${textX}" y="${boxY + 19.5}" fill="#f8fafc" font-size="13.5" font-weight="600">${esc(a.label)}</text>`;
    }
    svg += `</g>`;
  };

  for (const a of topLayout.placed) {
    const boxY = (RULER_H + TURN_H + 6) + (topLayout.numRows - 1 - a.row) * ANNO_ROW_STRIDE;
    drawAnno(a, boxY, "top");
  }
  for (const a of botLayout.placed) {
    const boxY = toolY + toolH + 16 + a.row * ANNO_ROW_STRIDE;
    drawAnno(a, boxY, "bottom");
  }

  // Hover crosshair line (updated on mousemove).
  svg += `<line id="tlCrosshair" x1="-10" y1="${RULER_H}" x2="-10" y2="${totalH}" stroke="rgba(148,163,184,0.45)" stroke-dasharray="3 3" pointer-events="none" style="display:none"/>`;
  svg += `</g>`;

  // Pinned left swimlane labels (always visible at any zoom level).
  svg += `<rect x="0" y="${RULER_H}" width="${TL_LEFT}" height="${totalH - RULER_H}" fill="${dimChrome ? "#0b0e16" : "#0f121a"}"/>`;
  svg += `<line x1="${TL_LEFT}" y1="0" x2="${TL_LEFT}" y2="${totalH}" stroke="var(--border)"/>`;
  const sections = [
    { y: userY, label: "USER", color: "var(--user)" },
    { y: llmY, label: `LLM (${pk.llmEvents.length})`, color: "var(--llm-user)" },
    { y: toolY, label: `TOOLS (${pk.toolEvents.length})`, color: "var(--tool-ok)" },
  ];
  for (const sec of sections) {
    svg += `<line x1="0" y1="${sec.y - 6}" x2="${W}" y2="${sec.y - 6}" stroke="var(--border)"/>`;
    svg += `<text x="10" y="${sec.y + 15}" fill="${sec.color}" font-size="11" font-weight="700"${dimChrome ? ` opacity="0.48"` : ""}>${sec.label}</text>`;
  }

  svg += `</svg>`;
  wrap.innerHTML = svg;

  // Bind hover, click, double-click focus, and clickable turn headers.
  wrap.querySelectorAll(".turn-hdr").forEach((el) => {
    el.onclick = () => {
      const t = s.turns[Number(el.dataset.tidx)];
      if (t && t._u1 != null) focusRange(t._u1, t._u2, 0.06);
    };
  });
  wrap.querySelectorAll(".tour-anno").forEach((el) => {
    el.onclick = (e) => {
      if (timelineDragged) return;
      e.stopPropagation();
      const ev = pk.eventById.get(el.dataset.annoEid);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    };
  });
  wrap.querySelectorAll(".ev-rect").forEach((rect) => {
    const ev = pk.eventById.get(rect.dataset.eid);
    rect.addEventListener("mousemove", (e) => showTip(formatTooltip(ev, s.start_ms), e.clientX, e.clientY));
    rect.addEventListener("mouseleave", hideTip);
    rect.addEventListener("click", (e) => {
      if (timelineDragged) return;
      e.stopPropagation();
      state.selectedCategories.clear();
      updateLegendCounts();
      updateMatchNav([]);
      state.selectedEvent = ev;
      applyTimelineCategoryHighlight();
      renderMinimap();
      renderInspector(ev, s.start_ms);
      if (state.rightPane === "json") renderInlineConvoJson();
    });
    rect.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      focusEvent(ev);
    });
  });
  applyTimelineCategoryHighlight();
  if (state.tourMode && !state.tourTransitioning) positionTourBanner({ animate: false });
}

