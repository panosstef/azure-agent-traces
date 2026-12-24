function eventCategory(ev) {
  if (ev._type === "user") return "user";
  if (ev._type === "idle") return "idle";
  if (ev._type === "llm") {
    if (ev.result === "Failure" || ev.result === "UserFault") return "failed";
    if (ev.result === "UserCancel") return "cancelled";
    return ev.initiator_type === "user" ? "llm_user" : "llm_agent";
  }
  if (ev._type === "tool") {
    if (ev.status === 2) return "failed";
    if (ev.status === 1) return "tool_ok";
    return "cancelled";
  }
  return "";
}

async function getRawSession() {
  if (!state.selectedId) return null;
  if (!state.rawSession || state.rawSession.session_id !== state.selectedId) {
    state.rawSession = await fetchJson(`/api/session/${encodeURIComponent(state.selectedId)}/raw`);
  }
  return state.rawSession;
}

function formatJson(obj, collapseMeta = false) {
  return JSON.stringify(
    obj,
    (k, v) => (collapseMeta && k === "message_metadata" && Array.isArray(v) ? `[${v.length} segments collapsed]` : v),
    2
  );
}

// Serialize JSON to escaped HTML, wrapping any target object reference in <mark class="json-hl">.
function renderJsonHtml(root, targets, collapseMeta = false) {
  const out = [];
  function walk(val, depth) {
    const isTarget = targets != null && val != null && typeof val === "object" && targets.has(val);
    if (isTarget) out.push(`<mark class="json-hl">`);
    if (val === null || typeof val !== "object") {
      out.push(esc(JSON.stringify(val)));
    } else if (Array.isArray(val)) {
      if (!val.length) {
        out.push("[]");
      } else {
        const pad = "  ".repeat(depth + 1);
        out.push("[\n");
        for (let i = 0; i < val.length; i++) {
          out.push(pad);
          walk(val[i], depth + 1);
          out.push(i < val.length - 1 ? ",\n" : "\n");
        }
        out.push("  ".repeat(depth) + "]");
      }
    } else {
      const keys = Object.keys(val);
      if (!keys.length) {
        out.push("{}");
      } else {
        const pad = "  ".repeat(depth + 1);
        out.push("{\n");
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const v = val[k];
          out.push(pad + esc(JSON.stringify(k)) + ": ");
          if (collapseMeta && k === "message_metadata" && Array.isArray(v)) {
            out.push(esc(JSON.stringify(`[${v.length} segments collapsed]`)));
          } else {
            walk(v, depth + 1);
          }
          out.push(i < keys.length - 1 ? ",\n" : "\n");
        }
        out.push("  ".repeat(depth) + "}");
      }
    }
    if (isTarget) out.push("</mark>");
  }
  walk(root, 0);
  return out.join("");
}

function getSelectedCategoryEvents() {
  if (!state.selectedCategories.size) return [];
  return state.timelineEvents
    .filter((ev) => state.selectedCategories.has(eventCategory(ev)))
    .sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0));
}

function getHighlightTargets(raw) {
  if (!raw) return null;
  const set = new Set();
  if (state.selectedCategories.size > 0) {
    for (const ev of getSelectedCategoryEvents()) {
      const seg = ev._type === "idle" ? (raw.turns?.[ev.before_turn] ?? null) : extractRawSegment(raw, ev);
      if (seg) set.add(seg);
    }
    return set.size ? set : null;
  }
  if (state.selectedEvent) {
    const seg = state.selectedEvent._type === "idle"
      ? (raw.turns?.[state.selectedEvent.before_turn] ?? null)
      : extractRawSegment(raw, state.selectedEvent);
    if (seg) set.add(seg);
  }
  return set.size ? set : null;
}

function scrollHighlightIntoView(container) {
  const mark = container.querySelector("mark.json-hl");
  if (mark) mark.scrollIntoView({ block: "center", behavior: "smooth" });
}

