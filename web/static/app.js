/* global CL */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var lobby = $("lobby"), panel = $("panel"), badge = $("connBadge");
  var room = null, token = null, ws = null, retry = 0, closedByUser = false, lostRetries = 0;
  var state = null, cues = [], settings = null, counts = { total: 0, zones: {} };
  var clock = new CL.Clock();
  var simOverrideWall = 0;
  var simCells = {}, simKey = "", zoneInputs = {};
  var simOverride = null, simOverrideStart = 0; // timeline simulation preview
  var pzPrograms = {}, pzSelected = "", pzKey = "";

  var PRESETS = [["화이트", "#FFFFFF"], ["레드", "#FF2D2D"], ["블루", "#0A84FF"], ["골드", "#FFD60A"], ["핑크", "#FF5FA2"], ["민트", "#3EE6C1"], ["퍼플", "#BF5AF2"], ["오렌지", "#FF9F0A"]];
  var PALETTE = ["#FF2D55", "#FFD60A", "#30D158", "#0A84FF", "#BF5AF2", "#FF9F0A", "#3EE6C1", "#FF5FA2"];
  PRESETS.forEach(function (p) {
    var b = document.createElement("button"); b.type = "button";
    var sw = document.createElement("span"); sw.className = "swatch"; sw.style.backgroundColor = p[1];
    b.appendChild(sw); b.appendChild(document.createTextNode(p[0]));
    b.addEventListener("click", function () { $("solidColor").value = p[1].toLowerCase(); send({ effect: "solid", color: p[1] }); });
    $("solidPresets").appendChild(b);
  });

  function setBadge(text, cls) { var t = document.getElementById("connText"); if (t) t.textContent = text; else badge.textContent = text; badge.className = "badge " + (cls || ""); }
  function msg(el, t) { $(el).textContent = t || ""; }
  function radio(name) { var el = document.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ""; }
  function setRadio(name, v) { var el = document.querySelector('input[name="' + name + '"][value="' + v + '"]'); if (el) el.checked = true; }
  function store() { try { sessionStorage.setItem("cl_room", room); sessionStorage.setItem("cl_token", token); } catch (e) {} }

  async function createRoom(ev) {
    ev.preventDefault();
    msg("lobbyMsg", "");
    var body = { title: $("newTitle").value.trim() || "라이트쇼 테스트 행사", layoutMode: radio("newMode"), layoutPreset: radio("newPreset") === "blank" ? "custom" : radio("newPreset"), qrStrategy: radio("newQR") };
    try {
      var r = await fetch("/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      var j = await r.json();
      if (!r.ok) { msg("lobbyMsg", j.error || "방 생성에 실패했습니다."); return; }
      if (radio("newPreset") === "blank") {
        try {
          await fetch("/api/rooms/" + j.code + "/settings", { method: "POST", headers: { "Content-Type": "application/json", "X-Operator-Token": j.operatorToken }, body: JSON.stringify({ layoutPreset: "custom", floorPlan: CLEditorPresets.get("blank") }) });
          sessionStorage.setItem("cl_edit_on_start", "1");
        } catch (e) {}
      }
      enter(j.code, j.operatorToken);
    } catch (e) { msg("lobbyMsg", "서버에 연결할 수 없습니다."); }
  }

  async function rejoin(ev) {
    ev.preventDefault();
    var code = $("rejoinCode").value.trim().toUpperCase();
    var tok = $("rejoinToken").value.trim();
    if (!/^[A-Z2-9]{4}$/.test(code) || !tok) { msg("lobbyMsg", "방 코드와 관리자 토큰을 입력하세요."); return; }
    try {
      var r = await fetch("/api/rooms/" + encodeURIComponent(code) + "/auth", { method: "POST", headers: { "X-Operator-Token": tok } });
      var j = await r.json().catch(function () { return {}; });
      if (!r.ok) { msg("lobbyMsg", j.error || "인증에 실패했습니다."); return; }
      enter(code, tok);
    } catch (e) { msg("lobbyMsg", "서버에 연결할 수 없습니다."); }
  }

  function enter(code, tok) {
    room = code; token = tok; closedByUser = false; retry = 0;
    store();
    lobby.classList.add("hidden"); panel.classList.remove("hidden");
    $("roomCode").textContent = code;
    $("opToken").value = tok;
    $("joinUrl").value = location.origin + "/join/" + code;
    $("qr").src = "/api/rooms/" + code + "/qr.svg";
    requestPreview();
    connect();
  }

  function leave() {
    closedByUser = true;
    if (ws) ws.close();
    try { sessionStorage.removeItem("cl_room"); sessionStorage.removeItem("cl_token"); } catch (e) {}
    panel.classList.add("hidden"); lobby.classList.remove("hidden");
    $("eventTitleTop").textContent = "";
    setBadge("대기", "");
  }

  function connect() {
    setBadge("연결 중…", "");
    ws = new WebSocket(CL.wsURL());
    var sock = ws;
    sock.addEventListener("open", function () {
      sock.send(JSON.stringify({ type: "hello", role: "operator", room: room, token: token }));
      retry = 0; lostRetries = 0;
      setBadge("연결됨", "ok");
      clock = new CL.Clock();
      ping(sock);
    });
    sock.addEventListener("message", function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === "state") {
        state = m.state; requestPreview(); $("stateLabel").textContent = CL.EFFECT_KO[state.effect] || state.effect;
        if (state.zonePrograms && settings) {
          zoneIds().forEach(function (z) { if (state.zonePrograms[z]) pzPrograms[z] = Object.assign({}, state.zonePrograms[z]); });
          loadPzForm();
        }
        if (window.CLTimeline && CLTimeline.onLiveState) CLTimeline.onLiveState(state);
      }
      else if (m.type === "settings") { applySettings(m.settings); }
      else if (m.type === "counts") { counts = m; showCounts(); }
      else if (m.type === "cues") { cues = m.cues || []; renderCues(); }
      else if (m.type === "pong" && typeof m.t === "number") { clock.onPong(m.t, m.serverTimeMs, Date.now()); }
      else if (m.type === "error") { msg("panelMsg", m.message); setTimeout(function () { msg("panelMsg", ""); }, 3000); }
    });
    sock.addEventListener("close", function (ev) {
      if (closedByUser || sock !== ws) return;
      if (ev.code === 4001 || ev.code === 4004) {
        // The embedded server may have restarted. Rooms are persisted by the desktop app, so retry
        // for a short while before giving up; the operator's timeline / show stays intact meanwhile.
        if (room && token && lostRetries < 8) {
          lostRetries++;
          setBadge("서버 복구 확인 중…", "bad");
          setTimeout(function () { if (!closedByUser) connect(); }, 700);
          return;
        }
        lostRetries = 0;
        leave(); msg("lobbyMsg", "방이 종료되었거나 인증이 만료되었습니다. 쇼 내용은 이 화면에 임시 자동저장되어 있습니다."); return;
      }
      setBadge("재연결 중…", "bad");
      var delay = Math.min(10000, 500 * Math.pow(2, retry++));
      setTimeout(function () { if (!closedByUser) connect(); }, delay);
    });
  }

  function ping(sock) {
    if (sock.readyState !== 1) return;
    sock.send(JSON.stringify({ type: "ping", t: Date.now() }));
    setTimeout(function () { ping(sock); }, clock.samples < 5 ? 1000 : 10000);
  }

  function sendCmd(obj) {
    if (!ws || ws.readyState !== 1) { msg("panelMsg", "서버와 연결되어 있지 않습니다."); return; }
    ws.send(JSON.stringify(obj));
  }
  function send(cmd) { sendCmd({ type: "command", command: cmd }); }
  function sendSettings(p) { sendCmd({ type: "settings", settings: p }); }

  function num(id) { var v = parseFloat($(id).value); return isFinite(v) ? v : undefined; }
  function up(id) { return $(id).value.toUpperCase(); }

  // ---------------- settings rendering ----------------
  function applySettings(s) {
    var prev = settings;
    settings = s;
    requestPreview();
    $("eventTitleTop").textContent = s.title;
    $("setTitle").value = s.title;
    setRadio("setMode", s.layoutMode); setRadio("setPreset", s.layoutPreset);
    $("setAllowSwitch").checked = !!s.allowZoneSwitch;
    $("setAutoHide").checked = !!s.autoHideHud;
    $("setStandby").checked = !!s.showStandbyGuide;
    $("presetField").disabled = s.layoutMode === "unified";
    document.querySelectorAll("#qrSeg button").forEach(function (b) { b.classList.toggle("on", b.dataset.qr === s.qrStrategy); });
    renderQRPanel();
    var key = s.layoutMode + "|" + s.layoutPreset + "|" + JSON.stringify(s.floorPlan || null);
    if (key !== simKey) { simKey = key; buildSim(); buildZoneInputs(); }
    buildPz();
    if (prev && prev.layoutPreset !== s.layoutPreset) buildZoneInputs();
    if (prev && window.CLTimeline && CLTimeline.markChanged) CLTimeline.markChanged();
    if (window.CLEditor) { CLEditor.onSettings(); if (!prev) setTimeout(function () { CLEditor.startIfRequested(); }, 0); }
    var modeTxt = s.layoutMode === "unified" ? "통합 모드 — 전체 동일" : "배치도 모드 — " + ({ zones4: "4구역형", zones6: "6구역형", grid: "그리드형 4×4", thrust: "돌출무대형", custom: "사용자 구획" }[s.layoutPreset] || "");
    $("simMode").textContent = modeTxt;
  }

  function renderQRPanel() {
    var per = settings.qrStrategy === "per_zone";
    var box = $("zoneQRs");
    $("qrHint").textContent = per
      ? (settings.layoutMode === "unified" ? "통합 모드에서는 구역 구분이 없어 공통 QR과 동일하게 동작합니다. 배치도 모드에서 구역별 QR을 사용하세요." : "구역별 QR을 스캔하면 해당 구역이 자동으로 지정됩니다.")
      : (settings.layoutMode === "unified" ? "공통 QR 스캔 → 바로 입장하기." : "공통 QR 스캔 → 휴대폰 배치도에서 내 구역을 선택합니다.");
    box.classList.toggle("hidden", !per);
    box.textContent = "";
    if (!per) return;
    CL.layout(settings).cells.forEach(function (c) {
      var f = document.createElement("figure");
      var img = document.createElement("img"); img.src = "/api/rooms/" + room + "/qr.svg?zone=" + encodeURIComponent(c.id); img.alt = c.label + " 구역 QR"; img.loading = "lazy";
      var cap = document.createElement("figcaption"); cap.textContent = c.label + (c.sub ? " " + c.sub : "");
      f.appendChild(img); f.appendChild(cap); box.appendChild(f);
    });
  }

  document.querySelectorAll("#qrSeg button").forEach(function (b) {
    b.addEventListener("click", function () { sendSettings({ qrStrategy: b.dataset.qr }); });
  });

  $("settingsForm").addEventListener("submit", function (e) {
    e.preventDefault();
    sendSettings({
      title: $("setTitle").value.trim(), layoutMode: radio("setMode"), layoutPreset: radio("setPreset") || undefined,
      allowZoneSwitch: $("setAllowSwitch").checked, autoHideHud: $("setAutoHide").checked, showStandbyGuide: $("setStandby").checked
    });
    msg("panelMsg", "");
  });
  document.querySelectorAll('input[name="setMode"]').forEach(function (el) {
    el.addEventListener("change", function () { $("presetField").disabled = radio("setMode") === "unified"; });
  });

  // ---------------- simulator ----------------
  $("simMap").addEventListener("click", function (e) {
    var cell = e.target.closest("[data-zone]");
    if (!cell) return;
    selectPzZone(cell.dataset.zone);
  });

  // ---------------- per-zone independent control ----------------
  function zoneIds() { return CL.layout(settings).cells.map(function (c) { return c.id; }); }
  function defaultPz() {
    var out = {};
    zoneIds().forEach(function (z, i) { out[z] = { effect: "solid", color: PALETTE[i % PALETTE.length], color2: "#FFFFFF", bpm: 60, hz: 2, speed: 1 }; });
    return out;
  }
  function buildPz() {
    var ids = zoneIds();
    var key = ids.join(",");
    if (key !== pzKey) {
      pzKey = key;
      var keep = pzPrograms; pzPrograms = defaultPz();
      ids.forEach(function (z) { if (keep[z]) pzPrograms[z] = keep[z]; });
      if (ids.indexOf(pzSelected) < 0) pzSelected = ids[0];
    }
    var sel = $("pzZone"); sel.textContent = "";
    CL.layout(settings).cells.forEach(function (c) {
      var o = document.createElement("option"); o.value = c.id; o.textContent = c.label + (c.sub ? " (" + c.sub + ")" : "");
      sel.appendChild(o);
    });
    sel.value = pzSelected;
    loadPzForm();
  }
  function loadPzForm() {
    var p = pzPrograms[pzSelected]; if (!p) return;
    $("pzEffect").value = p.effect;
    $("pzColor").value = (p.color || "#FFFFFF").toLowerCase();
    $("pzColor2").value = (p.color2 || "#FFFFFF").toLowerCase();
    $("pzBpm").value = p.bpm || 60; $("pzHz").value = p.hz || 2; $("pzSpeed").value = p.speed || 1;
  }
  function readPzForm() {
    var hz = parseFloat($("pzHz").value);
    if (!(hz > 0) || hz > 3) { msg("panelMsg", "스트로브는 최대 3.0Hz까지 가능합니다."); return null; }
    return { effect: $("pzEffect").value, color: $("pzColor").value.toUpperCase(), color2: $("pzColor2").value.toUpperCase(),
      bpm: parseFloat($("pzBpm").value) || 60, hz: hz, speed: parseFloat($("pzSpeed").value) || 1 };
  }
  function selectPzZone(z) { pzSelected = z; $("pzZone").value = z; loadPzForm(); requestPreview(); }
  $("pzZone").addEventListener("change", function () { selectPzZone($("pzZone").value); });
  function sendPz() {
    var zp = {};
    zoneIds().forEach(function (z) { zp[z] = pzPrograms[z]; });
    send({ effect: "per_zone", zonePrograms: zp });
  }
  $("pzApply").addEventListener("click", function () {
    var p = readPzForm(); if (!p || !pzSelected) return;
    pzPrograms[pzSelected] = p;
    sendPz();
  });
  $("pzStart").addEventListener("click", function () { sendPz(); });
  $("pzCopyAll").addEventListener("click", function () {
    var p = readPzForm(); if (!p) return;
    zoneIds().forEach(function (z) { pzPrograms[z] = Object.assign({}, p); });
    sendPz();
  });
  $("pzCross").addEventListener("click", function () {
    var p = readPzForm(); if (!p) return;
    var alt = Object.assign({}, p, { color: p.color2, color2: p.color });
    var L = CL.layout(settings);
    L.cells.forEach(function (c) { pzPrograms[c.id] = Object.assign({}, ((c.row + c.col) % 2 === 0) ? p : alt); });
    sendPz();
  });

  function buildSim() {
    var unified = settings.layoutMode === "unified";
    $("simMap").classList.toggle("hidden", unified);
    $("simUnified").classList.toggle("hidden", !unified);
    if (window.CLEditor && CLEditor.isEditing()) return;
    $("simMap").classList.remove("editing");
    simCells = unified ? {} : CL.renderMap($("simMap"), settings, { counts: true });
    showCounts();
    requestPreview();
  }

  function buildZoneInputs() {
    var box = $("zoneColorInputs"); box.textContent = ""; zoneInputs = {};
    CL.layout(settings).cells.forEach(function (c, i) {
      var l = document.createElement("label");
      l.appendChild(document.createTextNode(c.label));
      var inp = document.createElement("input"); inp.type = "color"; inp.value = PALETTE[i % PALETTE.length].toLowerCase();
      inp.setAttribute("aria-label", c.label + " 구역 색상");
      l.appendChild(inp); box.appendChild(l); zoneInputs[c.id] = inp;
    });
  }
  $("btnZonePalette").addEventListener("click", function () {
    Object.keys(zoneInputs).forEach(function (z, i) { zoneInputs[z].value = PALETTE[i % PALETTE.length].toLowerCase(); });
  });

  function showCounts() {
    $("audTotal").textContent = counts.total || 0;
    var z = counts.zones || {};
    $("cntNone").textContent = z.none || 0;
    Object.keys(simCells).forEach(function (id) {
      var el = simCells[id].querySelector(".zc-count");
      if (el) el.textContent = String(z[id] || 0);
    });
  }

  function rgba(col) {
    var r, g, b, m;
    if (/^#[0-9a-f]{6}$/i.test(col)) { r = parseInt(col.slice(1, 3), 16); g = parseInt(col.slice(3, 5), 16); b = parseInt(col.slice(5, 7), 16); }
    else if ((m = col.match(/\d+/g))) { r = +m[0]; g = +m[1]; b = +m[2]; }
    else return null;
    if (r + g + b < 24) return null;
    return function (a) { return "rgba(" + r + "," + g + "," + b + "," + a + ")"; };
  }
  // Stage preview renderer.
  // Performance: the preview used to repaint every zone cell on every display frame
  // (60-120 Hz on ProMotion Macs) and re-wrote multi-layer box-shadow glows, which kept the
  // GPU/renderer busy. Now it renders at most ~30 fps, only while the shown effect is
  // actually animated, and paints background only (no per-frame box-shadow).
  // Static effects (solid / zones / blackout) render once whenever something changes.
  var PREVIEW_MIN_MS = 1000 / 30 - 1.5;
  var rafId = 0, lastDrawAt = -1e9, previewDraws = 0;
  var ANIMATED = { gradient: 1, pulse: 1, strobe: 1, wave: 1, ripple: 1, rainbow: 1, twinkle: 1 };
  function isAnimated(view) {
    if (!view) return false;
    if (view.effect === "per_zone") {
      var progs = view.zonePrograms || {};
      for (var z in progs) { if (progs[z] && ANIMATED[progs[z].effect]) return true; }
      return false;
    }
    return !!ANIMATED[view.effect];
  }
  function currentView() { return simOverride || state; }
  function setBg(el, v) { if (el._bg !== v) { el._bg = v; el.style.background = v; } }
  function setBgc(el, v) { if (el._bgc !== v) { el._bgc = v; el.style.backgroundColor = v; } }

  function drawPreview() {
    previewDraws++;
    if (!(settings && !panel.classList.contains("hidden"))) return;
    var now = clock.now();
    var virtual = $("simVirtual").checked;
    var view = state;
    if (simOverride) { view = simOverride; now = simOverrideStart + (performance.now() - simOverrideWall); }
    if (settings.layoutMode === "unified") {
      setBgc($("simUnified"), view ? CL.colorAt(view, "", now, settings, 1) : "#000");
    } else {
      var L = CL.layout(settings);
      L.cells.forEach(function (c, i) {
        var el = simCells[c.id]; if (!el) return;
        el.classList.toggle("pz-sel", c.id === pzSelected);
        if (!view) { setBg(el, "#000"); return; }
        var tw = view.effect === "twinkle" || (view.effect === "per_zone" && view.zonePrograms && view.zonePrograms[c.id] && view.zonePrograms[c.id].effect === "twinkle");
        if (tw && virtual) {
          var cols = [];
          for (var k = 0; k < 3; k++) cols.push(CL.colorAt(view, c.id, now, settings, i * 3 + k + 1));
          setBg(el, "linear-gradient(90deg," + cols[0] + " 0 33%," + cols[1] + " 33% 66%," + cols[2] + " 66% 100%)");
        } else {
          setBg(el, CL.colorAt(view, c.id, now, settings, virtual ? i + 1 : 0));
        }
      });
    }
  }

  function frame(ts) {
    rafId = 0;
    if (document.hidden) return;
    var t = typeof ts === "number" ? ts : performance.now();
    if (t - lastDrawAt < PREVIEW_MIN_MS) { schedulePreview(); return; }
    lastDrawAt = t;
    drawPreview();
    if (isAnimated(currentView()) && settings && !panel.classList.contains("hidden")) schedulePreview();
  }
  function schedulePreview() {
    if (rafId) return;
    rafId = requestAnimationFrame(frame);
  }
  function requestPreview() {
    if (document.hidden) return;
    schedulePreview();
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { lastDrawAt = -1e9; requestPreview(); } });
  if ($("simVirtual")) $("simVirtual").addEventListener("change", function () { requestPreview(); });
  window.CLPreview = { request: requestPreview, draws: function () { return previewDraws; }, animated: function () { return isAnimated(currentView()); }, running: function () { return !!rafId; } };
  requestPreview();

  // ---------------- effects ----------------
  document.querySelectorAll("button.apply").forEach(function (b) {
    b.addEventListener("click", function () {
      switch (b.dataset.effect) {
        case "solid": send({ effect: "solid", color: up("solidColor") }); break;
        case "gradient": send({ effect: "gradient", color: up("gradA"), color2: up("gradB"), speed: num("gradSpeed") }); break;
        case "pulse": send({ effect: "pulse", color: up("pulseColor"), bpm: num("pulseBpm") }); break;
        case "strobe": {
          var hz = num("strobeHz");
          if (!(hz > 0) || hz > 3) { msg("panelMsg", "스트로브는 최대 3.0Hz까지 가능합니다."); return; }
          send({ effect: "strobe", color: up("strobeColor"), hz: hz }); break;
        }
        case "zones": {
          var zc = {}; Object.keys(zoneInputs).forEach(function (z) { zc[z] = zoneInputs[z].value.toUpperCase(); });
          send({ effect: "zones", zoneColors: zc }); break;
        }
        case "wave": send({ effect: "wave", color: up("waveColor"), color2: up("waveBg"), speed: num("waveSpeed"), direction: $("waveDir").value }); break;
        case "ripple": send({ effect: "ripple", color: up("rippleColor"), color2: up("rippleBg"), speed: num("rippleSpeed") }); break;
        case "rainbow": send({ effect: "rainbow", speed: num("rainbowSpeed"), direction: $("rainbowDir").value, spread: $("rainbowSpread").value }); break;
        case "twinkle": send({ effect: "twinkle", color: up("twinkleBase"), color2: up("twinkleSpark"), speed: num("twinkleSpeed") }); break;
      }
    });
  });

  // tap tempo
  var taps = [];
  $("btnTap").addEventListener("click", function () {
    var now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2500) taps = [];
    taps.push(now);
    if (taps.length > 8) taps.shift();
    if (taps.length >= 2) {
      var bpm = Math.round(60000 * (taps.length - 1) / (taps[taps.length - 1] - taps[0]));
      bpm = Math.max(10, Math.min(240, bpm));
      $("pulseBpm").value = bpm;
      $("tapInfo").textContent = bpm + " BPM";
    } else { $("tapInfo").textContent = "계속 탭하세요"; }
  });

  function blackout() { send({ effect: "blackout" }); }
  $("btnBlackout").addEventListener("click", blackout);

  function isTyping(el) { return el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA"); }
  document.addEventListener("keydown", function (e) {
    if (panel.classList.contains("hidden") || isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    // Space = play/pause (timeline.js). Esc = emergency blackout (timeline.js). 1-9 = arm scene (timeline.js).
    if (e.key && e.key.toLowerCase() === "t") { $("btnTap").click(); return; }
  });

  var CUE_FX_COLOR = { gradient: "#A855F7", rainbow: "#EC4899", blackout: "#1A1C22", per_zone: "#F97316" };
  function cueColor(cmd) {
    cmd = cmd || {};
    if (cmd.effect === "blackout") return CUE_FX_COLOR.blackout;
    if (cmd.color && /^#[0-9a-fA-F]{6}$/.test(cmd.color)) return cmd.color;
    if (cmd.zoneColors) { var k = Object.keys(cmd.zoneColors); if (k.length && /^#[0-9a-fA-F]{6}$/.test(cmd.zoneColors[k[0]])) return cmd.zoneColors[k[0]]; }
    return CUE_FX_COLOR[cmd.effect] || "#8E95A5";
  }

  function renderCues() {
    var list = $("cueList"); if (!list || list.classList.contains("scene-pads")) return; list.textContent = "";
    cues.forEach(function (c, i) {
      var wrap = document.createElement("div"); wrap.className = "cue";
      var b = document.createElement("button");
      var bar = document.createElement("span"); bar.className = "cue-bar";
      bar.style.backgroundColor = cueColor(c.command);
      b.appendChild(bar);
      if (i < 9) { var k = document.createElement("span"); k.className = "key"; k.textContent = String(i + 1); b.appendChild(k); }
      b.appendChild(document.createTextNode(c.name));
      b.title = CL.EFFECT_KO[c.command.effect] || "";
      b.addEventListener("click", function () { sendCmd({ type: "cue_trigger", id: c.id }); });
      wrap.appendChild(b);
      if (!c.builtin) {
        var d = document.createElement("button"); d.className = "del"; d.textContent = "삭제"; d.setAttribute("aria-label", c.name + " 삭제");
        d.addEventListener("click", function () { sendCmd({ type: "cue_delete", id: c.id }); });
        wrap.appendChild(d);
      }
      list.appendChild(wrap);
    });
  }

  if ($("cueForm")) $("cueForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var name = $("cueName").value.trim();
    if (!name) { msg("panelMsg", "큐 이름을 입력하세요."); return; }
    sendCmd({ type: "cue_save", name: name });
    $("cueName").value = "";
  });

  $("btnCopy").addEventListener("click", function () {
    var inp = $("joinUrl");
    var done = function () { $("btnCopy").textContent = "복사됨"; setTimeout(function () { $("btnCopy").textContent = "복사"; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inp.value).then(done, function () { inp.select(); document.execCommand("copy"); done(); });
    else { inp.select(); document.execCommand("copy"); done(); }
  });

  $("btnOpenAudience").addEventListener("click", function () {
    window.open("/join/" + room, "cl_audience_" + room + "_" + Date.now(), "noopener");
  });
  $("btnPrintQR").addEventListener("click", function () {
    window.open("/print/" + room, "cl_print_" + room, "noopener");
  });

  $("createForm").addEventListener("submit", createRoom);
  $("rejoinForm").addEventListener("submit", rejoin);
  $("btnLeave").addEventListener("click", leave);

  window.CLAdmin = {
    getState: function () { return state; },
    sendSettings: function (p) { sendSettings(p); },
    rebuildSim: function () { simKey = ""; if (settings) { buildSim(); } },
    getSettings: function () { return settings; },
    getRoom: function () { return room; },
    getCues: function () { return cues.slice(); },
    sendCmd: function (o) { sendCmd(o); },
    createRoomFor: async function (proj) {
      var body = { title: (proj && typeof proj.eventTitle === "string" && proj.eventTitle.trim()) ? proj.eventTitle.trim().slice(0, 40) : "라이트쇼 테스트 행사", layoutMode: proj && proj.layoutMode === "unified" ? "unified" : "floorplan", layoutPreset: "zones4", qrStrategy: "single" };
      try {
        var r = await fetch("/api/rooms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        var j = await r.json();
        if (!r.ok) { msg("lobbyMsg", j.error || "방 생성에 실패했습니다."); return; }
        enter(j.code, j.operatorToken);
      } catch (e) { msg("lobbyMsg", "서버에 연결할 수 없습니다."); }
    },
    send: function (cmd) { send(cmd); },
    connected: function () { return ws && ws.readyState === 1; },
    serverNow: function () { return clock.now(); },
    setSimOverride: function (st, startMs) {
      simOverride = st; simOverrideStart = startMs || 0; simOverrideWall = performance.now();
      requestPreview();
      $("stateLabel").textContent = st ? ("시뮬레이션 · " + (CL.EFFECT_KO[st.effect] || st.effect)) : (state ? (CL.EFFECT_KO[state.effect] || state.effect) : "");
    },
    // Current lighting state as configured in the right inspector (not yet applied).
    inspectorCommand: function () {
      var fx = ($("inspector") && $("inspector").dataset.fx) || "solid";
      switch (fx) {
        case "gradient": return { effect: "gradient", color: up("gradA"), color2: up("gradB"), speed: num("gradSpeed") };
        case "pulse": return { effect: "pulse", color: up("pulseColor"), bpm: num("pulseBpm") };
        case "strobe": { var hz = num("strobeHz"); return { effect: "strobe", color: up("strobeColor"), hz: (hz > 0 && hz <= 3) ? hz : 2 }; }
        case "zones": {
          var zc = {}; Object.keys(zoneInputs).forEach(function (z) { zc[z] = zoneInputs[z].value.toUpperCase(); });
          return { effect: "zones", zoneColors: zc };
        }
        case "wave": return { effect: "wave", color: up("waveColor"), color2: up("waveBg"), speed: num("waveSpeed"), direction: $("waveDir").value };
        case "ripple": return { effect: "ripple", color: up("rippleColor"), color2: up("rippleBg"), speed: num("rippleSpeed") };
        case "rainbow": return { effect: "rainbow", speed: num("rainbowSpeed"), direction: $("rainbowDir").value, spread: $("rainbowSpread").value };
        case "twinkle": return { effect: "twinkle", color: up("twinkleBase"), color2: up("twinkleSpark"), speed: num("twinkleSpeed") };
        case "per_zone": {
          var zp = {}, form = readPzForm();
          zoneIds().forEach(function (z) { zp[z] = Object.assign({}, (z === pzSelected && form) ? form : (pzPrograms[z] || { effect: "solid", color: "#FFFFFF" })); });
          return { effect: "per_zone", zonePrograms: zp };
        }
        default: return { effect: "solid", color: up("solidColor") };
      }
    },
    // Primary / secondary colors currently chosen in the inspector.
    inspectorColors: function () {
      var fx = ($("inspector") && $("inspector").dataset.fx) || "solid";
      var P = { solid: ["solidColor"], gradient: ["gradA", "gradB"], pulse: ["pulseColor"], wave: ["waveColor", "waveBg"], ripple: ["rippleColor", "rippleBg"], twinkle: ["twinkleBase", "twinkleSpark"], strobe: ["strobeColor"], per_zone: ["pzColor", "pzColor2"] };
      var ids = P[fx];
      if (!ids) return { color: up("solidColor"), color2: null, fx: fx };
      return { color: up(ids[0]), color2: ids[1] ? up(ids[1]) : null, fx: fx };
    },
    currentCommand: function () {
      if (!state) return { effect: "solid", color: "#FFFFFF" };
      var c = { effect: state.effect, color: state.color, color2: state.color2, bpm: state.bpm, hz: state.hz, speed: state.speed, direction: state.direction, spread: state.spread };
      if (state.zoneColors) c.zoneColors = state.zoneColors;
      if (state.effect === "per_zone") {
        c.zonePrograms = {};
        zoneIds().forEach(function (z) { if (pzPrograms[z]) c.zonePrograms[z] = pzPrograms[z]; });
      } else if (state.zonePrograms) c.zonePrograms = state.zonePrograms;
      return c;
    },
    msg: function (t) { msg("panelMsg", t); }
  };

  try {
    var r0 = sessionStorage.getItem("cl_room"), t0 = sessionStorage.getItem("cl_token");
    if (r0 && t0) {
      fetch("/api/rooms/" + encodeURIComponent(r0) + "/auth", { method: "POST", headers: { "X-Operator-Token": t0 } })
        .then(function (r) { if (r.ok) enter(r0, t0); });
    }
  } catch (e) {}
})();
