const state = {
  meta: null,
  limit: 50,
  offset: 0,
  total: 0,
  sessions: [],
  selectedId: null,
  baseSession: null,
  session: null,
  rawSession: null,
  compressed: true,
  tsMode: "end",
  viewStart: 0,
  viewEnd: 1,
  timeModel: null,
  packed: null,
  selectedEvent: null,
  selectedCategories: new Set(),
  matchIdx: 0,
  timelineEvents: [],
  showEventJson: false,
  toolJsonBatch: false,
  rightPane: "spark",
  activeMetric: null,
  tourMode: null,
  tourStep: 0,
  tourOverlay: null,
  tourDragged: false,
  tourTransitioning: false,
  preTourSessionId: null,
  realShowcaseKey: null,
  realShowcaseIdx: 0,
  metaVersion: null,
  shardsData: null,
  selectedDates: new Set(),
  shardsPollTimer: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const tipAttr = (html) => `data-tip="${esc(html)}"`;

function showTip(html, clientX, clientY) {
  const tip = $("tooltip");
  tip.innerHTML = html;
  tip.style.display = "block";
  const pad = 12;
  let x = clientX + pad;
  let y = clientY + pad;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  if (x + w > window.innerWidth - 8) x = Math.max(8, clientX - w - pad);
  if (y + h > window.innerHeight - 8) y = Math.max(8, window.innerHeight - h - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function hideTip() { $("tooltip").style.display = "none"; }

document.addEventListener("mousemove", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el) showTip(el.dataset.tip, e.clientX, e.clientY);
});
document.addEventListener("mouseout", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el && !el.contains(e.relatedTarget)) hideTip();
});
$("sessionList").addEventListener("scroll", hideTip, { passive: true });
$("labelsLegendHint").dataset.tip = `
  <strong>Session card labels</strong>
  <div class="tip-grid">
    <span class="mono" style="color:var(--text)">e138aa9694f3</span><span>First 12 chars of anonymized <code>session_id</code></span>
    <span class="mono" style="color:var(--accent)">12m 34s</span><span>End-to-end session wall-clock duration (incl. user idle time)</span>
    <span><b>11T  59 LLM  33 tools</b></span><span>User <b>T</b>urns, <b>LLM</b> calls, and <b>tool</b> calls</span>
    <span><b>77.8% cache</b></span><span>Prompt KV cache hit rate (<code>cached / prompt</code> tokens)</span>
    <span><span class="pill">batch×N</span></span><span>Max parallel tool calls executed in a single batch (<code>N ≥ 2</code>)</span>
    <span><span class="pill err">N err</span></span><span>Failed/cancelled LLM calls + failed/timed-out tool calls</span>
    <span><span class="pill warn">compact</span></span><span>Context compaction: ≥30% prompt token drop from ≥10k tokens</span>
  </div>`;