async function renderInlineConvoJson() {
  const pre = $("inlineJsonPre");
  if (!state.selectedId) { pre.textContent = "Select a session to view JSON."; return; }
  if (!state.rawSession || state.rawSession.session_id !== state.selectedId) {
    pre.textContent = "Loading raw JSON…";
  }
  const raw = await getRawSession();
  if (!raw) return;
  const targets = getHighlightTargets(raw);
  pre.innerHTML = renderJsonHtml(raw, targets, $("inlineCompactMeta").checked);
  scrollHighlightIntoView(pre);
}

function updateLegendCounts() {
  const counts = {};
  for (const ev of state.timelineEvents) {
    const c = eventCategory(ev);
    counts[c] = (counts[c] || 0) + 1;
  }
  document.querySelectorAll("#legendBar .leg-chip[data-cat]").forEach((btn) => {
    const n = counts[btn.dataset.cat] || 0;
    btn.querySelector(".cnt").textContent = state.session ? `(${n})` : "";
    btn.classList.toggle("zero", !!state.session && n === 0);
    btn.classList.toggle("active", state.selectedCategories.has(btn.dataset.cat));
  });
  $("legClearBtn").style.display = state.selectedCategories.size > 0 ? "inline-flex" : "none";
}

function applyTimelineCategoryHighlight() {
  const wrap = $("timelineWrap");
  const active = state.selectedCategories.size > 0;
  const matched = active ? getSelectedCategoryEvents() : [];
  const activeEv = matched[state.matchIdx] || null;
  const tourHl = !active ? state.tourOverlay : null;
  wrap.querySelectorAll(".ev-rect").forEach((rect) => {
    rect.classList.remove("linked", "active-match", "tour-dimmed");
    if (!active) {
      rect.classList.remove("selected", "dimmed");
      if (tourHl && tourHl.dimOthers && !tourHl.highlightEventIds.has(rect.dataset.eid)) {
        rect.classList.add("tour-dimmed");
      }
      if (state.selectedEvent && rect.dataset.eid === state.selectedEvent._id) {
        rect.classList.add("selected");
        const linkId = state.selectedEvent.message_id || state.selectedEvent.request_id;
        if (linkId) {
          wrap.querySelectorAll(`.ev-rect[data-mid="${CSS.escape(linkId)}"], .ev-rect[data-rid="${CSS.escape(linkId)}"]`)
            .forEach((r) => { if (r !== rect) r.classList.add("linked"); });
        }
      }
      return;
    }
    const match = state.selectedCategories.has(rect.dataset.cat);
    rect.classList.toggle("selected", match);
    rect.classList.toggle("dimmed", !match);
    if (activeEv && rect.dataset.eid === activeEv._id) rect.classList.add("active-match");
  });
}

function updateMatchNav(matched) {
  const nav = $("matchNav");
  if (!state.selectedCategories.size || !matched.length) {
    nav.style.display = "none";
    return;
  }
  if (state.matchIdx >= matched.length) state.matchIdx = 0;
  if (state.matchIdx < 0) state.matchIdx = matched.length - 1;
  nav.style.display = "inline-flex";
  $("matchCounter").textContent = `${state.matchIdx + 1} / ${matched.length}`;
}

function stepMatch(delta) {
  const matched = getSelectedCategoryEvents();
  if (!matched.length) return;
  state.matchIdx = (state.matchIdx + delta + matched.length) % matched.length;
  updateMatchNav(matched);
  focusEvent(matched[state.matchIdx]);
  renderMinimap();
}

