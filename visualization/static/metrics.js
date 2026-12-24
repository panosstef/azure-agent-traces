// ---------------------------------------------------------------------------
// On-demand metrics
// ---------------------------------------------------------------------------

function renderMetricButtons() {
  const grid = $("metricGrid");
  grid.innerHTML = state.meta.metrics.map((m) => `
    <button class="m-btn" data-mid="${esc(m.id)}">
      <span class="t">${esc(m.title)}</span>
      <span class="pill" style="align-self:flex-start;margin-top:2px">${m.scope === "session" ? "Selected session" : "Filtered sessions"}</span>
    </button>
  `).join("");
  grid.querySelectorAll(".m-btn").forEach((b) => {
    b.onclick = () => runMetric(b.dataset.mid);
  });
}

async function runMetric(mid) {
  state.activeMetric = mid;
  document.querySelectorAll(".m-btn").forEach((b) => b.classList.toggle("active", b.dataset.mid === mid));
  const out = $("metricOutput");
  out.innerHTML = `<div class="empty">Computing metric…</div>`;
  const p = currentFilterParams();
  if (state.selectedId) p.set("session_id", state.selectedId);
  let res;
  try {
    res = await fetchJson(`/api/metrics/${encodeURIComponent(mid)}?${p}`);
  } catch (err) {
    out.innerHTML = `<div class="sql-err" style="display:block">${esc(err.message)}</div>`;
    return;
  }

  let html = `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
    <div><strong>${esc(res.title)}</strong> <span class="pill">${res.elapsed_ms} ms</span></div>
    ${res.table ? `<button id="csvBtn">Export CSV</button>` : ""}
  </div>`;
  if (res.summary?.length) {
    html += `<div class="kpi-row" style="margin-bottom:12px">${res.summary.map((s) =>
      `<div class="kpi"><div class="k">${esc(s.label)}</div><div class="v">${esc(s.value)}</div></div>`
    ).join("")}</div>`;
  }
  if (res.chart && res.chart.labels?.length) {
    html += `<div class="card" style="margin-bottom:12px"><h3>${esc(res.chart.title)}</h3>${renderBarChart(res.chart)}</div>`;
  }
  if (res.table && res.table.rows?.length) {
    html += `<div class="card" style="overflow-x:auto"><table class="tbl"><thead><tr>${
      res.table.columns.map((c) => `<th>${esc(c)}</th>`).join("")
    }</tr></thead><tbody>${
      res.table.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")
    }</tbody></table></div>`;
  }
  out.innerHTML = html;

  if (res.table && $("csvBtn")) {
    $("csvBtn").onclick = () => {
      const lines = [res.table.columns, ...res.table.rows].map((r) =>
        r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")
      ).join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([lines], { type: "text/csv" }));
      a.download = `${res.id}.csv`;
      a.click();
    };
  }
}

function renderBarChart(chart) {
  const maxV = Math.max(...chart.values, 1);
  const ROW = 24, LBL_W = 190, BAR_W = 460, VAL_W = 90;
  const H = chart.labels.length * ROW + 12;
  const W = LBL_W + BAR_W + VAL_W;
  let bars = "";
  chart.labels.forEach((lbl, i) => {
    const v = chart.values[i];
    const y = 6 + i * ROW;
    const w = Math.max(2, (v / maxV) * BAR_W);
    bars += `<text x="${LBL_W - 8}" y="${y + 15}" text-anchor="end" fill="var(--text)" font-size="11.5">${esc(String(lbl).slice(0, 28))}</text>`;
    bars += `<rect x="${LBL_W}" y="${y + 3}" width="${w}" height="16" rx="3" fill="var(--accent)"/>`;
    bars += `<text x="${LBL_W + w + 6}" y="${y + 15}" fill="var(--muted)" font-size="11">${v.toLocaleString()} ${esc(chart.unit || "")}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:${W}px;display:block">${bars}</svg>`;
}

