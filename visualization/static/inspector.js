function formatTooltip(ev, s0) {
  if (ev._type === "idle") {
    return `<strong>User idle / typing</strong><br>Before Turn ${ev.before_turn + 1}<br>Duration: <b>${fmtDur(ev.duration_ms)}</b><br>Offset: +${fmtDur(ev.start_ms - s0)}`;
  }
  if (ev._type === "user") {
    return `<strong>User prompt (turn ${ev.turn_idx + 1})</strong><br>UserMessage tokens: ${ev.user_msg_tokens ?? "-"}<br>Model: ${esc(ev.model)}<br>Offset: +${fmtDur(ev.start_ms - s0)}`;
  }
  if (ev._type === "llm") {
    const tk = ev.tokens || {};
    return `<strong>LLM call · ${esc(ev.model)}</strong> (${esc(ev.initiator_type)})<br>
      Result: ${esc(ev.result)} (${esc(ev.status_code)})<br>
      Duration: <b>${fmtDur(ev.duration_ms)}</b> · Offset: +${fmtDur(ev.start_ms - s0)}<br>
      Prompt: ${fmtTok(tk.prompt)} · Comp: ${fmtTok(tk.completion)} · Cache: ${tk.cached_pct != null ? tk.cached_pct.toFixed(1) + "%" : "-"}`;
  }
  const st = ev.status === 1 ? "Success" : ev.status === 2 ? "Failure/Timeout" : `Status ${ev.status}`;
  return `<strong>Tool · ${esc(ev.name)}</strong><br>
    Status: <b>${st}</b> · Duration: <b>${fmtDur(ev.duration_ms)}</b><br>
    Batch wall: ${fmtDur(ev.batch.duration_ms)} (${ev.batch.function_calls.length} parallel call${ev.batch.function_calls.length > 1 ? "s" : ""})<br>
    Offset: +${fmtDur(ev.start_ms - s0)}`;
}

const SEG_COLORS = {
  System: "#64748b", History: "#6366f1", FunctionCalls: "#10b981", Context: "#06b6d4",
  UserMessage: "#a78bfa", IdeState: "#f59e0b", RepositoryWideCustomInstructions: "#ec4899",
  AgentSkillsInstructions: "#84cc16", PathSpecificCustomInstructions: "#f97316",
};