async function applyCategorySelection(autoFocus = false) {
  updateLegendCounts();
  const matched = getSelectedCategoryEvents();
  if (autoFocus) state.matchIdx = 0;
  updateMatchNav(matched);
  if (autoFocus && matched.length) {
    focusEvent(matched[state.matchIdx]);
  } else {
    applyTimelineCategoryHighlight();
  }
  renderMinimap();

  const el = $("inspectorDetail");
  if (!state.selectedCategories.size) {
    $("inspectorTitle").textContent = "Event inspector";
    $("evFocusBtn").style.display = "none";
    $("evJsonBtn").style.display = "none";
    $("evJsonCopyBtn").style.display = "none";
    $("evJsonScopeBtn").style.display = "none";
    $("evCompactMetaLbl").style.display = "none";
    el.innerHTML = `<span style="color:var(--muted)">Select a timeline bar to inspect it.</span>`;
    if (state.rightPane === "json") renderInlineConvoJson();
    return;
  }

  const hasTools = matched.some((ev) => ev._type === "tool");
  $("inspectorTitle").textContent = `Selected JSON (${matched.length} match${matched.length === 1 ? "" : "es"})`;
  $("evFocusBtn").style.display = "none";
  $("evJsonBtn").style.display = "none";
  $("evJsonScopeBtn").style.display = hasTools ? "inline-block" : "none";
  $("evJsonScopeBtn").textContent = state.toolJsonBatch ? "Scope: tool batch" : "Scope: tool call";
  $("evCompactMetaLbl").style.display = matched.length ? "inline-flex" : "none";
  $("evJsonCopyBtn").style.display = matched.length ? "inline-block" : "none";

  if (!matched.length) {
    el.innerHTML = `<span style="color:var(--muted)">No events match the selected filters.</span>`;
    if (state.rightPane === "json") renderInlineConvoJson();
    return;
  }

  el.innerHTML = `<span style="color:var(--muted)">Loading raw JSON…</span>`;
  const raw = await getRawSession();
  if (!raw || !state.selectedCategories.size) return;

  // Deduplicate exact object references (e.g. User prompt + LLM user turn, or parallel calls in Tool Batch scope).
  const seen = new Set();
  const items = [];
  for (const ev of matched) {
    const seg = extractRawSegment(raw, ev);
    if (!seg || (typeof seg === "object" && seen.has(seg))) continue;
    if (typeof seg === "object") seen.add(seg);
    items.push(seg);
  }
  const text = formatJson(items, $("evCompactMeta").checked);
  el.innerHTML = `<pre class="json-pre">${esc(text)}</pre>`;
  $("evJsonCopyBtn").onclick = () => copyText(text, $("evJsonCopyBtn"));
  if (state.rightPane === "json") renderInlineConvoJson();
}

function extractRawSegment(raw, ev) {
  if (!raw || !ev) return null;
  const turn = raw.turns?.[ev.turn_idx];
  if (ev._type === "llm") return turn?.llm_calls?.[ev.idx] ?? null;
  if (ev._type === "tool") {
    const batch = turn?.tool_batches?.[ev.batch.idx];
    return state.toolJsonBatch ? batch : (batch?.function_calls?.[ev.fc_idx] ?? batch);
  }
  if (ev._type === "user") return turn?.llm_calls?.[ev.llm_idx] ?? turn ?? null;
  if (ev._type === "idle") {
    return {
      derived_gap: "inter-turn user idle",
      before_turn: ev.before_turn,
      start_ms: ev.start_ms,
      end_ms: ev.end_ms,
      duration_ms: ev.duration_ms,
    };
  }
  return null;
}

