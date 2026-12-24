// ---------------------------------------------------------------------------
// Shard Manager modal & live background job polling
// ---------------------------------------------------------------------------


function openShardsModal() {
  $("shardsModal").classList.add("open");
  loadShards(false);
}

function closeShardsModal() {
  $("shardsModal").classList.remove("open");
}

function stopShardsPolling() {
  if (state.shardsPollTimer !== null) {
    clearTimeout(state.shardsPollTimer);
    state.shardsPollTimer = null;
  }
}

function startShardsPolling() {
  stopShardsPolling();
  const tick = async () => {
    try {
      const status = await fetchJson("/api/shards/status");
      const metaChanged = state.metaVersion !== null && status.meta_version !== state.metaVersion;
      state.metaVersion = status.meta_version;
      updateShardsJobUI(status.job);

      if (metaChanged) {
        await refreshMeta(true);
        if (state.activeMetric && state.activeMetric !== "session_deep") runMetric(state.activeMetric);
        if ($("shardsModal").classList.contains("open")) {
          await loadShards(false);
        }
      }

      if (status.job?.state === "running") {
        if ($("shardsModal").classList.contains("open") && state.shardsData) {
          renderShardsTable(state.shardsData, status.job);
        }
        state.shardsPollTimer = setTimeout(tick, 500);
      } else {
        stopShardsPolling();
        if (status.job?.state === "done" || status.job?.state === "cancelled" || status.job?.state === "error") {
          if (!metaChanged && status.job.state === "done") {
            await refreshMeta(true);
          }
          if ($("shardsModal").classList.contains("open")) {
            await loadShards(false);
          }
        }
      }
    } catch {
      state.shardsPollTimer = setTimeout(tick, 1500);
    }
  };
  state.shardsPollTimer = setTimeout(tick, 250);
}

async function loadShards(refresh = false) {
  const errEl = $("shardsRemoteErr");
  const tbody = $("shardsTableBody");
  if (refresh) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:18px">Refreshing release metadata…</td></tr>`;
  }
  try {
    const data = await fetchJson(`/api/shards${refresh ? "?refresh=1" : ""}`);
    state.shardsData = data;
    $("shardsCacheDir").textContent = data.cache_dir;
    $("shardsCacheDir").title = data.cache_dir;
    if (data.release_url) $("shardsReleaseLink").href = data.release_url;
    if (data.remote_error) {
      errEl.textContent = data.remote_error;
      errEl.style.display = "block";
    } else {
      errEl.style.display = "none";
    }
    const validRemote = new Set(data.assets.filter((a) => a.remote_available).map((a) => a.date));
    for (const d of [...state.selectedDates]) {
      if (!validRemote.has(d)) state.selectedDates.delete(d);
    }
    renderShardsTable(data, data.job);
    updateShardsJobUI(data.job);
    if (data.job?.state === "running") {
      startShardsPolling();
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#fca5a5;padding:18px">${esc(err.message)}</td></tr>`;
  }
}

function computeJobProgress(job) {
  if (!job || job.state === "idle") return { pct: 0, detail: "", label: "Idle" };
  const phase = job.phase || "";
  if (job.state === "done") return { pct: 100, detail: job.message || "Done.", label: "Done" };
  if (job.state === "cancelled") return { pct: 100, detail: job.message || "Cancelled.", label: "Cancelled" };
  if (job.state === "error") return { pct: 100, detail: job.error || job.message || "Error", label: "Error" };

  if (phase === "downloading") {
    const total = job.bytes_total || 0;
    const done = job.bytes_done || 0;
    const pct = total > 0 ? Math.min(100, (done * 100) / total) : 0;
    const speed = job.speed_bps > 0 ? ` · ${fmtBytes(job.speed_bps)}/s` : "";
    const detail = total > 0
      ? `${fmtBytes(done)} / ${fmtBytes(total)} (${pct.toFixed(1)}%)${speed}`
      : `${fmtBytes(done)}${speed}`;
    return { pct, detail, label: "Downloading" };
  }
  if (phase === "extracting") {
    const total = job.extract_total || 0;
    const done = job.extract_done || 0;
    const pct = total > 0 ? Math.min(100, (done * 100) / total) : 5;
    return { pct, detail: total > 0 ? `Extracting file ${done} / ${total}` : "Extracting archive…", label: "Extracting" };
  }
  if (phase === "indexing") {
    const total = job.index_total || 0;
    const done = job.index_done || 0;
    const pct = total > 0 ? Math.min(100, (done * 100) / total) : 5;
    return { pct, detail: total > 0 ? `Indexing shard ${done} / ${total}` : "Scanning shards…", label: "Indexing" };
  }
  return { pct: 2, detail: "Preparing…", label: "Starting" };
}

