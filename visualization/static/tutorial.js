// ---------------------------------------------------------------------------
// Interactive Tutorial: Mock Session Guided Tour & Real Production Showcases
// ---------------------------------------------------------------------------

const MOCK_SID = "mock-tutorial-session";

const MOCK_TOUR_STEPS = [
  {
    title: "Session and turns",
    body: "This synthetic session (1m 52s wall clock) has <b>4 turns</b> (shaded vertical columns). Each turn starts when the human sends a message and runs until the agent finishes or stops.",
    overlay: (pk, s) => {
      const ids = new Set(pk.userMarkers.map((u) => u._id));
      const labels = [
        { badge: "T1", label: "Fix & test loop", sub: "6 LLM · 5 tool calls", color: "#60a5fa" },
        { badge: "T2", label: "Build & compact", sub: "76.4k → 23.5k tok", color: "#818cf8" },
        { badge: "T3", label: "Cancelled", sub: "User hit Stop", color: "#fbbf24" },
        { badge: "T4", label: "Model B switch", sub: "429 retry + MCP", color: "#34d399" },
      ];
      return {
        dimOthers: false,
        highlightEventIds: ids,
        primaryEventIds: ids,
        highlightTurns: s.turns.map((t, i) => ({ turnIdx: t.turn_idx, color: labels[i]?.color || "#5b9cf6" })),
        highlightBatches: [],
        annotations: s.turns.map((t, i) => ({
          kind: "turn",
          turn: t,
          rail: "top",
          badge: labels[i]?.badge || `T${i + 1}`,
          label: labels[i]?.label || `Turn ${i + 1}`,
          sub: labels[i]?.sub,
          color: labels[i]?.color || "#5b9cf6",
          clickEv: pk.userMarkers.find((u) => u.turn_idx === t.turn_idx) || null,
        })),
        sparkCompaction: null,
      };
    },
    run: (pk, s) => {
      state.selectedEvent = null;
      state.selectedCategories.clear();
      updateLegendCounts();
      updateMatchNav([]);
      $("inspectorTitle").textContent = "Event inspector";
      $("evFocusBtn").style.display = "none";
      $("evJsonBtn").style.display = "none";
      $("evJsonCopyBtn").style.display = "none";
      $("evJsonScopeBtn").style.display = "none";
      $("evCompactMetaLbl").style.display = "none";
      $("inspectorDetail").innerHTML = `<span style="color:var(--muted)">Select a timeline bar or annotation pill to inspect it.</span>`;
      setRightPane("spark");
      setViewport(0, 1);
    },
  },
  {
    title: "User prompt and first LLM call",
    body: "Turn 1 starts at the purple <b>USER</b> pin (85-token prompt), triggering the blue <b>LLM (user turn)</b> bar (<code>Model A</code>, 1.4s). In the <b>Event inspector</b> below, its 14.2k prompt combines System rules, Repo Instructions, IDE state, and UserMessage, with <b>88% KV-cached</b> (white stripe at bottom of bar).",
    overlay: (pk) => {
      const u0 = pk.userMarkers.find((u) => u.turn_idx === 0) || pk.userMarkers[0];
      const llm1 = pk.llmEvents.find((e) => e.message_id === "msg-t1-1");
      const ids = new Set([u0?._id, llm1?._id].filter(Boolean));
      const annos = [];
      if (u0) annos.push({ kind: "event", ev: u0, rail: "top", badge: "1", label: "User prompt pin", sub: "85 UserMessage tokens", color: "#a78bfa", clickEv: u0 });
      if (llm1) annos.push({ kind: "event", ev: llm1, rail: "bottom", badge: "2", label: "First LLM call (user)", sub: "Model A · 1.4s · 88% KV-cached", color: "#60a5fa", clickEv: llm1 });
      return { dimOthers: true, highlightEventIds: ids, primaryEventIds: new Set(ids), highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null };
    },
    run: (pk, s) => {
      const ev = pk.llmEvents.find((e) => e.message_id === "msg-t1-1");
      const t = s.turns[0];
      if (t?._u1 != null) focusRange(t._u1, t._u2, 0.08);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "Parallel tool batches",
    body: "Instead of reading files one by one, <code>Model A</code> requested <b>3 read/search tools at once</b> (<code>code_search</code> + 2× <code>get_file</code>, stacked inside the dashed green batch box). Running concurrently took <b>340ms</b> wall clock instead of 725ms sequential. Yellow dashed outlines link the LLM call to its tool batch.",
    overlay: (pk) => {
      const llm1 = pk.llmEvents.find((e) => e.message_id === "msg-t1-1");
      const tools = pk.toolEvents.filter((e) => e.request_id === "msg-t1-1");
      const bb = pk.batchBoxes.find((b) => b.batch?.request_id === "msg-t1-1");
      const ids = new Set([llm1?._id, ...tools.map((t) => t._id)].filter(Boolean));
      const prim = new Set(tools.map((t) => t._id));
      const annos = [];
      if (llm1) annos.push({ kind: "event", ev: llm1, rail: "top", badge: "1", label: "Emits 3 tool calls", sub: "Linked via message_id → request_id", color: "#60a5fa", clickEv: llm1 });
      if (bb) annos.push({ kind: "batch", batchBox: bb, rail: "bottom", badge: "2", label: "3 parallel tools stacked", sub: "340ms wall vs 725ms sequential", color: "#34d399", clickEv: tools[0] });
      return {
        dimOthers: true,
        highlightEventIds: ids,
        primaryEventIds: prim,
        highlightTurns: [],
        highlightBatches: [{ requestId: "msg-t1-1", color: "#34d399" }],
        annotations: annos,
        sparkCompaction: null,
      };
    },
    run: (pk, s) => {
      const llm1 = pk.llmEvents.find((e) => e.message_id === "msg-t1-1");
      const bb = pk.batchBoxes.find((b) => b.batch?.request_id === "msg-t1-1");
      const ev = pk.toolEvents.find((e) => e.request_id === "msg-t1-1");
      if (llm1?._u1 != null && bb?._u2 != null) focusRange(llm1._u1, bb._u2, 0.25);
      else if (ev) focusEvent(ev);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "Agent loop and write tools",
    body: "In the <b>indigo</b> LLM bars (<code>initiator_type: \"agent\"</code>), the human has not typed anything. Those 3 file/search outputs (+14.4k <code>FunctionCalls</code> tokens) fed back into <code>Model A</code>, which edited code with <code>replace_string_in_file</code> and ran tests.",
    overlay: (pk) => {
      const llm2 = pk.llmEvents.find((e) => e.message_id === "msg-t1-2");
      const edit1 = pk.toolEvents.find((e) => e.request_id === "msg-t1-2");
      const llm3 = pk.llmEvents.find((e) => e.message_id === "msg-t1-3");
      const runTests = pk.toolEvents.find((e) => e.request_id === "msg-t1-3");
      const ids = new Set([llm2?._id, edit1?._id, llm3?._id, runTests?._id].filter(Boolean));
      const prim = new Set([llm2?._id, edit1?._id].filter(Boolean));
      const annos = [];
      if (llm2) annos.push({ kind: "event", ev: llm2, rail: "top", badge: "1", label: "Agent LLM (indigo)", sub: "+14.4k tool output fed back", color: "#818cf8", clickEv: llm2 });
      if (edit1) annos.push({ kind: "event", ev: edit1, rail: "bottom", badge: "2", label: "Edit code (write tool)", sub: "replace_string_in_file · 105ms", color: "#34d399", clickEv: edit1 });
      if (llm3) annos.push({ kind: "event", ev: llm3, rail: "top", badge: "3", label: "Autonomous follow-up", sub: "94.4% cached · triggers tests", color: "#818cf8", clickEv: llm3 });
      return { dimOthers: true, highlightEventIds: ids, primaryEventIds: prim, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null };
    },
    run: (pk, s) => {
      const ev = pk.toolEvents.find((e) => e.request_id === "msg-t1-2");
      const t = s.turns[0];
      if (t?._u1 != null) focusRange(t._u1, t._u2, 0.06);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "Tool failure and recovery",
    body: "The red <code>run_tests</code> bar failed (<code>status = 2</code>) after 4.2s. The next indigo LLM call reads the 16k-token failure log, edits the code again, re-runs <code>run_tests</code> (now <b>green</b>), and finishes Turn 1.",
    overlay: (pk) => {
      const testFail = pk.toolEvents.find((e) => e.status === 2);
      const llm4 = pk.llmEvents.find((e) => e.message_id === "msg-t1-4");
      const edit2 = pk.toolEvents.find((e) => e.request_id === "msg-t1-4");
      const llm5 = pk.llmEvents.find((e) => e.message_id === "msg-t1-5");
      const testPass = pk.toolEvents.find((e) => e.request_id === "msg-t1-5");
      const llm6 = pk.llmEvents.find((e) => e.message_id === "msg-t1-6");
      const ids = new Set([testFail?._id, llm4?._id, edit2?._id, llm5?._id, testPass?._id, llm6?._id].filter(Boolean));
      const prim = new Set([testFail?._id, testPass?._id].filter(Boolean));
      const annos = [];
      if (testFail) annos.push({ kind: "event", ev: testFail, rail: "bottom", badge: "1", label: "Test failed (status=2)", sub: "run_tests · 4.2s", color: "#f87171", clickEv: testFail });
      if (llm4) annos.push({ kind: "event", ev: llm4, rail: "top", badge: "2", label: "Reads 16k error log", sub: "Plans code fix", color: "#818cf8", clickEv: llm4 });
      if (edit2) annos.push({ kind: "event", ev: edit2, rail: "bottom", badge: "3", label: "Applies fix", sub: "replace_string_in_file", color: "#34d399", clickEv: edit2 });
      if (testPass) annos.push({ kind: "event", ev: testPass, rail: "bottom", badge: "4", label: "Re-run passes (OK)", sub: "run_tests · 3.6s", color: "#34d399", clickEv: testPass });
      if (llm6) annos.push({ kind: "event", ev: llm6, rail: "top", badge: "5", label: "Wraps up Turn 1", sub: "95.4% cached", color: "#818cf8", clickEv: llm6 });
      return { dimOthers: true, highlightEventIds: ids, primaryEventIds: prim, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null };
    },
    run: (pk, s) => {
      const testFail = pk.toolEvents.find((e) => e.status === 2);
      const llm6 = pk.llmEvents.find((e) => e.message_id === "msg-t1-6");
      const t = s.turns[0];
      if (testFail?._u1 != null && llm6?._u2 != null) focusRange(testFail._u1, llm6._u2, 0.1);
      else if (t?._u1 != null) focusRange(t._u1, t._u2, 0.06);
      if (testFail) selectSingleTimelineEvent(testFail, s.start_ms);
    },
  },
  {
    title: "User idle and gap compression",
    body: "The orange striped bar is <b>42.7s of human reading/typing time</b> before Turn 2. Toggle <b>Compressed gaps</b> in the toolbar above to compare compressed and real-time spacing.",
    overlay: (pk) => {
      const ids = new Set(pk.idleEvents.map((g) => g._id));
      const prim = new Set(pk.idleEvents[0] ? [pk.idleEvents[0]._id] : []);
      const annos = [];
      if (pk.idleEvents[0]) annos.push({ kind: "event", ev: pk.idleEvents[0], rail: "top", badge: "1", label: "42.7s human idle", sub: "Compressed so tools stay legible", color: "#fbbf24", clickEv: pk.idleEvents[0] });
      if (pk.idleEvents[1]) annos.push({ kind: "event", ev: pk.idleEvents[1], rail: "bottom", badge: "2", label: "25.5s idle before Turn 3", sub: "Toggle 'Compressed gaps' above", color: "#fbbf24", clickEv: pk.idleEvents[1] });
      return { dimOthers: true, spotToolbar: true, highlightEventIds: ids, primaryEventIds: prim, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null };
    },
    run: (pk, s) => {
      setViewport(0, 1);
      const ev = pk.idleEvents[0];
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "Context growth and compaction",
    body: "In the <b>Tokens</b> tab (bottom-right), <code>run_build</code> logs pushed the prompt to <b>76.4k tokens</b> in Turn 2. Context compaction summarized old history into a <code>Context</code> block, dropping prompt tokens <b>69% to 23.5k</b>.",
    overlay: (pk) => {
      const llm1 = pk.llmEvents.find((e) => e.message_id === "msg-t2-1");
      const buildTools = pk.toolEvents.filter((e) => e.request_id === "msg-t2-1");
      const buildBatch = pk.batchBoxes.find((b) => b.batch?.request_id === "msg-t2-1");
      const llm2 = pk.llmEvents.find((e) => e.message_id === "msg-t2-2");
      const llm3 = pk.llmEvents.find((e) => e.message_id === "msg-t2-3");
      const ids = new Set([llm1?._id, ...buildTools.map((t) => t._id), llm2?._id, llm3?._id].filter(Boolean));
      const prim = new Set([llm2?._id, llm3?._id].filter(Boolean));
      const annos = [];
      if (buildBatch) annos.push({ kind: "batch", batchBox: buildBatch, rail: "bottom", badge: "1", label: "Build logs (+25k tok)", sub: "run_build · 5.4s", color: "#34d399", clickEv: buildTools[0] });
      if (llm2) annos.push({ kind: "event", ev: llm2, rail: "top", badge: "2", label: "Peak: 76.4k prompt", sub: "Near context limit", color: "#60a5fa", clickEv: llm2 });
      if (llm3) annos.push({ kind: "event", ev: llm3, rail: "top", badge: "3", label: "Compacted: 23.5k (−69%)", sub: "History → Context summary", color: "#facc15", clickEv: llm3 });
      return {
        dimOthers: true,
        highlightEventIds: ids,
        primaryEventIds: prim,
        highlightTurns: [],
        highlightBatches: buildBatch ? [{ requestId: "msg-t2-1", color: "#34d399" }] : [],
        annotations: annos,
        sparkCompaction: { fromMsgId: "msg-t2-2", toMsgId: "msg-t2-3", label: "76.4k → 23.5k (−69%)" },
      };
    },
    run: (pk, s) => {
      setRightPane("spark");
      const ev = pk.llmEvents.find((e) => e.message_id === "msg-t2-3");
      const t = s.turns[1];
      if (t?._u1 != null) focusRange(t._u1, t._u2, 0.12);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "User cancellation",
    body: "In Turn 3, the <b>amber</b> bar (<code>result: \"UserCancel\"</code>) shows the developer hitting <b>Stop</b> mid-response after 2.4s to clarify instructions or switch models.",
    overlay: (pk) => {
      const u3 = pk.userMarkers.find((u) => u.turn_idx === 2);
      const cancel = pk.llmEvents.find((e) => e.result === "UserCancel");
      const ids = new Set([u3?._id, cancel?._id].filter(Boolean));
      const prim = new Set(cancel ? [cancel._id] : []);
      const annos = [];
      if (u3) annos.push({ kind: "event", ev: u3, rail: "top", badge: "1", label: "Turn 3 prompt", sub: "Starts Model A call", color: "#a78bfa", clickEv: u3 });
      if (cancel) annos.push({ kind: "event", ev: cancel, rail: "bottom", badge: "2", label: "User hit Stop (UserCancel)", sub: "Aborted at 2.4s · 45 comp tok", color: "#fbbf24", clickEv: cancel });
      return { dimOthers: true, highlightEventIds: ids, primaryEventIds: prim, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null };
    },
    run: (pk, s) => {
      const ev = pk.llmEvents.find((e) => e.result === "UserCancel");
      const t = s.turns[2];
      if (t?._u1 != null) focusRange(t._u1, t._u2, 0.45);
      else if (ev) focusEvent(ev);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
  {
    title: "Model switching and LLM failure",
    body: "Turn 4 switches to <b>Model B</b>. Call 1 hits a red <b>LLM failure</b> (<code>429_RateLimit</code>), retries (<b>0% KV cache</b> on Model B's first call, warming to 93.8% on the next), and runs an anonymized <b>custom/MCP tool</b> (<code>tool_bd5663a55959</code>) plus <code>apply_patch</code>.",
    overlay: (pk) => {
      const u4 = pk.userMarkers.find((u) => u.turn_idx === 3);
      const llm1 = pk.llmEvents.find((e) => e.message_id === "msg-t4-1");
      const llm2 = pk.llmEvents.find((e) => e.message_id === "msg-t4-2");
      const batch4 = pk.batchBoxes.find((b) => b.batch?.request_id === "msg-t4-2");
      const tools4 = pk.toolEvents.filter((e) => e.request_id === "msg-t4-2");
      const llm3 = pk.llmEvents.find((e) => e.message_id === "msg-t4-3");
      const ids = new Set([u4?._id, llm1?._id, llm2?._id, ...tools4.map((t) => t._id), llm3?._id].filter(Boolean));
      const prim = new Set([llm1?._id, llm2?._id].filter(Boolean));
      const annos = [];
      if (llm1) annos.push({ kind: "event", ev: llm1, rail: "top", badge: "1", label: "LLM failure (429)", sub: "Model B rate-limited · 480ms", color: "#f87171", clickEv: llm1 });
      if (llm2) annos.push({ kind: "event", ev: llm2, rail: "top", badge: "2", label: "Retry · 0% KV cache", sub: "New model cold start", color: "#facc15", clickEv: llm2 });
      if (batch4) annos.push({ kind: "batch", batchBox: batch4, rail: "bottom", badge: "3", label: "Custom/MCP + apply_patch", sub: "Hashed tool_bd5663a55959", color: "#34d399", clickEv: tools4[0] });
      if (llm3) annos.push({ kind: "event", ev: llm3, rail: "top", badge: "4", label: "Cache warm: 93.8%", sub: "White stripe returns", color: "#818cf8", clickEv: llm3 });
      return {
        dimOthers: true,
        highlightEventIds: ids,
        primaryEventIds: prim,
        highlightTurns: [],
        highlightBatches: batch4 ? [{ requestId: "msg-t4-2", color: "#34d399" }] : [],
        annotations: annos,
        sparkCompaction: null,
      };
    },
    run: (pk, s) => {
      const ev = pk.llmEvents.find((e) => e.message_id === "msg-t4-2");
      const t = s.turns[3];
      if (t?._u1 != null) focusRange(t._u1, t._u2, 0.18);
      if (ev) selectSingleTimelineEvent(ev, s.start_ms);
    },
  },
];

const REAL_SHOWCASES = [
  {
    key: "clean",
    title: "Clean multi-turn loop",
    pill: "Starter",
    desc: "A straightforward real session (2–4 turns, zero errors) showing user prompt, LLM, read/edit tools, and answer.",
    sql: "turns BETWEEN 2 AND 4 AND tool_calls BETWEEN 2 AND 8 AND failed_tools = 0 AND failed_llm = 0",
    sort: "turns",
    order: "asc",
    guide: "<b>Multi-turn session:</b> Click any blue/indigo LLM bar or green tool bar to inspect prompt segment sizes, KV cache %, and user idle gaps.",
  },
  {
    key: "parallel",
    title: "Parallel tool concurrency",
    pill: "Batch ≥ 3",
    desc: "Real sessions where the LLM fans out 3+ concurrent tool calls inside parallel batches (stacked tool lanes).",
    sql: "max_batch_size >= 3 AND parallel_batches >= 2",
    sort: "max_batch_size",
    order: "desc",
    guide: "<b>Parallel concurrency:</b> Look for stacked green bars inside dashed batch boxes in the TOOLS lane. Click one to compare individual tool durations against batch wall time.",
  },
  {
    key: "compaction",
    title: "Context compaction",
    pill: "Compacted",
    desc: "Longer real agent loops where prompt tokens climb high and drop ≥30% when context compaction triggers.",
    sql: "has_compaction = 1 AND llm_calls BETWEEN 6 AND 45",
    sort: "prompt_tokens",
    order: "desc",
    guide: "<b>Context compaction:</b> Watch the blue curve in the bottom-right <b>Tokens</b> tab climb as tool outputs accumulate and drop sharply (≥30%) when history is compacted.",
  },
  {
    key: "multimodel",
    title: "Multi-model switching",
    pill: "2+ models",
    desc: "Real sessions using multiple anonymized models across turns or sub-agent/helper calls.",
    sql: "distinct_models >= 2 AND turns >= 2 AND llm_calls <= 40",
    sort: "turns",
    order: "asc",
    guide: "<b>Multi-model session:</b> Check the <b>Models</b> list in the header above and click LLM bars across turns to compare models and KV cache % across switches.",
  },
  {
    key: "failures",
    title: "Tool failures and recovery",
    pill: "Failed tools",
    desc: "Real coding loops where builds, terminal commands, or edits fail (status=2) and the agent iterates to recover.",
    sql: "failed_tools >= 2 AND tool_calls BETWEEN 5 AND 35",
    sort: "failed_tools",
    order: "asc",
    highlightCat: "failed",
    guide: "<b>Failures and recovery:</b> Red events are pre-selected. Use the <b>◀ / ▶</b> match arrows (or <code>[</code> / <code>]</code> keys) in the toolbar to jump between failed tools.",
  },
  {
    key: "cancelled",
    title: "User cancellation",
    pill: "UserCancel",
    desc: "Real sessions where the developer interrupted an active LLM call mid-flight (amber cancelled bar).",
    sql: "cancelled_llm > 0 AND turns >= 2",
    sort: "turns",
    order: "asc",
    highlightCat: "cancelled",
    guide: "<b>User cancellation:</b> Amber <code>UserCancel</code> calls are highlighted where a developer stopped or redirected the agent.",
  },
];

function selectSingleTimelineEvent(ev, s0) {
  state.selectedCategories.clear();
  updateLegendCounts();
  updateMatchNav([]);
  state.selectedEvent = ev;
  applyTimelineCategoryHighlight();
  renderMinimap();
  renderInspector(ev, s0);
  if (state.rightPane === "json") renderInlineConvoJson();
}

function updateTourFocusClass() {
  const onTimeline = $("tab-timeline").classList.contains("active");
  const active = onTimeline && !!state.tourMode && !!state.tourOverlay;
  document.body.classList.toggle("tour-focus", active);
  $("inspRight").classList.toggle("tour-spot", active && !!state.tourOverlay?.sparkCompaction);
  const tb = document.querySelector("#tab-timeline .toolbar");
  if (tb) tb.classList.toggle("tour-spot", active && !!state.tourOverlay?.spotToolbar);
  $("modeBtn").classList.toggle("tour-btn-spot", active && !!state.tourOverlay?.spotToolbar);
}

function clearMockTraceAndReturnToTutorial() {
  state.selectedId = null;
  state.baseSession = null;
  state.session = null;
  state.rawSession = null;
  state.packed = null;
  state.timeModel = null;
  state.timelineEvents = [];
  state.selectedEvent = null;
  state.selectedCategories.clear();
  state.viewStart = 0;
  state.viewEnd = 1;
  $("zoomLabel").textContent = "1.0×";
  updateLegendCounts();
  $("convoJsonBtn").disabled = true;
  $("convoHeader").innerHTML = `<span style="color:var(--muted)">Select a session from the sidebar.</span>`;
  $("minimapWrap").innerHTML = "";
  $("sparklineWrap").innerHTML = `<span style="color:var(--muted)">Select a session to view token usage.</span>`;
  $("inspectorDetail").innerHTML = `<span style="color:var(--muted)">Select a timeline bar to inspect it.</span>`;
  $("inspectorTitle").textContent = "Event inspector";
  $("evFocusBtn").style.display = "none";
  $("evJsonBtn").style.display = "none";
  $("evJsonCopyBtn").style.display = "none";
  $("evJsonScopeBtn").style.display = "none";
  $("evCompactMetaLbl").style.display = "none";
  $("matchNav").style.display = "none";
  loadSessions(0);
  switchTab("tutorial");
}

function closeTourBanner(opts = {}) {
  const skipRestore = !!(opts && opts.skipRestore);
  const leavingMock = !skipRestore && (state.tourMode === "mock" || state.selectedId === MOCK_SID);
  state.tourMode = null;
  state.tourOverlay = null;
  state.tourDragged = false;
  state.tourTransitioning = false;
  const tbEl = $("tourBanner");
  tbEl.classList.remove("open", "dragging", "tour-animated", "has-pointer");
  tbEl.style.left = "";
  tbEl.style.top = "";
  tbEl.style.bottom = "";
  updateTourFocusClass();
  if (leavingMock) {
    const saved = state.preTourSessionId && state.preTourSessionId !== MOCK_SID ? state.preTourSessionId : null;
    const firstReal = state.sessions.find((x) => x.session_id && x.session_id !== MOCK_SID)?.session_id || null;
    const targetSid = saved || firstReal;
    state.preTourSessionId = null;
    if (targetSid) {
      selectSession(targetSid).catch(() => {
        if (firstReal && firstReal !== targetSid) {
          selectSession(firstReal).catch(() => clearMockTraceAndReturnToTutorial());
        } else {
          clearMockTraceAndReturnToTutorial();
        }
      });
    } else {
      clearMockTraceAndReturnToTutorial();
    }
    return;
  }
  if (state.session) {
    renderMinimap();
    renderTimeline();
    renderSparkline();
  }
}

async function startMockTour(stepIdx = 0) {
  if (state.selectedId && state.selectedId !== MOCK_SID) {
    state.preTourSessionId = state.selectedId;
  }
  state.tourMode = "mock";
  state.tourStep = clamp(stepIdx, 0, MOCK_TOUR_STEPS.length - 1);
  switchTab("timeline");
  if (state.selectedId !== MOCK_SID || !state.session) {
    state.selectedCategories.clear();
    await selectSession(MOCK_SID, true);
  }
  applyMockTourStep();
}

function getTourTargetViewportCenterX(tlRect) {
  const ov = state.tourOverlay;
  const pk = state.packed;
  if (!ov || !pk || !ov.dimOthers) return null;
  const innerW = Math.max(120, tlRect.width - TL_LEFT - TL_RIGHT);
  const v0 = state.viewStart, v1 = state.viewEnd, vSpan = Math.max(MIN_SPAN, v1 - v0);
  const uToClientX = (u) => tlRect.left + TL_LEFT + ((u - v0) / vSpan) * innerW;
  const targetIds = ov.primaryEventIds?.size ? ov.primaryEventIds : ov.highlightEventIds;
  let minX = Infinity, maxX = -Infinity;
  for (const ev of pk.allEvents) {
    if (!targetIds?.has(ev._id)) continue;
    const u1 = ev._u1, u2 = ev._u2 ?? ev._u1;
    if (u1 == null || u2 < v0 || u1 > v1) continue;
    minX = Math.min(minX, uToClientX(Math.max(v0, u1)));
    maxX = Math.max(maxX, uToClientX(Math.min(v1, u2)));
  }
  if (minX === Infinity) return null;
  return (minX + maxX) / 2;
}

function positionTourBanner(opts = {}) {
  const banner = $("tourBanner");
  if (!banner || !banner.classList.contains("open")) return;
  const animate = !!opts.animate;
  banner.classList.toggle("tour-animated", animate);
  const bRect = banner.getBoundingClientRect();
  if (!bRect.width || !bRect.height) return;
  if (state.tourDragged && banner.style.top) {
    const x = clamp(bRect.left, 12, Math.max(12, window.innerWidth - bRect.width - 12));
    const y = clamp(bRect.top, 12, Math.max(12, window.innerHeight - bRect.height - 12));
    banner.style.left = `${x}px`;
    banner.style.top = `${y}px`;
    banner.style.bottom = "auto";
    banner.classList.remove("has-pointer");
    return;
  }
  const tl = $("timelineWrap");
  const tlRect = tl ? tl.getBoundingClientRect() : null;
  if (!tlRect || !tlRect.width) return;
  const svgEl = tl.querySelector("svg.timeline");
  const svgRect = svgEl ? svgEl.getBoundingClientRect() : null;
  const anchorBottom = svgRect && svgRect.height > 0 ? Math.min(tlRect.bottom, svgRect.bottom) : tlRect.bottom;
  const top = clamp(anchorBottom + 18, 12, Math.max(12, window.innerHeight - bRect.height - 12));
  const targetX = getTourTargetViewportCenterX(tlRect);
  let left;
  if (targetX != null) {
    const minTlLeft = tlRect.left + 8;
    const maxTlLeft = Math.max(minTlLeft, tlRect.right - bRect.width - 8);
    left = clamp(targetX - bRect.width / 2, minTlLeft, maxTlLeft);
  } else {
    left = tlRect.left + (tlRect.width - bRect.width) / 2;
  }
  // Only shift left of #inspRight if the card actually overlaps #inspRight vertically.
  if (state.tourOverlay?.sparkCompaction) {
    const inspR = $("inspRight")?.getBoundingClientRect();
    if (inspR && inspR.width > 0 && top + bRect.height > inspR.top - 10) {
      left = Math.min(left, inspR.left - bRect.width - 16);
    }
  }
  left = clamp(left, 12, Math.max(12, window.innerWidth - bRect.width - 12));
  banner.style.left = `${Math.round(left)}px`;
  banner.style.top = `${Math.round(top)}px`;
  banner.style.bottom = "auto";
  if (targetX != null && top >= anchorBottom - 4) {
    const ptrX = clamp(targetX - left, 28, Math.max(28, bRect.width - 28));
    banner.style.setProperty("--ptr-x", `${Math.round(ptrX)}px`);
    banner.classList.add("has-pointer");
  } else {
    banner.classList.remove("has-pointer");
  }
}

function applyMockTourStep() {
  if (!state.packed || !state.session) return;
  const idx = state.tourStep;
  const step = MOCK_TOUR_STEPS[idx];
  const banner = $("tourBanner");
  const wasOpen = banner.classList.contains("open") && !!banner.style.top;
  state.tourDragged = false;
  banner.classList.add("open");
  $("tourBadge").textContent = `Step ${idx + 1} of ${MOCK_TOUR_STEPS.length}`;
  $("tourTitle").textContent = step.title;
  $("tourText").innerHTML = step.body;
  const dotsEl = $("tourDots");
  dotsEl.style.display = "flex";
  dotsEl.innerHTML = MOCK_TOUR_STEPS.map((st, i) =>
    `<button type="button" class="tour-dot${i === idx ? " active" : ""}" data-step="${i}" title="Step ${i + 1}: ${esc(st.title)}" aria-label="Go to step ${i + 1}"></button>`
  ).join("");
  dotsEl.querySelectorAll(".tour-dot").forEach((dot) => {
    dot.onclick = () => {
      state.tourStep = Number(dot.dataset.step);
      applyMockTourStep();
    };
  });
  $("tourPrevBtn").style.display = "";
  $("tourPrevBtn").disabled = idx === 0;
  $("tourNextBtn").style.display = "";
  $("tourNextBtn").textContent = idx === MOCK_TOUR_STEPS.length - 1 ? "Try real session" : "Next";
  $("tourRealNextBtn").style.display = "none";
  $("tourCloseBtn").title = "Exit mock tour";
  state.tourOverlay = step.overlay ? step.overlay(state.packed, state.session) : null;
  updateTourFocusClass();
  state.tourTransitioning = true;
  step.run(state.packed, state.session);
  renderMinimap();
  renderSparkline();
  state.tourTransitioning = false;
  positionTourBanner({ animate: wasOpen });
}

function buildRealShowcaseOverlay(key, pk, s) {
  if (!pk || !s) return null;
  if (key === "clean") {
    const u = pk.userMarkers[0];
    const llm = pk.llmEvents[0];
    const tool = pk.toolEvents[0];
    const ids = new Set([u?._id, llm?._id, tool?._id].filter(Boolean));
    const annos = [];
    if (u) annos.push({ kind: "event", ev: u, rail: "top", badge: "1", label: "User prompt", sub: u.user_msg_tokens != null ? `${u.user_msg_tokens} tokens` : `Turn ${u.turn_idx + 1}`, color: "#a78bfa", clickEv: u });
    if (llm) annos.push({ kind: "event", ev: llm, rail: "top", badge: "2", label: `LLM · ${llm.model}`, sub: `${fmtDur(llm.duration_ms)}`, color: "#60a5fa", clickEv: llm });
    if (tool) annos.push({ kind: "event", ev: tool, rail: "bottom", badge: "3", label: `Tool · ${tool.name}`, sub: `${fmtDur(tool.duration_ms)}`, color: "#34d399", clickEv: tool });
    return { overlay: { dimOthers: false, highlightEventIds: ids, primaryEventIds: ids, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null }, focus: s.turns[0] ? [s.turns[0]._u1, s.turns[0]._u2, 0.14] : null };
  }
  if (key === "parallel") {
    const multi = [...pk.batchBoxes].filter((b) => b.children.length >= 2).sort((a, b) => b.children.length - a.children.length);
    const bb = multi[0];
    if (!bb) return null;
    const reqLlm = pk.llmEvents.find((e) => e.message_id && e.message_id === bb.batch?.request_id);
    const ids = new Set([reqLlm?._id, ...bb.children.map((c) => c._id)].filter(Boolean));
    const annos = [];
    if (reqLlm) annos.push({ kind: "event", ev: reqLlm, rail: "top", badge: "1", label: `Requests ${bb.children.length} tools`, sub: `${reqLlm.model} · ${fmtDur(reqLlm.duration_ms)}`, color: "#60a5fa", clickEv: reqLlm });
    const sumMs = bb.children.reduce((a, c) => a + (c.duration_ms || 0), 0);
    annos.push({ kind: "batch", batchBox: bb, rail: "bottom", badge: "2", label: `${bb.children.length} parallel tools`, sub: `${fmtDur(bb.batch.duration_ms)} wall vs ${fmtDur(sumMs)} sum`, color: "#34d399", clickEv: bb.children[0] });
    const u1 = reqLlm?._u1 != null ? Math.min(reqLlm._u1, bb._u1) : bb._u1;
    const u2 = reqLlm?._u2 != null ? Math.max(reqLlm._u2, bb._u2) : bb._u2;
    return { overlay: { dimOthers: true, highlightEventIds: ids, primaryEventIds: new Set(bb.children.map((c) => c._id)), highlightTurns: [], highlightBatches: [{ requestId: bb.batch.request_id, color: "#34d399" }], annotations: annos, sparkCompaction: null }, focus: [u1, u2, 0.25] };
  }
  if (key === "compaction") {
    const ordered = [...pk.llmEvents].filter((e) => (e.tokens?.prompt || 0) > 0).sort((a, b) => a.start_ms - b.start_ms);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1], curr = ordered[i];
      const p0 = prev.tokens.prompt, p1 = curr.tokens.prompt;
      const dropPct = p0 > 0 ? ((p0 - p1) / p0) * 100 : 0;
      if (p0 >= 10000 && dropPct >= 30) {
        const dropLabel = `${fmtTok(p0)} → ${fmtTok(p1)} (−${Math.round(dropPct)}%)`;
        const ids = new Set([prev._id, curr._id]);
        const annos = [
          { kind: "event", ev: prev, rail: "top", badge: "1", label: `Before: ${fmtTok(p0)}`, sub: `${prev.model} · prompt peak`, color: "#60a5fa", clickEv: prev },
          { kind: "event", ev: curr, rail: "bottom", badge: "2", label: `After: ${fmtTok(p1)} (−${Math.round(dropPct)}%)`, sub: "Context compacted", color: "#facc15", clickEv: curr },
        ];
        return {
          overlay: {
            dimOthers: true,
            highlightEventIds: ids,
            primaryEventIds: ids,
            highlightTurns: [],
            highlightBatches: [],
            annotations: annos,
            sparkCompaction: { fromMsgId: prev.message_id, toMsgId: curr.message_id, label: dropLabel },
          },
          focus: [Math.min(prev._u1, curr._u1), Math.max(prev._u2, curr._u2), 0.3],
        };
      }
    }
    return null;
  }
  if (key === "multimodel") {
    const ordered = [...pk.llmEvents].sort((a, b) => a.start_ms - b.start_ms);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1], curr = ordered[i];
      if (prev.model && curr.model && prev.model !== curr.model) {
        const ids = new Set([prev._id, curr._id]);
        const cacheStr = curr.tokens?.cached_pct != null ? `${curr.tokens.cached_pct.toFixed(0)}% cached` : "cache reset";
        const annos = [
          { kind: "event", ev: prev, rail: "top", badge: "1", label: prev.model, sub: `${fmtDur(prev.duration_ms)}`, color: "#60a5fa", clickEv: prev },
          { kind: "event", ev: curr, rail: "bottom", badge: "2", label: `Switched → ${curr.model}`, sub: cacheStr, color: "#facc15", clickEv: curr },
        ];
        return { overlay: { dimOthers: true, highlightEventIds: ids, primaryEventIds: ids, highlightTurns: [], highlightBatches: [], annotations: annos, sparkCompaction: null }, focus: [Math.min(prev._u1, curr._u1), Math.max(prev._u2, curr._u2), 0.3] };
      }
    }
    return null;
  }
  if (key === "failures") {
    const fail = [...pk.allEvents].filter((e) => e._cat === "failed").sort((a, b) => a.start_ms - b.start_ms)[0];
    if (!fail) return null;
    const label = fail._type === "tool" ? `Failed: ${fail.name}` : `LLM failed: ${fail.status_code || fail.result}`;
    return { overlay: { dimOthers: false, highlightEventIds: new Set([fail._id]), primaryEventIds: new Set([fail._id]), highlightTurns: [], highlightBatches: [], annotations: [{ kind: "event", ev: fail, rail: "top", badge: "!", label, sub: `${fmtDur(fail.duration_ms)} · use ◀/▶ for more`, color: "#f87171", clickEv: fail }], sparkCompaction: null }, focus: null };
  }
  if (key === "cancelled") {
    const cancel = [...pk.allEvents].filter((e) => e._cat === "cancelled").sort((a, b) => a.start_ms - b.start_ms)[0];
    if (!cancel) return null;
    const label = cancel._type === "llm" ? `Cancelled (${cancel.result})` : `Cancelled: ${cancel.name || "tool"}`;
    return { overlay: { dimOthers: false, highlightEventIds: new Set([cancel._id]), primaryEventIds: new Set([cancel._id]), highlightTurns: [], highlightBatches: [], annotations: [{ kind: "event", ev: cancel, rail: "top", badge: "■", label, sub: `${fmtDur(cancel.duration_ms)} · user stopped`, color: "#fbbf24", clickEv: cancel }], sparkCompaction: null }, focus: null };
  }
  return null;
}

async function launchRealShowcase(key, cycleNext = false) {
  const spec = REAL_SHOWCASES.find((x) => x.key === key);
  if (!spec) return;
  state.tourMode = "real";
  if (state.realShowcaseKey !== key) {
    state.realShowcaseKey = key;
    state.realShowcaseIdx = 0;
  } else if (cycleNext) {
    state.realShowcaseIdx++;
  }

  $("filterForm").reset();
  $("filterError").style.display = "none";
  $("fSql").value = spec.sql;
  $("fSort").value = spec.sort;
  $("fOrder").value = spec.order;
  state.selectedCategories.clear();
  if (spec.highlightCat) state.selectedCategories.add(spec.highlightCat);

  switchTab("timeline");
  await loadSessions(0);
  if (!state.sessions.length) {
    state.tourOverlay = null;
    state.tourDragged = false;
    updateTourFocusClass();
    const banner = $("tourBanner");
    const wasOpen = banner.classList.contains("open") && !!banner.style.top;
    banner.classList.add("open");
    $("tourBadge").textContent = `Example: ${spec.pill}`;
    $("tourTitle").textContent = spec.title;
    $("tourDots").style.display = "none";
    $("tourText").innerHTML = `No sessions in the currently indexed shards matched <code>${esc(spec.sql)}</code>. Index more shards or try another showcase.`;
    $("tourPrevBtn").style.display = "none";
    $("tourNextBtn").style.display = "none";
    $("tourRealNextBtn").style.display = "none";
    $("tourCloseBtn").title = "Exit guided tour";
    positionTourBanner({ animate: wasOpen });
    return;
  }
  const pick = state.sessions[state.realShowcaseIdx % state.sessions.length];
  await selectSession(pick.session_id, true);
  if (!spec.highlightCat) setRightPane("spark");

  const banner = $("tourBanner");
  const wasOpen = banner.classList.contains("open") && !!banner.style.top;
  state.tourDragged = false;
  const built = buildRealShowcaseOverlay(key, state.packed, state.session);
  state.tourOverlay = built?.overlay || null;
  updateTourFocusClass();
  state.tourTransitioning = true;
  if (built?.focus && built.focus[0] != null && built.focus[1] != null) {
    focusRange(built.focus[0], built.focus[1], built.focus[2] ?? 0.2);
  }
  renderMinimap();
  renderTimeline();
  renderSparkline();
  state.tourTransitioning = false;

  banner.classList.add("open");
  $("tourBadge").textContent = `Example ${(state.realShowcaseIdx % state.sessions.length) + 1}/${state.sessions.length}: ${spec.pill}`;
  $("tourTitle").textContent = spec.title;
  $("tourDots").style.display = "none";
  $("tourText").innerHTML = spec.guide.replace(/^<b>[^<]+:<\/b>\s*/i, "");
  $("tourPrevBtn").style.display = "none";
  $("tourNextBtn").style.display = "none";
  $("tourRealNextBtn").style.display = state.sessions.length > 1 ? "" : "none";
  $("tourCloseBtn").title = "Exit guided tour";
  positionTourBanner({ animate: wasOpen });
}

function renderRealShowcases() {
  const grid = $("realShowcaseGrid");
  if (!grid) return;
  grid.innerHTML = REAL_SHOWCASES.map((s) => `
    <button type="button" class="tut-showcase" data-skey="${esc(s.key)}">
      <div class="st"><span>${esc(s.title)}</span></div>
      <div class="sd">${esc(s.desc)}</div>
      <div class="mono" style="font-size:10.5px;color:var(--accent);margin-top:2px">WHERE ${esc(s.sql)}</div>
    </button>
  `).join("");
  grid.querySelectorAll(".tut-showcase").forEach((btn) => {
    btn.onclick = () => launchRealShowcase(btn.dataset.skey, false);
  });
}

$("startMockTourBtn").onclick = () => startMockTour(0);
$("startMockTourBtn2").onclick = () => startMockTour(0);
$("jumpRealShowcasesBtn").onclick = () => $("realShowcasesSection").scrollIntoView({ behavior: "smooth" });
$("tourPrevBtn").onclick = () => { if (state.tourMode === "mock" && state.tourStep > 0) { state.tourStep--; applyMockTourStep(); } };
$("tourNextBtn").onclick = () => {
  if (state.tourMode !== "mock") return;
  if (state.tourStep < MOCK_TOUR_STEPS.length - 1) { state.tourStep++; applyMockTourStep(); }
  else launchRealShowcase("clean", false);
};
$("tourRealNextBtn").onclick = () => { if (state.realShowcaseKey) launchRealShowcase(state.realShowcaseKey, true); };
$("tourBackTutBtn").onclick = () => switchTab("tutorial");
$("tourCloseBtn").onclick = () => closeTourBanner();

// Drag-to-move floating tutorial card via its header bar.
{
  const banner = $("tourBanner");
  const head = $("tourHead");
  head.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const rect = banner.getBoundingClientRect();
    const offX = e.clientX - rect.left;
    const offY = e.clientY - rect.top;
    state.tourDragged = true;
    banner.style.left = `${rect.left}px`;
    banner.style.top = `${rect.top}px`;
    banner.style.bottom = "auto";
    banner.classList.remove("tour-animated", "has-pointer");
    banner.classList.add("dragging");
    const onMove = (mv) => {
      const x = clamp(mv.clientX - offX, 12, Math.max(12, window.innerWidth - rect.width - 12));
      const y = clamp(mv.clientY - offY, 12, Math.max(12, window.innerHeight - rect.height - 12));
      banner.style.left = `${x}px`;
      banner.style.top = `${y}px`;
    };
    const onUp = () => {
      banner.classList.remove("dragging");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
  window.addEventListener("resize", () => {
    positionTourBanner({ animate: false });
  });
  $("timelineWrap").addEventListener("scroll", () => {
    if (state.tourMode && !state.tourDragged) positionTourBanner({ animate: false });
  }, { passive: true });
}
document.querySelectorAll(".tut-metric-jump").forEach((btn) => {
  btn.onclick = () => { switchTab("metrics"); runMetric(btn.dataset.metric); };
});