function fmtDur(ms) {
  if (ms == null || isNaN(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}
function fmtTok(n) {
  if (n == null) return "-";
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function currentFilterParams() {
  const p = new URLSearchParams();
  const map = {
    search: $("fSearch").value.trim(),
    date: $("fDate").value,
    model: $("fModel").value,
    tool: $("fTool").value,
    min_turns: $("fMinTurns").value,
    max_turns: $("fMaxTurns").value,
    min_tools: $("fMinTools").value,
    min_wall_s: $("fMinWall").value,
    sort: $("fSort").value,
    order: $("fOrder").value,
    sql: $("fSql").value.trim(),
  };
  for (const [k, v] of Object.entries(map)) if (v !== "") p.set(k, v);
  if ($("fErrors").checked) p.set("has_errors", "1");
  if ($("fCompaction").checked) p.set("has_compaction", "1");
  return p;
}

async function fetchJson(url) {
  const r = await fetch(url);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}

const SQL_PRESETS = [
  ["Tool batch ≥ 2", "max_batch_size >= 2"],
  ["3+ parallel batches", "parallel_batches >= 3"],
  ["Deep loop (10+ LLM/turn)", "max_turn_llm >= 10"],
  ["Slow tool (>10s)", "max_tool_ms >= 10000"],
  ["Multi-model", "distinct_models >= 2"],
  ["Low cache (<50%)", "prompt_tokens > 0 AND cache_pct < 50"],
  ["User cancelled", "cancelled_llm > 0"],
  ["Failed build", "EXISTS (SELECT 1 FROM session_tools st WHERE st.session_id = s.session_id AND st.name = 'run_build' AND st.failed > 0)"],
];

function renderSqlHelp() {
  $("sqlPresets").innerHTML = SQL_PRESETS.map(([lbl, q]) =>
    `<button type="button" class="sql-chip" data-sql="${esc(q)}" title="${esc(q)}">${esc(lbl)}</button>`
  ).join("");
  $("sqlPresets").querySelectorAll(".sql-chip").forEach((b) => {
    b.onclick = () => {
      $("fSql").value = b.dataset.sql;
      loadSessions(0);
      if (state.activeMetric && state.activeMetric !== "session_deep") runMetric(state.activeMetric);
    };
  });
  const cols = state.meta.query_schema?.sessions || [];
  $("sqlCols").innerHTML = cols.map((c) =>
    `<button type="button" class="sql-chip mono" data-col="${esc(c)}">${esc(c)}</button>`
  ).join("");
  $("sqlCols").querySelectorAll(".sql-chip").forEach((b) => {
    b.onclick = () => {
      const box = $("fSql");
      const pos = box.selectionStart ?? box.value.length;
      const sep = pos > 0 && !/\s$/.test(box.value.slice(0, pos)) ? " " : "";
      box.value = box.value.slice(0, pos) + sep + b.dataset.col + box.value.slice(box.selectionEnd ?? pos);
      box.focus();
    };
  });
}

function fmtBytes(n) {
  if (n == null || isNaN(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}

function setSelectOptions(id, defaultLabel, items) {
  const sel = $(id);
  const prev = sel.value;
  sel.innerHTML = `<option value="">${esc(defaultLabel)}</option>` +
    items.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join("");
  if (prev && items.includes(prev)) sel.value = prev;
}

async function refreshMeta(reloadSessions = true) {
  state.meta = await fetchJson("/api/meta");
  $("totalBadge").textContent = `${state.meta.total_sessions.toLocaleString()} sessions indexed`;
  setSelectOptions("fDate", "All dates", state.meta.dates);
  setSelectOptions("fModel", "All models", state.meta.models);
  setSelectOptions("fTool", "Any tool", state.meta.tools);
  renderSqlHelp();
  renderMetricButtons();
  renderRealShowcases();
  if (reloadSessions) await loadSessions(0);
}


async function loadSessions(offset = 0) {
  state.offset = offset;
  const errEl = $("filterError");
  errEl.style.display = "none";
  const p = currentFilterParams();
  p.set("limit", state.limit);
  p.set("offset", state.offset);
  let data;
  try {
    data = await fetchJson(`/api/sessions?${p}`);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
    return;
  }
  state.total = data.total;
  state.sessions = data.sessions;
  $("matchCount").textContent = `${data.total.toLocaleString()} matching`;
  $("metricsScopeNote").textContent = `${data.total.toLocaleString()} filtered sessions`;
  const page = Math.floor(state.offset / state.limit) + 1;
  const pages = Math.max(1, Math.ceil(state.total / state.limit));
  $("pageNum").textContent = `Page ${page} / ${pages}`;
  $("prevBtn").disabled = state.offset === 0;
  $("nextBtn").disabled = state.offset + state.limit >= state.total;

  const list = $("sessionList");
  if (!data.sessions.length) {
    if (state.meta && state.meta.total_sessions === 0) {
      list.innerHTML = `
        <div class="empty-cta">
          <p>No trace shards are indexed yet.</p>
          <div class="cta-actions">
            <button type="button" class="primary" onclick="openShardsModal()">Download trace shards</button>
            <button type="button" onclick="switchTab('tutorial')">Try interactive tutorial</button>
          </div>
        </div>`;
      if (!state.selectedId) {
        $("timelineWrap").innerHTML = `
          <div class="empty-cta" style="margin-top:40px">
            <h3 style="margin:0;color:#fff;font-size:16px">No traces loaded yet</h3>
            <p>Download and index one or more daily trace archives from <code>Azure/AzurePublicDataset</code> directly in the browser, or explore the synthetic mock session in the tutorial.</p>
            <div class="cta-actions">
              <button type="button" class="primary" onclick="openShardsModal()">Download trace shards</button>
              <button type="button" onclick="switchTab('tutorial')">Try interactive tutorial</button>
            </div>
          </div>`;
      }
    } else {
      list.innerHTML = `<div class="empty">No matching sessions.</div>`;
    }
    return;
  }
  list.innerHTML = data.sessions.map((s) => {
    const errs = s.failed_llm + s.failed_tools;
    const idTip = `<strong>Session ID</strong><br><span class="mono">${esc(s.session_id)}</span><br><span class="tip-muted">UTC Date:</span> <b>${esc(s.date)}</b><br><span class="tip-muted">Models:</span> ${esc(s.models || "-")}`;
    const wallTip = `<strong>Session wall-clock span</strong><br>Total elapsed (first to last event): <b>${fmtDur(s.wall_ms)}</b><br>LLM sum: <b>${fmtDur(s.llm_sum_ms)}</b> · Tool sum: <b>${fmtDur(s.tool_sum_ms)}</b><br>User idle between turns: <b>${fmtDur(s.user_idle_ms)}</b>`;
    const volTip = `<strong>Session volume</strong><br><b>${s.turns}</b> user turn${s.turns === 1 ? "" : "s"} (<b>T</b>)<br><b>${s.llm_calls}</b> LLM call${s.llm_calls === 1 ? "" : "s"}<br><b>${s.tool_calls}</b> tool call${s.tool_calls === 1 ? "" : "s"}`;
    const cacheTip = `<strong>Prompt KV cache hit rate</strong><br><b>${s.cache_pct}%</b> of prompt tokens served from KV cache.<br>Prompt tokens: <b>${fmtTok(s.prompt_tokens)}</b> · Completion: <b>${fmtTok(s.completion_tokens)}</b>`;
    const batchTip = `<strong>Parallel tool batch (batch×${s.max_batch_size})</strong><br>Agent executed up to <b>${s.max_batch_size}</b> tool calls concurrently in a single batch.`;
    const errTip = `<strong>Failed calls (${errs})</strong><br>Failed or cancelled LLM calls: <b>${s.failed_llm}</b><br>Failed or timed-out tool calls: <b>${s.failed_tools}</b>`;
    const compactTip = `<strong>Context compaction</strong><br>Prompt size dropped by <b>≥30%</b> from <b>≥10,000</b> tokens between consecutive LLM calls (history summarization/truncation).`;
    return `
      <div class="sess-item ${s.session_id === state.selectedId ? "active" : ""}" data-sid="${esc(s.session_id)}">
        <div class="sess-top">
          <span class="sess-id mono" ${tipAttr(idTip)}>${esc(s.session_id.slice(0, 12))}</span>
          <span class="mono" style="font-size:11px;color:var(--accent)" ${tipAttr(wallTip)}>${fmtDur(s.wall_ms)}</span>
        </div>
        <div class="sess-sub">
          <span ${tipAttr(volTip)} style="display:inline-flex;gap:8px"><span>${s.turns}T</span><span>${s.llm_calls} LLM</span><span>${s.tool_calls} tools</span></span>
          <span ${tipAttr(cacheTip)}>${s.cache_pct}% cache</span>
          ${s.max_batch_size >= 2 ? `<span class="pill" ${tipAttr(batchTip)}>batch×${s.max_batch_size}</span>` : ""}
          ${errs ? `<span class="pill err" ${tipAttr(errTip)}>${errs} err</span>` : ""}
          ${s.has_compaction ? `<span class="pill warn" ${tipAttr(compactTip)}>compact</span>` : ""}
        </div>
      </div>`;
  }).join("");
  list.querySelectorAll(".sess-item").forEach((el) => {
    el.onclick = () => selectSession(el.dataset.sid);
  });
  if (!state.selectedId && data.sessions.length) {
    selectSession(data.sessions[0].session_id);
  }
}

async function selectSession(sid, keepTour = false) {
  if (!keepTour && state.tourMode) closeTourBanner({ skipRestore: true });
  state.tourOverlay = null;
  state.selectedId = sid;
  state.selectedEvent = null;
  state.baseSession = null;
  state.session = null;
  state.rawSession = null;
  state.timelineEvents = [];
  state.packed = null;
  state.timeModel = null;
  state.viewStart = 0;
  state.viewEnd = 1;
  state.matchIdx = 0;
  $("convoJsonBtn").disabled = true;
  $("evFocusBtn").style.display = "none";
  $("evJsonBtn").style.display = "none";
  $("evJsonCopyBtn").style.display = "none";
  $("evJsonScopeBtn").style.display = "none";
  $("evCompactMetaLbl").style.display = "none";
  $("matchNav").style.display = "none";
  $("inspectorTitle").textContent = "Event inspector";
  document.querySelectorAll(".sess-item").forEach((el) => el.classList.toggle("active", el.dataset.sid === sid));
  $("timelineWrap").innerHTML = `<div class="empty">Loading session…</div>`;
  $("minimapWrap").innerHTML = "";
  state.baseSession = await fetchJson(`/api/session/${encodeURIComponent(sid)}`);
  state.session = applyTimestampMode(state.baseSession, state.tsMode);
  $("convoJsonBtn").disabled = false;
  prepareTimelineData(state.session);
  renderHeader();
  renderMinimap();
  renderTimeline();
  renderSparkline();
  if (state.selectedCategories.size > 0) {
    await applyCategorySelection(true);
  } else {
    $("inspectorDetail").innerHTML = `<span style="color:var(--muted)">Select a timeline bar to inspect it.</span>`;
    if (state.rightPane === "json") renderInlineConvoJson();
  }
  if (state.activeMetric === "session_deep") runMetric("session_deep");
}


function copyText(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    const orig = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = orig; }, 1200);
  });
}

async function postJson(url, payload = {}) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}