function updateShardsJobUI(job) {
  const pill = $("shardsProgressPill");
  const panel = $("shardsJobPanel");
  const phaseEl = $("shardsJobPhase");
  const msgEl = $("shardsJobMsg");
  const barEl = $("shardsJobBar");
  const detEl = $("shardsJobDetail");
  const cancelBtn = $("shardsCancelBtn");

  if (!job || job.state === "idle") {
    pill.className = "progress-pill";
    pill.textContent = "";
    panel.classList.remove("open");
    cancelBtn.style.display = "none";
    updateShardsToolbar();
    return;
  }

  const { pct, detail, label } = computeJobProgress(job);
  panel.classList.add("open");
  msgEl.textContent = job.message || label;
  barEl.style.width = `${pct.toFixed(1)}%`;
  barEl.className = "shards-progress-fill";
  phaseEl.className = "pill";
  detEl.textContent = detail;

  if (job.state === "running") {
    phaseEl.classList.add("active-phase");
    phaseEl.textContent = label;
    cancelBtn.style.display = "inline-block";
    cancelBtn.disabled = !!job.cancel_requested;
    cancelBtn.textContent = job.cancel_requested ? "Cancelling…" : "Cancel";
    pill.className = "progress-pill open";
    const pctText = job.phase === "downloading" && job.bytes_total > 0 ? ` · ${Math.round(pct)}%` : "";
    const dateText = job.current_date ? ` ${job.current_date}` : "";
    pill.innerHTML = `<span class="spinner"></span><span>${esc(label)}${esc(dateText)}${esc(pctText)}</span>`;
  } else if (job.state === "done") {
    phaseEl.classList.add("ok");
    phaseEl.textContent = "Done";
    barEl.classList.add("ok");
    cancelBtn.style.display = "none";
    pill.className = "progress-pill open ok";
    pill.textContent = "Shards ready";
  } else if (job.state === "cancelled") {
    phaseEl.classList.add("warn");
    phaseEl.textContent = "Cancelled";
    barEl.classList.add("warn");
    cancelBtn.style.display = "none";
    pill.className = "progress-pill open";
    pill.textContent = "Download cancelled";
  } else {
    phaseEl.classList.add("err");
    phaseEl.textContent = "Error";
    barEl.classList.add("err");
    cancelBtn.style.display = "none";
    pill.className = "progress-pill open err";
    pill.textContent = "Shard error";
  }
  updateShardsToolbar();
}

function updateShardsToolbar() {
  const data = state.shardsData;
  const running = data?.job?.state === "running" || $("shardsCancelBtn").style.display !== "none";
  const dlBtn = $("shardsDownloadBtn");
  const idxBtn = $("shardsIndexLocalBtn");
  const sumEl = $("shardsSelectedSummary");

  if (!data) {
    sumEl.textContent = "";
    dlBtn.disabled = true;
    idxBtn.style.display = "none";
    return;
  }

  let totalBytes = 0;
  let count = 0;
  let unindexedCount = 0;
  for (const a of data.assets) {
    if (a.status === "downloaded") unindexedCount++;
    if (state.selectedDates.has(a.date) && a.remote_available) {
      count++;
      totalBytes += a.archive_size || 0;
    }
  }
  sumEl.textContent = count > 0 ? `${count} date${count === 1 ? "" : "s"} · ${fmtBytes(totalBytes)}` : "No dates selected";
  dlBtn.disabled = running || count === 0;
  idxBtn.style.display = unindexedCount > 0 ? "inline-block" : "none";
  idxBtn.disabled = running;
}