async function renderInspector(ev, s0) {
  const el = $("inspectorDetail");
  $("inspectorTitle").textContent = "Event inspector";
  $("evFocusBtn").style.display = "inline-block";
  $("evJsonBtn").style.display = "inline-block";
  $("evJsonBtn").textContent = state.showEventJson ? "Summary" : "Raw JSON";
  $("evJsonCopyBtn").style.display = state.showEventJson ? "inline-block" : "none";
  $("evCompactMetaLbl").style.display = (state.showEventJson && (ev._type === "llm" || ev._type === "user")) ? "inline-flex" : "none";
  $("evJsonScopeBtn").style.display = (state.showEventJson && ev._type === "tool") ? "inline-block" : "none";
  $("evJsonScopeBtn").textContent = state.toolJsonBatch ? "Scope: tool batch" : "Scope: tool call";

  if (state.showEventJson) {
    el.innerHTML = `<span style="color:var(--muted)">Loading raw JSON…</span>`;
    const raw = await getRawSession();
    if (state.selectedEvent !== ev) return;
    const seg = extractRawSegment(raw, ev);
    const text = formatJson(seg, $("evCompactMeta").checked);
    el.innerHTML = `<pre class="json-pre">${esc(text)}</pre>`;
    $("evJsonCopyBtn").onclick = () => copyText(text, $("evJsonCopyBtn"));
    return;
  }

  if (ev._type === "idle") {
    el.innerHTML = `<div class="kv">
      <span class="k">Event</span><span>User idle before turn ${ev.before_turn + 1}</span>
      <span class="k">Duration</span><span><b>${fmtDur(ev.duration_ms)}</b></span>
      <span class="k">Offset</span><span>+${fmtDur(ev.start_ms - s0)} → +${fmtDur(ev.end_ms - s0)}</span>
    </div>`;
    return;
  }
  if (ev._type === "user") {
    el.innerHTML = `<div class="kv">
      <span class="k">Event</span><span>User prompt (turn ${ev.turn_idx + 1})</span>
      <span class="k">Started</span><span class="mono">${new Date(ev.start_ms).toISOString()} (+${fmtDur(ev.start_ms - s0)})</span>
      <span class="k">UserMessage tokens</span><span>${ev.user_msg_tokens ?? "-"}</span>
      <span class="k">Model</span><span>${esc(ev.model)}</span>
      <span class="k">Message ID</span><span class="mono">${esc(ev.message_id)}</span>
    </div>`;
    return;
  }
  if (ev._type === "llm") {
    const tk = ev.tokens || {};
    const segs = Object.entries(ev.segment_tokens || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const segSum = segs.reduce((a, [, v]) => a + v, 0) || 1;
    const bar = segs.map(([k, v]) =>
      `<div style="width:${(v * 100 / segSum).toFixed(1)}%;background:${SEG_COLORS[k] || "#475569"}" title="${esc(k)}: ${v.toLocaleString()} tok"></div>`
    ).join("");
    const segTags = segs.map(([k, v]) =>
      `<span class="leg"><i class="dot" style="background:${SEG_COLORS[k] || "#475569"}"></i>${esc(k)} ${fmtTok(v)} (${(v * 100 / segSum).toFixed(0)}%)</span>`
    ).join(" ");
    el.innerHTML = `<div class="kv">
      <span class="k">LLM call</span><span>Turn ${ev.turn_idx + 1} · <b>${esc(ev.model)}</b> (${esc(ev.initiator_type)})</span>
      <span class="k">Result</span><span>${esc(ev.result)} / ${esc(ev.status_code)}</span>
      <span class="k">Timing</span><span><b>${fmtDur(ev.duration_ms)}</b> at +${fmtDur(ev.start_ms - s0)} → +${fmtDur(ev.end_ms - s0)} <span class="mono" style="color:var(--muted)">(${state.tsMode === "start" ? "started" : "ended"} ${esc(ev.timestamp)})</span></span>
      <span class="k">Tokens</span><span>Prompt <b>${fmtTok(tk.prompt)}</b> · Cached <b>${fmtTok(tk.cached)}</b> (${tk.cached_pct != null ? tk.cached_pct.toFixed(1) + "%" : "-"}) · Completion <b>${fmtTok(tk.completion)}</b></span>
      <span class="k">Message ID</span><span class="mono">${esc(ev.message_id)}</span>
    </div>
    ${segs.length ? `<div style="margin-top:8px"><div style="font-size:11px;color:var(--muted)">Prompt segments</div><div class="seg-bar">${bar}</div><div style="display:flex;flex-wrap:wrap;gap:6px 10px;font-size:11px">${segTags}</div></div>` : ""}`;
    return;
  }
  const b = ev.batch;
  const rows = b.function_calls.map((fc, i) => {
    const st = fc.status === 1 ? `<span class="pill ok">OK</span>` : fc.status === 2 ? `<span class="pill err">Fail</span>` : `<span class="pill">Status ${fc.status}</span>`;
    return `<tr style="${i === ev.fc_idx ? "background:rgba(91,156,246,.14)" : ""}">
      <td class="mono">${esc(fc.name)}</td><td>${st}</td><td class="mono">${fmtDur(fc.duration_ms)}</td>
    </tr>`;
  }).join("");
  el.innerHTML = `<div class="kv" style="margin-bottom:8px">
    <span class="k">Tool call</span><span class="mono"><b>${esc(ev.name)}</b> (Turn ${ev.turn_idx + 1})</span>
    <span class="k">Batch timing</span><span>Wall <b>${fmtDur(b.duration_ms)}</b> at +${fmtDur(ev.start_ms - s0)} → +${fmtDur(b.end_ms - s0)} <span class="mono" style="color:var(--muted)">(${state.tsMode === "start" ? "started" : "ended"} ${esc(b.timestamp)})</span> · auto_continue: ${String(b.auto_continue)}</span>
    <span class="k">Linked LLM ID</span><span class="mono">${esc(b.request_id || "-")}</span>
  </div>
  <table class="tbl"><thead><tr><th>Tool in batch</th><th>Status</th><th>Duration</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderSparkline() {
  const s = state.session;
  const calls = [];
  for (const t of s.turns) for (const c of t.llm_calls) if ((c.tokens?.prompt || 0) > 0) calls.push(c);
  const el = $("sparklineWrap");
  if (!calls.length) { el.innerHTML = `<span style="color:var(--muted)">No token data for this session.</span>`; return; }

  const W = 420, H = 155, PL = 16, PR = 98, PT = 22, PB = 22;
  const plotW = W - PL - PR, plotH = H - PT - PB;
  const maxP = Math.max(...calls.map((c) => c.tokens.prompt), 1);
  const xAt = (i) => calls.length > 1 ? PL + (i * plotW) / (calls.length - 1) : PL + plotW / 2;
  const yAt = (v) => PT + plotH - (v / maxP) * plotH;

  const ptsP = calls.map((c, i) => `${xAt(i)},${yAt(c.tokens.prompt)}`).join(" ");
  const ptsC = calls.map((c, i) => `${xAt(i)},${yAt(c.tokens.cached || 0)}`).join(" ");
  const last = calls[calls.length - 1];
  const lastX = xAt(calls.length - 1);
  let yP = yAt(last.tokens.prompt);
  let yC = yAt(last.tokens.cached || 0);
  if (Math.abs(yC - yP) < 13) {
    if (yP <= yC) {
      yP = Math.max(PT + 4, yP - 6);
      yC = Math.min(H - PB - 2, yP + 13);
    } else {
      yC = Math.max(PT + 4, yC - 6);
      yP = Math.min(H - PB - 2, yC + 13);
    }
  }
  const series = calls.length > 1
    ? `<polyline fill="none" stroke="var(--llm-user)" stroke-width="2" points="${ptsP}"/>
      <polyline fill="none" stroke="var(--tool-ok)" stroke-width="1.8" stroke-dasharray="4 2" points="${ptsC}"/>`
    : `<circle cx="${lastX}" cy="${yAt(last.tokens.prompt)}" r="3.5" fill="var(--llm-user)"/>
      <circle cx="${lastX}" cy="${yAt(last.tokens.cached || 0)}" r="3.5" fill="var(--tool-ok)"/>`;

  let sparkAnno = "";
  const sc = state.tourOverlay?.sparkCompaction;
  if (sc) {
    const i1 = calls.findIndex((c) => c.message_id === sc.fromMsgId);
    const i2 = calls.findIndex((c) => c.message_id === sc.toMsgId);
    if (i1 >= 0 && i2 >= 0) {
      const x1 = xAt(i1), y1 = yAt(calls[i1].tokens.prompt);
      const x2 = xAt(i2), y2 = yAt(calls[i2].tokens.prompt);
      const pillW = Math.min(220, Math.max(100, sc.label.length * 7.2 + 18));
      const pillX = clamp((x1 + x2) / 2 - pillW / 2, 4, W - pillW - 4);
      const pillY = clamp(Math.min(y1, y2) - 26, 2, H - 24);
      sparkAnno = `
        <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#facc15" stroke-width="2.6"/>
        <circle cx="${x1}" cy="${y1}" r="4.5" fill="#facc15" stroke="#0c0e14" stroke-width="1.5"/>
        <circle cx="${x2}" cy="${y2}" r="4.5" fill="#facc15" stroke="#0c0e14" stroke-width="1.5"/>
        <rect x="${pillX}" y="${pillY}" width="${pillW}" height="22" rx="11" fill="#131826" stroke="#facc15" stroke-width="1.2"/>
        <text x="${pillX + pillW / 2}" y="${pillY + 14.5}" text-anchor="middle" fill="#fef08a" font-size="11.5" font-weight="700">${esc(sc.label)}</text>`;
    }
  }

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;max-height:175px;display:block">
      <line x1="${PL}" y1="${PT}" x2="${W - PR}" y2="${PT}" stroke="var(--border)" stroke-opacity="0.45"/>
      <line x1="${PL}" y1="${H - PB}" x2="${W - PR}" y2="${H - PB}" stroke="var(--border)"/>
      <text x="${PL}" y="${PT - 6}" fill="var(--muted)" font-size="10">Max ${fmtTok(maxP)}</text>
      <text x="${W - PR}" y="${H - 6}" text-anchor="end" fill="var(--muted)" font-size="10">${calls.length} LLM call${calls.length === 1 ? "" : "s"}</text>
      ${series}
      ${sparkAnno}
      <text x="${lastX + 6}" y="${yP + 3}" fill="var(--llm-user)" font-size="10" font-weight="600">Prompt ${fmtTok(last.tokens.prompt)}</text>
      <text x="${lastX + 6}" y="${yC + 3}" fill="var(--tool-ok)" font-size="10" font-weight="600">Cached ${fmtTok(last.tokens.cached || 0)}</text>
    </svg>`;
}

