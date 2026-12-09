(() => {
  "use strict";

  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const DAY_SLUGS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  const STORAGE_KEYS = {
    baseUrl: "rtcoa_base_url",
    history: "rtcoa_temp_history_v1"
  };
  const MAX_HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
  const POLL_INTERVAL_MS = 15000;

  const state = {
    baseUrl: localStorage.getItem(STORAGE_KEYS.baseUrl) || "/api",
    demoMode: false,
    connected: false,
    pollTimer: null,
    queue: Promise.resolve(),
    tstat: null,
    model: "",
    sys: null,
    services: null,
    capabilities: {
      isCt30: false,
      maxPeriods: 7,
      hasAuto: true,
      hasCirculate: true,
      hasHumidity: false,
      hasProgramMode: false
    },
    schedules: {
      heat: null,
      cool: null
    },
    scheduleLoading: true,
    historyLoading: true,
    disableCooling: false,
    schedMode: "heat",
    schedDay: 0,
    chartRange: "1d",
    csvHistory: [],
    localHistory: loadLocalHistory(),
    demoHistory: [],
    chartPoints: []
  };

  // --- DOM Helpers ---
  const $ = (id) => document.getElementById(id);

  // --- Request Queue (Sec 2.6.1: thermostat web server is single-threaded) ---
  function enqueue(fn) {
    const run = state.queue.then(fn, fn);
    state.queue = run.catch(() => {});
    return run;
  }

  function normalizeBaseUrl(raw) {
    const rawTrimmed = (raw || "").trim();
    if (rawTrimmed === "/") return window.location.origin;
    const trimmed = rawTrimmed.replace(/\/+$/, "");
    if (!trimmed) return "";
    if (trimmed.startsWith("/") || /^https?:\/\//i.test(trimmed)) return trimmed;
    return `http://${trimmed}`;
  }

  function logApi(msg) {
    const el = $("apiLog");
    const ts = new Date().toLocaleTimeString();
    const lines = el.textContent ? el.textContent.split("\n") : [];
    lines.unshift(`[${ts}] ${msg}`);
    el.textContent = lines.slice(0, 40).join("\n");
  }

  function showAlert(title, message, isError = false, showIpSetup = false) {
    $("alertTitle").textContent = title;
    $("alertMessage").textContent = message;
    $("alertBanner").classList.toggle("alert-error", isError);
    $("ipSetupForm").classList.toggle("hidden", !showIpSetup);
    $("alertBanner").classList.remove("hidden");
  }

  function hideAlert() {
    $("alertBanner").classList.add("hidden");
  }

  async function apiRequest(path, payload = null) {
    if (state.demoMode) {
      return handleDemoRequest(path, payload);
    }
    if (!state.baseUrl) {
      throw new Error("Please enter a thermostat IP/URL (e.g. http://192.168.1.101) or proxy path.");
    }

    return enqueue(async () => {
      const url = `${state.baseUrl}${path}`;
      const opts = payload
        ? {
            method: "POST",
            // Match curl -d behavior; avoids unnecessary OPTIONS preflight on simple proxies
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: JSON.stringify(payload)
          }
        : { method: "GET" };

      const controller = new AbortController();
      const timeoutMs = path.startsWith("/tstat/program") ? 25000 : 15000;
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      opts.signal = controller.signal;

      try {
        const res = await fetch(url, opts);
        clearTimeout(timeoutId);
        const text = await res.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          throw new Error(`Invalid JSON from ${path}: ${text.slice(0, 80)}`);
        }
        logApi(`${payload ? "POST" : "GET"} ${path} -> ${JSON.stringify(data)}`);
        if (data && data.error_msg) {
          throw new Error(data.error_msg);
        }
        if (data && typeof data.error !== "undefined") {
          throw new Error(`Thermostat returned error ${data.error}`);
        }
        return data;
      } catch (err) {
        clearTimeout(timeoutId);
        if (err.name === "AbortError") {
          logApi(`TIMEOUT ${path}`);
          throw new Error(`Request to ${url} timed out.`);
        }
        logApi(`ERR ${path}: ${err.message}`);
        if (err instanceof TypeError) {
          throw new Error(
            `Network/CORS error reaching ${url}. If serving statically without a proxy, the browser may be blocking cross-origin requests to the thermostat. See README.md for proxy options (e.g. http-server --proxy).`
          );
        }
        throw err;
      }
    });
  }

  // --- Capability & Connection ---
  async function connectThermostat(urlInput = "/api") {
    state.demoMode = false;
    state.baseUrl = normalizeBaseUrl(urlInput) || "/api";
    hideAlert();

    try {
      setConnStatus("connecting");
      const tstat = await apiRequest("/tstat");
      state.connected = true;
      setConnStatus("online");
      applyTstatState(tstat);
      recordHistoryPoint(tstat);

      // Query metadata sequentially
      await loadServerConfig();
      await fetchDeviceMetadata();
      await loadAllSchedules();
      await loadCsvHistory();
      renderChart();
      startPolling();
    } catch (err) {
      state.connected = false;
      setConnStatus("error");
      await loadServerConfig();
      showAlert("Thermostat Not Connected", err.message, true, true);
    }
  }

  async function fetchDeviceMetadata() {
    try {
      const m = await apiRequest("/tstat/model");
      state.model = m.model || "";
      $("sysModel").textContent = state.model || "Unknown";
      $("deviceSubtitle").textContent = state.model || "Connected";
    } catch {
      state.model = "";
    }

    try {
      const sys = await apiRequest("/sys");
      state.sys = sys;
      $("sysFw").textContent = sys.fw_version || "--";
      $("sysApiVer").textContent = sys.api_version ?? "--";
    } catch {
      state.sys = null;
    }

    try {
      const net = await apiRequest("/sys/network");
      $("sysSsid").textContent = net.ssid || "--";
      $("sysIp").textContent = net.ipaddr || "--";
      $("sysRssi").textContent = net.rssi !== undefined ? `${net.rssi} dBm` : "--";
    } catch {
      // Optional
    }

    try {
      const nameRes = await apiRequest("/sys/name");
      if (nameRes.name) {
        const cleanName = nameRes.name.trim();
        $("deviceTitle").textContent = `Thermostat: ${cleanName}`;
        $("sysNameInput").value = cleanName;
      }
    } catch {
      // Optional
    }

    try {
      state.services = await apiRequest("/sys/services");
    } catch {
      state.services = null;
    }

    detectCapabilities();
  }

  function detectCapabilities() {
    const modelUpper = (state.model || "").toUpperCase();
    const isCt30 = modelUpper.includes("CT30") || modelUpper.includes("CT-30") || modelUpper.includes("3M50");
    const isCt80 = modelUpper.includes("CT80");
    const isCt80RevB =
      isCt80 && (modelUpper.includes("REV B") || (state.tstat && typeof state.tstat.program_mode !== "undefined"));

    state.capabilities = {
      isCt30,
      maxPeriods: isCt30 ? 4 : 7,
      hasAuto: !isCt30,
      hasCirculate: !isCt30,
      hasHumidity: isCt80,
      hasProgramMode: isCt80RevB,
      hasComfortSettings: isCt80RevB
    };

    const autoBtn = $("tmodeAutoBtn");
    autoBtn.disabled = !state.capabilities.hasAuto;
    autoBtn.title = state.capabilities.hasAuto ? "" : `Not supported on ${state.model || "this model"}`;

    const circBtn = $("fmodeCircBtn");
    circBtn.disabled = !state.capabilities.hasCirculate;
    circBtn.title = state.capabilities.hasCirculate ? "" : `Not supported on ${state.model || "this model"}`;

    $("programModeWrap").classList.toggle("hidden", !state.capabilities.hasProgramMode);
    $("scheduleNote").textContent = `Up to ${state.capabilities.maxPeriods} periods/day (${state.model || "Auto-detected"})`;

    const comfortCard = $("comfortCard");
    comfortCard.classList.toggle("is-unsupported", !state.capabilities.hasComfortSettings);
    const comfortSub = comfortCard.querySelector("summary .muted");
    if (comfortSub) {
      comfortSub.textContent = state.capabilities.hasComfortSettings
        ? "Night light, lock, swing, save energy"
        : `Not supported on ${state.model || "this model"}`;
    }
    comfortCard.querySelectorAll("input, select, button").forEach((el) => {
      el.disabled = !state.capabilities.hasComfortSettings;
    });

    if (state.capabilities.hasHumidity) {
      refreshHumidity();
    } else {
      $("humidityWrap").classList.add("hidden");
    }
  }

  async function refreshHumidity() {
    try {
      const res = await apiRequest("/tstat/humidity");
      if (typeof res.humidity === "number" && res.humidity >= 0) {
        $("currentHumidity").textContent = `${res.humidity.toFixed(0)}%`;
        $("humidityWrap").classList.remove("hidden");
      }
    } catch {
      $("humidityWrap").classList.add("hidden");
    }
  }

  function applyCoolingMode() {
    const off = state.disableCooling;
    $("tmodeCoolBtn").classList.toggle("hidden", off);
    $("tmodeAutoBtn").classList.toggle("hidden", off);
    $("schedCoolBtn").classList.toggle("hidden", off);
    $("coolLegendItem").classList.toggle("hidden", off);
    $("disableCoolingToggle").checked = off;
    if (off && state.schedMode === "cool") {
      state.schedMode = "heat";
      document.querySelectorAll("#schedModeGroup button").forEach((b) => {
        b.classList.toggle("active", b.dataset.smode === "heat");
      });
      renderScheduleTable();
    }
  }

  async function loadServerConfig() {
    if (state.demoMode) return;
    try {
      const res = await fetch("/server/config");
      if (!res.ok) return;
      const cfg = await res.json();
      if (typeof cfg.disable_cooling === "boolean") {
        state.disableCooling = cfg.disable_cooling;
        applyCoolingMode();
      }
      if (cfg.thermostat_ip && document.activeElement !== $("manualIpInput")) {
        $("manualIpInput").value = cfg.thermostat_ip;
      }
      if (document.activeElement !== $("maxHoldInput")) {
        $("maxHoldInput").value = cfg.max_hold_minutes ?? 0;
      }
      if (cfg.override_remaining_sec !== null && cfg.override_remaining_sec !== undefined) {
        const mins = Math.ceil(cfg.override_remaining_sec / 60);
        $("maxHoldStatus").textContent = `Reverts in ~${mins} min`;
      } else {
        $("maxHoldStatus").textContent = cfg.max_hold_minutes > 0 ? `Auto-revert after ${cfg.max_hold_minutes} min` : "0 = disabled";
      }
    } catch {
      // Optional
    }
  }

  async function saveMaxHold() {
    const mins = Math.max(0, parseInt($("maxHoldInput").value || "0", 10) || 0);
    $("maxHoldInput").value = mins;
    try {
      const res = await fetch("/server/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ max_hold_minutes: mins })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadServerConfig();
    } catch (err) {
      showAlert("Save Failed", err.message, true);
    }
  }

  async function refreshStatus() {
    if (!state.connected && !state.demoMode) return;
    try {
      const tstat = await apiRequest("/tstat");
      applyTstatState(tstat);
      recordHistoryPoint(tstat);
      if (state.capabilities.hasHumidity) {
        await refreshHumidity();
      }
      await loadServerConfig();
      renderChart();
    } catch (err) {
      logApi(`Poll error: ${err.message}`);
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(refreshStatus, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function setConnStatus(mode) {
    const dot = $("connDot");
    dot.className = "brand-dot";
    if (mode === "online") dot.classList.add("online");
    else if (mode === "demo") dot.classList.add("demo");
    else if (mode === "error") dot.classList.add("error");
  }

  // --- Apply State to UI ---
  function applyTstatState(data) {
    if (!data) return;
    state.tstat = data;
    $("controlCard").classList.remove("is-loading");

    // Sec 2.7.3: -1 indicates a transient read error for that field
    if (typeof data.temp === "number" && data.temp >= 0) {
      $("currentTemp").textContent = data.temp.toFixed(1);
    }

    const tmode = typeof data.tmode === "number" && data.tmode >= 0 ? data.tmode : 0;
    const fmode = typeof data.fmode === "number" && data.fmode >= 0 ? data.fmode : 0;

    // HVAC State Badge
    const stateBadge = $("hvacStateBadge");
    stateBadge.className = "badge";
    if (data.tstate === 1) {
      stateBadge.textContent = "Heating";
      stateBadge.classList.add("badge-heat");
    } else if (data.tstate === 2) {
      stateBadge.textContent = "Cooling";
      stateBadge.classList.add("badge-cool");
    } else {
      stateBadge.textContent = "Idle";
    }

    // Clock
    if (data.time) {
      const d = DAYS[data.time.day] ?? "?";
      const h = data.time.hour ?? 0;
      const m = data.time.minute ?? data.time.minutes ?? 0;
      const ampm = h >= 12 ? "PM" : "AM";
      const h12 = h % 12 === 0 ? 12 : h % 12;
      $("tstatClock").textContent = `${d} ${h12}:${String(m).padStart(2, "0")} ${ampm}`;
    }

    // Segmented buttons
    document.querySelectorAll("#tmodeGroup button").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.tmode) === tmode);
    });
    document.querySelectorAll("#fmodeGroup button").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.fmode) === fmode);
    });

    // Hold & Override
    $("holdToggle").checked = Boolean(data.hold);
    $("holdBadge").classList.toggle("hidden", !data.hold);
    $("overrideBadge").classList.toggle("hidden", !data.override);

    if (typeof data.program_mode === "number") {
      $("programModeSelect").value = String(data.program_mode);
    }

    // Setpoints (Single vs Auto)
    const isAuto = tmode === 3;
    $("singleSetpointWrap").classList.toggle("hidden", isAuto);
    $("autoSetpointWrap").classList.toggle("hidden", !isAuto);

    if (isAuto) {
      if (typeof data.it_heat === "number") $("autoHeatInput").value = data.it_heat;
      else if (typeof data.t_heat === "number") $("autoHeatInput").value = data.t_heat;
      if (typeof data.it_cool === "number") $("autoCoolInput").value = data.it_cool;
      else if (typeof data.t_cool === "number") $("autoCoolInput").value = data.t_cool;
    } else {
      const target = tmode === 2 ? data.t_cool : data.t_heat;
      if (typeof target === "number" && target >= 0) {
        $("targetTempInput").value = target;
      }
      $("targetLabel").textContent =
        tmode === 2 ? "Cool Target" : tmode === 1 ? "Heat Target" : "Target Temperature (Off)";
    }

    $("lastUpdated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }

  // --- Thermostat Actions ---
  async function sendTstatUpdate(payload) {
    try {
      await apiRequest("/tstat", payload);
      await refreshStatus();
    } catch (err) {
      showAlert("Command Failed", err.message, true);
    }
  }

  function applyTargetTemp() {
    const val = parseFloat($("targetTempInput").value);
    if (Number.isNaN(val)) return;
    const tmode = state.tstat?.tmode ?? 1;
    // Sec 2.6.3: t_cool if COOL, otherwise t_heat (switches to HEAT if currently OFF)
    const payload = tmode === 2 ? { tmode: 2, t_cool: val } : { tmode: 1, t_heat: val };
    sendTstatUpdate(payload);
  }

  async function syncClock() {
    const now = new Date();
    // JS getDay(): 0=Sun..6=Sat -> API day: 0=Mon..6=Sun
    const apiDay = (now.getDay() + 6) % 7;
    await sendTstatUpdate({
      time: {
        day: apiDay,
        hour: now.getHours(),
        minute: now.getMinutes()
      }
    });
  }

  // --- History & Charting ---
  function loadLocalHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.history);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function saveLocalHistory() {
    const cutoff = Date.now() - MAX_HISTORY_MS;
    state.localHistory = state.localHistory.filter((p) => p.ts >= cutoff);
    try {
      localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.localHistory));
    } catch {
      // Ignore quota errors
    }
  }

  function getActiveSetpoint(tstat) {
    if (!tstat) return null;
    if (tstat.tmode === 1 && typeof tstat.t_heat === "number") return tstat.t_heat;
    if (tstat.tmode === 2 && typeof tstat.t_cool === "number") return tstat.t_cool;
    if (tstat.tmode === 3) {
      if (tstat.ttarget === 2) return tstat.it_cool ?? tstat.t_cool ?? null;
      return tstat.it_heat ?? tstat.t_heat ?? null;
    }
    return tstat.t_heat ?? tstat.t_cool ?? null;
  }

  function recordHistoryPoint(tstat) {
    if (!tstat || typeof tstat.temp !== "number" || tstat.temp < 0) return;
    const ts = Date.now();
    const last = state.localHistory[state.localHistory.length - 1];
    if (last && ts - last.ts < 55000) return; // At most ~1 point/min in localStorage

    state.localHistory.push({
      ts,
      temp: tstat.temp,
      set: getActiveSetpoint(tstat),
      tstate: tstat.tstate ?? 0
    });
    saveLocalHistory();
  }

  async function loadCsvHistory() {
    try {
      const res = await fetch(`data/history.csv?cb=${Date.now()}`);
      if (!res.ok) return;
      const text = await res.text();
      const rows = text.trim().split(/\r?\n/);
      const parsed = [];
      for (const line of rows) {
        if (!line || line.startsWith("timestamp")) continue;
        const [tsStr, tempStr, setStr, , tstateStr] = line.split(",");
        const ts = /^\d+$/.test(tsStr) ? Number(tsStr) * 1000 : Date.parse(tsStr);
        const temp = parseFloat(tempStr);
        const set = setStr !== "" && setStr !== undefined ? parseFloat(setStr) : null;
        const tstate = tstateStr ? parseInt(tstateStr, 10) : 0;
        if (!Number.isNaN(ts) && !Number.isNaN(temp) && temp > 0) {
          parsed.push({ ts, temp, set: Number.isNaN(set) ? null : set, tstate });
        }
      }
      state.csvHistory = parsed;
    } catch {
      // data/history.csv is optional
    } finally {
      state.historyLoading = false;
    }
  }

  function getMergedHistory() {
    if (state.demoMode) return state.demoHistory;
    const combined = [...state.csvHistory, ...state.localHistory].sort((a, b) => a.ts - b.ts);
    // Deduplicate points within 30 seconds
    const deduped = [];
    for (const pt of combined) {
      const prev = deduped[deduped.length - 1];
      if (!prev || pt.ts - prev.ts > 30000) {
        deduped.push(pt);
      }
    }
    return deduped;
  }

  function renderChart() {
    const canvas = $("tempChart");
    const wrap = $("chartWrap");
    const emptyEl = $("chartEmpty");
    const all = getMergedHistory();
    const spanMs = state.chartRange === "7d" ? MAX_HISTORY_MS : 24 * 60 * 60 * 1000;
    const now = Date.now();
    const minTs = now - spanMs;
    const points = all.filter((p) => p.ts >= minTs);
    state.chartPoints = points;

    const sourceParts = [];
    if (state.demoMode) sourceParts.push("Demo Data");
    else {
      if (state.csvHistory.length) sourceParts.push(`CSV (${state.csvHistory.length})`);
      if (state.localHistory.length) sourceParts.push(`Browser (${state.localHistory.length})`);
    }
    $("chartSourceLabel").textContent = state.historyLoading
      ? "Loading..."
      : sourceParts.length
      ? sourceParts.join(" + ")
      : "No data yet";

    if (points.length < 2) {
      const pEl = emptyEl.querySelector("p");
      if (pEl) {
        pEl.textContent = state.historyLoading ? "Loading temperature history..." : "No temperature history yet.";
      }
      emptyEl.classList.remove("hidden");
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    emptyEl.classList.add("hidden");

    const rect = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(280, rect.width);
    const h = Math.max(180, rect.height);
    canvas.width = w * dpr;
    canvas.height = h * dpr;

    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const pad = { top: 18, right: 16, bottom: 30, left: 42 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const vals = [];
    points.forEach((p) => {
      vals.push(p.temp);
      if (typeof p.set === "number") vals.push(p.set);
    });
    let minVal = Math.floor(Math.min(...vals) - 2);
    let maxVal = Math.ceil(Math.max(...vals) + 2);
    if (maxVal - minVal < 4) {
      minVal -= 2;
      maxVal += 2;
    }

    const xOf = (ts) => pad.left + ((ts - minTs) / spanMs) * plotW;
    const yOf = (val) => pad.top + ((maxVal - val) / (maxVal - minVal)) * plotH;

    const isDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const gridColor = isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.15)";
    const textColor = isDark ? "#94a3b8" : "#64748b";

    // HVAC active shading
    for (let i = 0; i < points.length - 1; i++) {
      const p = points[i];
      if (p.tstate === 1 || p.tstate === 2) {
        const x1 = xOf(p.ts);
        const x2 = xOf(points[i + 1].ts);
        ctx.fillStyle = p.tstate === 1 ? "rgba(234, 88, 12, 0.14)" : "rgba(2, 132, 199, 0.14)";
        ctx.fillRect(x1, pad.top, Math.max(2, x2 - x1), plotH);
      }
    }

    // Horizontal grid & Y labels
    ctx.font = "11px -apple-system, sans-serif";
    ctx.fillStyle = textColor;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    const ySteps = 5;
    for (let i = 0; i <= ySteps; i++) {
      const v = minVal + ((maxVal - minVal) * i) / ySteps;
      const y = yOf(v);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.fillText(`${v.toFixed(0)}°`, 6, y + 4);
    }

    // X labels
    const xTicks = state.chartRange === "7d" ? 7 : 6;
    for (let i = 0; i <= xTicks; i++) {
      const ts = minTs + (spanMs * i) / xTicks;
      const x = xOf(ts);
      const d = new Date(ts);
      const label =
        state.chartRange === "7d"
          ? `${d.getMonth() + 1}/${d.getDate()}`
          : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      ctx.fillText(label, Math.min(w - 40, Math.max(pad.left, x - 14)), h - 10);
    }

    // Set Temp (stepped dashed line)
    ctx.save();
    ctx.strokeStyle = "#0ea5e9";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    let startedSet = false;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (typeof p.set !== "number") continue;
      const x = xOf(p.ts);
      const y = yOf(p.set);
      if (!startedSet) {
        ctx.moveTo(x, y);
        startedSet = true;
      } else {
        const prevY = yOf(points[i - 1].set ?? p.set);
        ctx.lineTo(x, prevY);
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();

    // Read Temp (solid line)
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    points.forEach((p, idx) => {
      const x = xOf(p.ts);
      const y = yOf(p.temp);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  function handleChartHover(clientX) {
    const canvas = $("tempChart");
    const tooltip = $("chartTooltip");
    const points = state.chartPoints;
    if (!points.length) return;

    const rect = canvas.getBoundingClientRect();
    const relX = clientX - rect.left;
    const spanMs = state.chartRange === "7d" ? MAX_HISTORY_MS : 24 * 60 * 60 * 1000;
    const now = Date.now();
    const minTs = now - spanMs;
    const padLeft = 42;
    const plotW = Math.max(1, rect.width - padLeft - 16);
    const targetTs = minTs + ((relX - padLeft) / plotW) * spanMs;

    let closest = points[0];
    let bestDiff = Math.abs(points[0].ts - targetTs);
    for (const p of points) {
      const diff = Math.abs(p.ts - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        closest = p;
      }
    }

    const timeStr = new Date(closest.ts).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
    const setStr = typeof closest.set === "number" ? `${closest.set.toFixed(1)}°F` : "--";
    const hvacStr = closest.tstate === 1 ? "Heating" : closest.tstate === 2 ? "Cooling" : "Idle";
    tooltip.innerHTML = `<strong>${timeStr}</strong><br/>Read: ${closest.temp.toFixed(1)}°F &bull; Set: ${setStr}<br/>HVAC: ${hvacStr}`;
    tooltip.classList.remove("hidden");

    const tx = Math.min(rect.width - tooltip.offsetWidth - 8, Math.max(8, relX + 12));
    tooltip.style.left = `${tx}px`;
    tooltip.style.top = "12px";
  }

  // --- Schedule Editor ---
  function createDefaultWeek(defaultTemp) {
    const week = {};
    for (let d = 0; d < 7; d++) {
      week[d] = [
        [360, defaultTemp],
        [480, defaultTemp - 2],
        [1020, defaultTemp],
        [1320, defaultTemp - 2]
      ];
    }
    return week;
  }

  function parseWeekSchedule(apiObj, fallbackTemp) {
    const week = {};
    for (let d = 0; d < 7; d++) {
      const arr = apiObj[String(d)];
      const pairs = [];
      if (Array.isArray(arr)) {
        for (let i = 0; i + 1 < arr.length; i += 2) {
          pairs.push([Number(arr[i]), Number(arr[i + 1])]);
        }
      }
      week[d] = pairs.length ? pairs : [[360, fallbackTemp]];
    }
    return week;
  }

  function serializeDaySchedule(pairs) {
    const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
    const flat = [];
    for (const [mins, temp] of sorted) {
      flat.push(Math.max(0, Math.min(1439, Math.round(mins))), Number(temp));
    }
    return flat;
  }

  function minsToTimeStr(mins) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function timeStrToMins(str) {
    const [h, m] = str.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  async function fetchScheduleMode(mode, fallbackTemp) {
    try {
      const week = await apiRequest(`/tstat/program/${mode}`);
      return parseWeekSchedule(week, fallbackTemp);
    } catch {
      // Fallback: some thermostats time out on full-week /program/<mode>
      const combined = {};
      for (let d = 0; d < 7; d++) {
        const dayObj = await apiRequest(`/tstat/program/${mode}/${DAY_SLUGS[d]}`);
        Object.assign(combined, dayObj);
      }
      return parseWeekSchedule(combined, fallbackTemp);
    }
  }

  async function loadAllSchedules() {
    state.scheduleLoading = true;
    renderScheduleTable();
    try {
      state.schedules.heat = await fetchScheduleMode("heat", 68);
      if (!state.disableCooling) {
        state.schedules.cool = await fetchScheduleMode("cool", 76);
      }
    } catch (err) {
      showAlert("Schedule Load Failed", err.message, true);
    } finally {
      state.scheduleLoading = false;
      renderScheduleTable();
    }
  }

  function renderScheduleTable() {
    const tbody = $("scheduleBody");
    const week = state.schedules[state.schedMode];
    const ready = Boolean(week);

    ["addPeriodBtn", "copyWeekdaysBtn", "copyWeekendBtn", "copyAllDaysBtn", "saveDayBtn", "saveAllDaysBtn"].forEach(
      (id) => {
        $(id).disabled = !ready;
      }
    );

    if (!ready) {
      tbody.innerHTML = state.scheduleLoading
        ? `<tr><td colspan="4"><div class="loading-cell"><span class="spinner"></span><span>Loading ${state.schedMode} schedule from thermostat...</span></div></td></tr>`
        : `<tr><td colspan="4" class="muted">Schedule unavailable. Click "Reload Schedule" to retry.</td></tr>`;
      return;
    }

    const pairs = week[state.schedDay] || [];
    tbody.innerHTML = "";

    pairs.forEach(([mins, temp], idx) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>Period ${idx + 1}</td>
        <td><input type="time" value="${minsToTimeStr(mins)}" data-idx="${idx}" data-field="time" /></td>
        <td><input type="number" step="0.5" min="40" max="95" value="${temp}" data-idx="${idx}" data-field="temp" /></td>
        <td><button type="button" class="btn btn-xs btn-ghost" data-remove="${idx}" ${pairs.length <= 1 ? "disabled" : ""}>Remove</button></td>
      `;
      tbody.appendChild(tr);
    });

    $("addPeriodBtn").disabled = pairs.length >= state.capabilities.maxPeriods;
  }

  async function saveDaySchedule(dayIdx) {
    const mode = state.schedMode;
    const slug = DAY_SLUGS[dayIdx];
    const flat = serializeDaySchedule(state.schedules[mode][dayIdx]);
    await apiRequest(`/tstat/program/${mode}/${slug}`, { [String(dayIdx)]: flat });
  }

  // --- Comfort & Energy Extras ---
  async function loadComfortSettings() {
    const tryLoad = async (path, handler) => {
      try {
        const res = await apiRequest(path);
        handler(res);
      } catch {
        // Endpoint not supported on this model
      }
    };
    await tryLoad("/tstat/night_light", (r) => {
      if (typeof r.intensity === "number") $("nightLightSelect").value = String(r.intensity);
    });
    await tryLoad("/tstat/lock", (r) => {
      if (typeof r.lock_mode === "number") $("lockModeSelect").value = String(r.lock_mode);
    });
    await tryLoad("/tstat/tswing", (r) => {
      if (typeof r.tswing === "number") $("tswingInput").value = r.tswing;
    });
    await tryLoad("/tstat/fan_ctime", (r) => {
      if (typeof r.fan_ctime === "number") $("fanCtimeInput").value = r.fan_ctime;
    });
    await tryLoad("/tstat/save_energy", (r) => {
      if (typeof r.mode === "number") $("saveEnergySelect").value = String(r.mode);
      if (typeof r.Delta === "number") $("saveEnergyDelta").value = r.Delta;
    });
  }

  // --- Demo Mode ---
  function startDemoMode() {
    stopPolling();
    state.demoMode = true;
    state.connected = false;
    setConnStatus("demo");
    hideAlert();

    state.model = "CT80 V2.14T (Demo)";
    $("deviceTitle").textContent = "Living Room (Demo)";
    $("deviceSubtitle").textContent = state.model;
    $("sysModel").textContent = state.model;
    $("sysFw").textContent = "1.04.84";
    $("sysApiVer").textContent = "113";
    $("sysSsid").textContent = "HomeWiFi";
    $("sysIp").textContent = "192.168.1.101";
    $("sysRssi").textContent = "-54 dBm";
    $("sysNameInput").value = "Living Room (Demo)";

    const now = new Date();
    const demoTstat = {
      temp: 71.5,
      tmode: 1,
      fmode: 0,
      override: 0,
      hold: 0,
      t_heat: 72.0,
      t_cool: 77.0,
      it_heat: 70.0,
      it_cool: 77.0,
      tstate: 1,
      program_mode: 0,
      time: { day: (now.getDay() + 6) % 7, hour: now.getHours(), minute: now.getMinutes() }
    };

    // Generate 7 days of realistic synthetic readings (every 15 min)
    const pts = [];
    const end = Date.now();
    const step = 15 * 60 * 1000;
    for (let ts = end - MAX_HISTORY_MS; ts <= end; ts += step) {
      const hr = new Date(ts).getHours();
      const set = hr >= 6 && hr < 22 ? 71.0 : 66.0;
      const ambientWave = Math.sin((hr / 24) * Math.PI * 2) * 1.4;
      const read = Number((set + ambientWave + (Math.random() - 0.5) * 0.6).toFixed(1));
      const tstate = read < set - 0.3 ? 1 : 0;
      pts.push({ ts, temp: read, set, tstate });
    }
    state.demoHistory = pts;

    applyTstatState(demoTstat);
    detectCapabilities();
    $("currentHumidity").textContent = "44%";
    $("humidityWrap").classList.remove("hidden");
    renderScheduleTable();
    renderChart();
    showAlert("Demo Mode Active", "Using simulated CT80 thermostat data and 7 days of sample temperature history.", false);
  }

  function handleDemoRequest(path, payload) {
    if (path === "/tstat" && payload) {
      Object.assign(state.tstat, payload);
      if (payload.t_heat) state.tstat.tstate = payload.t_heat > state.tstat.temp ? 1 : 0;
      if (payload.t_cool) state.tstat.tstate = payload.t_cool < state.tstat.temp ? 2 : 0;
      logApi(`DEMO POST ${path} -> {"success":0}`);
      return { success: 0 };
    }
    if (path === "/tstat") return state.tstat;
    if (path === "/tstat/humidity") return { humidity: 44.0 };
    logApi(`DEMO ${payload ? "POST" : "GET"} ${path} -> {"success":0}`);
    return { success: 0 };
  }

  // --- Event Listeners ---
  function bindEvents() {
    $("alertClose").addEventListener("click", hideAlert);
    $("ipSetupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const ip = $("manualIpInput").value.trim();
      if (!ip) return;
      try {
        const res = await fetch("/server/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ thermostat_ip: ip })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await connectThermostat("/api");
      } catch (err) {
        showAlert("Could Not Save IP", err.message, true, true);
      }
    });
    $("rescanIpBtn").addEventListener("click", async () => {
      $("rescanIpBtn").disabled = true;
      $("rescanIpBtn").textContent = "Scanning...";
      try {
        const res = await fetch("/server/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "discover" })
        });
        const data = await res.json();
        if (data.discovered && data.thermostat_ip) {
          $("manualIpInput").value = data.thermostat_ip;
          await connectThermostat("/api");
        } else {
          showAlert("No Thermostat Found", "Auto-discovery did not find a thermostat on the LAN. Enter its IP address below.", true, true);
        }
      } catch (err) {
        showAlert("Scan Failed", err.message, true, true);
      } finally {
        $("rescanIpBtn").disabled = false;
        $("rescanIpBtn").textContent = "Rescan LAN";
      }
    });
    $("refreshBtn").addEventListener("click", refreshStatus);
    $("syncClockBtn").addEventListener("click", syncClock);

    let comfortLoaded = false;
    $("comfortCard").addEventListener("toggle", () => {
      if ($("comfortCard").open && !comfortLoaded && state.connected && state.capabilities.hasComfortSettings) {
        comfortLoaded = true;
        loadComfortSettings();
      }
    });

    $("tempDownBtn").addEventListener("click", () => {
      const el = $("targetTempInput");
      el.value = (parseFloat(el.value || 70) - 1).toFixed(1).replace(/\.0$/, "");
    });
    $("tempUpBtn").addEventListener("click", () => {
      const el = $("targetTempInput");
      el.value = (parseFloat(el.value || 70) + 1).toFixed(1).replace(/\.0$/, "");
    });
    $("applyTempBtn").addEventListener("click", applyTargetTemp);

    $("applyAutoHeatBtn").addEventListener("click", () => {
      const v = parseFloat($("autoHeatInput").value);
      if (!Number.isNaN(v)) sendTstatUpdate({ it_heat: v });
    });
    $("applyAutoCoolBtn").addEventListener("click", () => {
      const v = parseFloat($("autoCoolInput").value);
      if (!Number.isNaN(v)) sendTstatUpdate({ it_cool: v });
    });

    $("tmodeGroup").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-tmode]");
      if (!btn || btn.disabled) return;
      sendTstatUpdate({ tmode: Number(btn.dataset.tmode) });
    });

    $("fmodeGroup").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-fmode]");
      if (!btn || btn.disabled) return;
      sendTstatUpdate({ fmode: Number(btn.dataset.fmode) });
    });

    $("holdToggle").addEventListener("change", (e) => {
      sendTstatUpdate({ hold: e.target.checked ? 1 : 0 });
    });

    $("saveMaxHoldBtn").addEventListener("click", saveMaxHold);
    $("disableCoolingToggle").addEventListener("change", async (e) => {
      const disable = e.target.checked;
      state.disableCooling = disable;
      applyCoolingMode();
      try {
        const res = await fetch("/server/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disable_cooling: disable })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (!disable && !state.schedules.cool && state.connected) {
          await loadAllSchedules();
        }
      } catch (err) {
        showAlert("Save Failed", err.message, true);
      }
    });

    $("programModeSelect").addEventListener("change", (e) => {
      sendTstatUpdate({ program_mode: Number(e.target.value) });
    });

    // Chart controls
    $("chartRangeGroup").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-range]");
      if (!btn) return;
      state.chartRange = btn.dataset.range;
      document.querySelectorAll("#chartRangeGroup button").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderChart();
    });

    $("reloadCsvBtn").addEventListener("click", async () => {
      await loadCsvHistory();
      renderChart();
    });

    const chart = $("tempChart");
    chart.addEventListener("mousemove", (e) => handleChartHover(e.clientX));
    chart.addEventListener("mouseleave", () => $("chartTooltip").classList.add("hidden"));
    window.addEventListener("resize", renderChart);

    // Schedule controls
    $("schedModeGroup").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-smode]");
      if (!btn) return;
      state.schedMode = btn.dataset.smode;
      document.querySelectorAll("#schedModeGroup button").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderScheduleTable();
    });

    $("dayTabs").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-day]");
      if (!btn) return;
      state.schedDay = Number(btn.dataset.day);
      document.querySelectorAll("#dayTabs button").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderScheduleTable();
    });

    $("scheduleBody").addEventListener("change", (e) => {
      const idx = e.target.dataset.idx;
      const field = e.target.dataset.field;
      if (idx === undefined) return;
      const row = state.schedules[state.schedMode][state.schedDay][Number(idx)];
      if (field === "time") row[0] = timeStrToMins(e.target.value);
      if (field === "temp") row[1] = parseFloat(e.target.value) || 70;
    });

    $("scheduleBody").addEventListener("click", (e) => {
      const rem = e.target.dataset.remove;
      if (rem === undefined) return;
      state.schedules[state.schedMode][state.schedDay].splice(Number(rem), 1);
      renderScheduleTable();
    });

    $("addPeriodBtn").addEventListener("click", () => {
      const list = state.schedules[state.schedMode][state.schedDay];
      if (list.length < state.capabilities.maxPeriods) {
        list.push([720, state.schedMode === "heat" ? 68 : 76]);
        renderScheduleTable();
      }
    });

    const copyToDays = (targets) => {
      const src = state.schedules[state.schedMode][state.schedDay];
      targets.forEach((d) => {
        state.schedules[state.schedMode][d] = src.map((p) => [...p]);
      });
      showAlert("Schedule Copied", `Copied ${DAYS[state.schedDay]} to selected days. Click "Save Entire Week" to send to thermostat.`);
    };

    $("copyWeekdaysBtn").addEventListener("click", () => copyToDays([0, 1, 2, 3, 4]));
    $("copyWeekendBtn").addEventListener("click", () => copyToDays([5, 6]));
    $("copyAllDaysBtn").addEventListener("click", () => copyToDays([0, 1, 2, 3, 4, 5, 6]));
    $("loadScheduleBtn").addEventListener("click", loadAllSchedules);

    $("saveDayBtn").addEventListener("click", async () => {
      try {
        await saveDaySchedule(state.schedDay);
        showAlert("Saved", `${DAYS[state.schedDay]} ${state.schedMode} schedule updated.`);
      } catch (err) {
        showAlert("Save Failed", err.message, true);
      }
    });

    $("saveAllDaysBtn").addEventListener("click", async () => {
      try {
        for (let d = 0; d < 7; d++) {
          await saveDaySchedule(d);
        }
        showAlert("Week Saved", `All 7 days of ${state.schedMode} schedule updated.`);
      } catch (err) {
        showAlert("Save Failed", err.message, true);
      }
    });

    // Comfort & Diagnostics
    $("saveNightLightBtn").addEventListener("click", () =>
      apiRequest("/tstat/night_light", { intensity: Number($("nightLightSelect").value) }).catch((e) => showAlert("Error", e.message, true))
    );
    $("saveLockBtn").addEventListener("click", () =>
      apiRequest("/tstat/lock", { lock_mode: Number($("lockModeSelect").value) }).catch((e) => showAlert("Error", e.message, true))
    );
    $("saveTswingBtn").addEventListener("click", () =>
      apiRequest("/tstat/tswing", { tswing: parseFloat($("tswingInput").value) }).catch((e) => showAlert("Error", e.message, true))
    );
    $("saveFanCtimeBtn").addEventListener("click", () =>
      apiRequest("/tstat/fan_ctime", { fan_ctime: Number($("fanCtimeInput").value) }).catch((e) => showAlert("Error", e.message, true))
    );
    $("saveEnergyBtn").addEventListener("click", () => {
      const mode = Number($("saveEnergySelect").value);
      const payload = mode === 1 ? { mode: 1, type: 1, Delta: parseFloat($("saveEnergyDelta").value) } : { mode: 0 };
      apiRequest("/tstat/save_energy", payload).catch((e) => showAlert("Error", e.message, true));
    });
    $("saveSysNameBtn").addEventListener("click", () => {
      const name = $("sysNameInput").value.trim();
      if (name) {
        apiRequest("/sys/name", { name })
          .then(() => { $("deviceTitle").textContent = `Thermostat: ${name}`; })
          .catch((e) => showAlert("Error", e.message, true));
      }
    });
    $("clearLogBtn").addEventListener("click", () => { $("apiLog").textContent = ""; });
  }

  // --- Init ---
  async function init() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
    bindEvents();
    renderScheduleTable();
    await loadCsvHistory();
    renderChart();
    connectThermostat("/api");
  }

  init();
})();