function renderHeader() {
  const s = state.session;
  let llmCnt = 0, toolCnt = 0, failCnt = 0, pTok = 0, cTok = 0, caTok = 0;
  const models = new Set();
  for (const t of s.turns) {
    for (const c of t.llm_calls) {
      llmCnt++; models.add(c.model);
      if (c.result !== "Success") failCnt++;
      pTok += c.tokens?.prompt || 0; cTok += c.tokens?.completion || 0; caTok += c.tokens?.cached || 0;
    }
    for (const b of t.tool_batches) {
      for (const fc of b.function_calls) { toolCnt++; if (fc.status === 2) failCnt++; }
    }
  }
  const idleMs = s.user_gaps.reduce((a, g) => a + g.duration_ms, 0);
  const cachePct = pTok > 0 ? `${(caTok * 100 / pTok).toFixed(1)}%` : "-";
  $("convoHeader").innerHTML = `
    <div class="stat" ${tipAttr("Anonymized session identifier from the trace shard.")}><span class="k">Session</span><span class="v mono">${esc(s.session_id)}</span></div>
    <div class="stat" ${tipAttr("UTC partition date (YYYY-MM-DD) of the session.")}><span class="k">Date</span><span class="v">${esc(s.date)}</span></div>
    <div class="stat" ${tipAttr("End-to-end elapsed time from the start of Turn 1 to the end of the final turn (including user idle gaps).")}><span class="k">Wall clock</span><span class="v">${fmtDur(s.wall_ms)}</span></div>
    <div class="stat" ${tipAttr("Sum of idle gaps between the end of one turn and the start of the next user turn.")}><span class="k">User idle</span><span class="v" style="color:var(--idle)">${fmtDur(idleMs)}</span></div>
    <div class="stat" ${tipAttr("User turns, LLM calls, and tool calls.")}><span class="k">Turns / LLM / tools</span><span class="v">${s.turns.length} / ${llmCnt} / ${toolCnt}</span></div>
    <div class="stat" ${tipAttr(`Summed across all LLM calls: ${pTok.toLocaleString()} prompt tokens (${caTok.toLocaleString()} cached), ${cTok.toLocaleString()} completion tokens.`)}><span class="k">Prompt / comp / cache</span><span class="v">${fmtTok(pTok)} / ${fmtTok(cTok)} / ${cachePct}</span></div>
    <div class="stat" ${tipAttr("Distinct anonymized model labels invoked during this session.")}><span class="k">Models</span><span class="v">${esc([...models].join(", ") || "-")}</span></div>
    <div class="stat" ${tipAttr("Non-Success LLM calls plus tool calls with status = 2 (failure/timeout).")}><span class="k">Errors</span><span class="v" style="color:${failCnt ? "var(--err)" : "var(--tool-ok)"}">${failCnt}</span></div>
  `;
}


let modalFullJson = "";
async function renderConvoJsonModal() {
  const raw = await getRawSession();
  if (!raw) return;
  modalFullJson = formatJson(raw, false);
  const targets = getHighlightTargets(raw);
  $("jsonModalTitle").textContent = `Raw JSON · ${raw.session_id}`;
  $("jsonModalMeta").textContent = `${(modalFullJson.length / 1024).toFixed(1)} KB`;
  $("jsonModalPre").innerHTML = renderJsonHtml(raw, targets, $("jsonCompactMeta").checked);
  scrollHighlightIntoView($("jsonModalPre"));
}

$("convoJsonBtn").onclick = async () => {
  if (!state.selectedId) return;
  $("jsonModal").classList.add("open");
  $("jsonModalPre").textContent = "Loading raw JSON…";
  const raw = await getRawSession();
  if (!raw) return;
  // Auto-collapse verbose message_metadata arrays when raw JSON exceeds 1.5 MB so DOM stays responsive.
  const fullLen = JSON.stringify(raw).length;
  $("jsonCompactMeta").checked = fullLen > 1_500_000;
  await renderConvoJsonModal();
};
$("jsonCompactMeta").onchange = renderConvoJsonModal;
$("jsonCopyBtn").onclick = () => copyText($("jsonModalPre").textContent, $("jsonCopyBtn"));
$("jsonDownloadBtn").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([modalFullJson], { type: "application/json" }));
  a.download = `${state.selectedId || "session"}.json`;
  a.click();
};
$("jsonCloseBtn").onclick = () => $("jsonModal").classList.remove("open");
$("jsonModal").onclick = (e) => { if (e.target === $("jsonModal")) $("jsonModal").classList.remove("open"); };