function renderShardsTable(data, job) {
  const tbody = $("shardsTableBody");
  const isRunning = job?.state === "running";
  if (!data.assets.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:18px">No release assets found.</td></tr>`;
    updateShardsToolbar();
    return;
  }

  tbody.innerHTML = data.assets.map((a) => {
    const checked = state.selectedDates.has(a.date) ? "checked" : "";
    const cbDisabled = !a.remote_available || isRunning ? "disabled" : "";
    const isActiveDate = isRunning && job.current_date === a.date;
    let statusBadge = "";
    if (isActiveDate && job.phase) {
      const lbl = job.phase.charAt(0).toUpperCase() + job.phase.slice(1);
      statusBadge = `<span class="pill active-phase">${esc(lbl)}…</span>`;
    } else if (a.status === "indexed") {
      statusBadge = `<span class="pill ok">Indexed</span>`;
    } else if (a.status === "downloaded") {
      statusBadge = `<span class="pill warn">Downloaded</span>`;
    } else {
      statusBadge = `<span class="pill">Not downloaded</span>`;
    }

    let actionBtn = "";
    if (a.status === "not_downloaded" && a.remote_available) {
      actionBtn = `<button type="button" data-dl-date="${esc(a.date)}" ${isRunning ? "disabled" : ""}>Download</button>`;
    } else if (a.status === "downloaded") {
      actionBtn = `<button type="button" data-idx-date="${esc(a.date)}" ${isRunning ? "disabled" : ""}>Index</button>`;
    } else if (a.remote_available && $("shardsOverwrite").checked) {
      actionBtn = `<button type="button" data-dl-date="${esc(a.date)}" ${isRunning ? "disabled" : ""}>Re-fetch</button>`;
    }

    return `
      <tr>
        <td><input type="checkbox" data-sel-date="${esc(a.date)}" ${checked} ${cbDisabled}></td>
        <td class="mono">${esc(a.date)}</td>
        <td class="mono">${a.archive_size > 0 ? fmtBytes(a.archive_size) : "-"}</td>
        <td class="mono">${a.local_shards > 0 ? `${a.local_shards} (${fmtBytes(a.local_bytes)})` : "-"}</td>
        <td class="mono">${a.indexed_sessions > 0 ? a.indexed_sessions.toLocaleString() : (a.indexed_shards > 0 ? "0" : "-")}</td>
        <td>${statusBadge}</td>
        <td>${actionBtn}</td>
      </tr>`;
  }).join("");

  tbody.querySelectorAll("input[data-sel-date]").forEach((cb) => {
    cb.onchange = () => {
      if (cb.checked) state.selectedDates.add(cb.dataset.selDate);
      else state.selectedDates.delete(cb.dataset.selDate);
      updateShardsToolbar();
    };
  });
  tbody.querySelectorAll("button[data-dl-date]").forEach((b) => {
    b.onclick = () => triggerShardDownload([b.dataset.dlDate]);
  });
  tbody.querySelectorAll("button[data-idx-date]").forEach((b) => {
    b.onclick = () => triggerShardIndex([b.dataset.idxDate]);
  });
  updateShardsToolbar();
}

async function triggerShardDownload(dates) {
  const errEl = $("shardsRemoteErr");
  errEl.style.display = "none";
  try {
    const overwrite = $("shardsOverwrite").checked;
    const res = await postJson("/api/shards/download", { dates, overwrite });
    if (state.shardsData) state.shardsData.job = res.job;
    updateShardsJobUI(res.job);
    if (state.shardsData) renderShardsTable(state.shardsData, res.job);
    startShardsPolling();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
  }
}

async function triggerShardIndex(dates = null) {
  const errEl = $("shardsRemoteErr");
  errEl.style.display = "none";
  try {
    const payload = dates ? { dates } : {};
    const res = await postJson("/api/shards/index", payload);
    if (state.shardsData) state.shardsData.job = res.job;
    updateShardsJobUI(res.job);
    if (state.shardsData) renderShardsTable(state.shardsData, res.job);
    startShardsPolling();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
  }
}

async function cancelShardJob() {
  try {
    const res = await postJson("/api/shards/cancel", {});
    if (state.shardsData) state.shardsData.job = res.job;
    updateShardsJobUI(res.job);
  } catch (err) {
    const errEl = $("shardsRemoteErr");
    errEl.textContent = err.message;
    errEl.style.display = "block";
  }
}

$("shardsBtn").onclick = openShardsModal;
$("shardsProgressPill").onclick = openShardsModal;
$("shardsCloseBtn").onclick = closeShardsModal;
$("shardsModal").onclick = (e) => { if (e.target === $("shardsModal")) closeShardsModal(); };
$("shardsRefreshBtn").onclick = () => loadShards(true);
$("shardsCancelBtn").onclick = cancelShardJob;
$("shardsOverwrite").onchange = () => {
  if (state.shardsData) renderShardsTable(state.shardsData, state.shardsData.job);
};
$("shardsSelectMissingBtn").onclick = () => {
  if (!state.shardsData) return;
  state.selectedDates.clear();
  for (const a of state.shardsData.assets) {
    if (a.remote_available && a.status === "not_downloaded") state.selectedDates.add(a.date);
  }
  renderShardsTable(state.shardsData, state.shardsData.job);
};
$("shardsSelectAllBtn").onclick = () => {
  if (!state.shardsData) return;
  state.selectedDates.clear();
  for (const a of state.shardsData.assets) {
    if (a.remote_available) state.selectedDates.add(a.date);
  }
  renderShardsTable(state.shardsData, state.shardsData.job);
};
$("shardsSelectNoneBtn").onclick = () => {
  state.selectedDates.clear();
  if (state.shardsData) renderShardsTable(state.shardsData, state.shardsData.job);
};
$("shardsIndexLocalBtn").onclick = () => {
  if (!state.shardsData) return;
  const unindexed = state.shardsData.assets.filter((a) => a.status === "downloaded").map((a) => a.date);
  if (unindexed.length) triggerShardIndex(unindexed);
};
$("shardsDownloadBtn").onclick = () => {
  const dates = [...state.selectedDates].sort();
  if (dates.length) triggerShardDownload(dates);
};

