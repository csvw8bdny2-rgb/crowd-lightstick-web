/* global CL */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var entry = $("entry"), stage = $("stage"), hud = $("hud");
  var m = location.pathname.match(/^\/join\/([^\/]+)\/?$/);
  var code = m ? decodeURIComponent(m[1]).toUpperCase() : "";
  var params = new URLSearchParams(location.search);
  var qrZone = (params.get("zone") || "").trim();
  var zone = "", zoneLocked = false, ws = null, retry = 0, goneRetries = 0, joined = false, state = null, settings = null, wakeLock = null, hudTimer = null;
  var clock = new CL.Clock();
  var pickCells = {}, hudCells = {};
  var seed = Math.floor(Math.random() * 100000) + 1;
  try { var s0 = sessionStorage.getItem("cl_seed"); if (s0) seed = parseInt(s0, 10) || seed; else sessionStorage.setItem("cl_seed", String(seed)); } catch (e) {}

  if (!code) $("codeBox").classList.remove("hidden");
  else if (!/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(code)) { $("entryMsg").textContent = "방 코드 형식이 올바르지 않습니다."; code = ""; $("codeBox").classList.remove("hidden"); }

  function currentCode() { return code || $("codeInput").value.trim().toUpperCase(); }

  function isUnified() { return settings && settings.layoutMode === "unified"; }
  function canSwitch() { return settings && settings.layoutMode === "floorplan" && settings.allowZoneSwitch && !zoneLocked; }

  function refreshEnter() {
    var okCode = /^[A-Z2-9]{4}$/.test(currentCode());
    var okZone = !settings || isUnified() || !!zone;
    $("btnEnter").disabled = !(okCode && okZone && settings);
  }

  function renderEntry() {
    if (!settings) return;
    $("eventTitle").textContent = settings.showStandbyGuide ? (settings.title || "") : "";
    $("unifiedBox").classList.toggle("hidden", !isUnified());
    var showMap = !isUnified() && !zoneLocked;
    $("mapBox").classList.toggle("hidden", !showMap);
    // zone-QR entry stays minimal: no zone badge, just the 입장 button
    $("zoneLocked").classList.add("hidden");
    if (showMap && !Object.keys(pickCells).length) {
      pickCells = CL.renderMap($("pickMap"), settings, { pick: true, stageLabel: "무대" });
      var back = $("pickMap").querySelector(".back-label"); if (back) back.remove();
    }
    refreshEnter();
  }

  function selectZone(z) {
    zone = z;
    [pickCells, hudCells].forEach(function (cells) {
      Object.keys(cells).forEach(function (id) { cells[id].classList.toggle("sel", id === z); });
    });
    refreshEnter();
  }

  $("pickMap").addEventListener("click", function (e) { var b = e.target.closest("[data-zone]"); if (b) selectZone(b.dataset.zone); });
  $("hudMap").addEventListener("click", function (e) {
    var b = e.target.closest("[data-zone]"); if (!b) return;
    e.stopPropagation();
    selectZone(b.dataset.zone);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "zone", zone: zone }));
    $("hudMapWrap").classList.add("hidden");
    scheduleHudHide();
  });
  $("btnZoneChange").addEventListener("click", function (e) {
    e.stopPropagation();
    if (!Object.keys(hudCells).length) hudCells = CL.renderMap($("hudMap"), settings, { pick: true, stageLabel: "무대" });
    selectZone(zone);
    $("hudMapWrap").classList.toggle("hidden");
    scheduleHudHide();
  });

  async function loadRoom(c) {
    var r = await fetch("/api/rooms/" + encodeURIComponent(c));
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok || !j.exists) throw new Error(j.error || "방을 찾을 수 없습니다.");
    settings = j.settings;
    pickCells = {}; hudCells = {};
    if (isUnified()) { zone = ""; zoneLocked = false; }
    else if (qrZone && CL.zoneValid(settings, qrZone)) { zone = CL.canonicalZone(settings, qrZone); zoneLocked = true; }
    else { zoneLocked = false; if (zone && !CL.zoneValid(settings, zone)) zone = ""; }
    renderEntry();
    if (zone) selectZone(zone);
  }

  var loadedCode = "";
  async function tryLoad() {
    var c = currentCode();
    if (!/^[A-Z2-9]{4}$/.test(c) || c === loadedCode) return;
    try { await loadRoom(c); loadedCode = c; $("entryMsg").textContent = ""; }
    catch (e) { settings = null; loadedCode = ""; $("entryMsg").textContent = e.message || "서버에 연결할 수 없습니다."; refreshEnter(); }
  }
  $("codeInput").addEventListener("input", function () { refreshEnter(); tryLoad(); });
  if (code) tryLoad();

  async function requestWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try { wakeLock = await navigator.wakeLock.request("screen"); } catch (e) {}
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && joined) {
      requestWakeLock();
      if (!ws || ws.readyState > 1) { retry = 0; connect(); }
    }
  });

  function toggleFullscreen() {
    var el = document.documentElement;
    try {
      if (document.fullscreenElement) { if (document.exitFullscreen) document.exitFullscreen(); }
      else if (el.requestFullscreen) { var p = el.requestFullscreen(); if (p && p.catch) p.catch(function () {}); }
      else if (el.webkitRequestFullscreen) { el.webkitRequestFullscreen(); }
    } catch (e) {}
  }
  $("btnFullscreen").addEventListener("click", function (e) { e.stopPropagation(); toggleFullscreen(); scheduleHudHide(); });

  $("btnEnter").addEventListener("click", async function () {
    code = currentCode();
    if (!code || !settings) return;
    try { await loadRoom(code); } catch (e) { $("entryMsg").textContent = e.message; return; }
    if (!isUnified() && !zone) { $("entryMsg").textContent = "배치도에서 내 구역을 선택해 주세요."; return; }
    joined = true;
    toggleFullscreen();
    requestWakeLock();
    entry.classList.add("hidden"); stage.classList.remove("hidden");
    selectZone(zone);
    connect();
  });

  function setStatus(t) {
    var d = $("hudDot");
    d.classList.toggle("ok", t === "연결됨");
    d.classList.toggle("bad", t !== "연결됨");
    d.title = t;
  }

  function applySettings(s) {
    var layoutChanged = settings && (settings.layoutPreset !== s.layoutPreset || settings.layoutMode !== s.layoutMode || JSON.stringify(settings.floorPlan || null) !== JSON.stringify(s.floorPlan || null));
    settings = s;
    if (layoutChanged) {
      hudCells = {}; $("hudMapWrap").classList.add("hidden");
      if (zone && !CL.zoneValid(settings, zone)) zone = "";
      if (isUnified()) { zone = ""; zoneLocked = false; }
    }
    if (zoneLocked && s.allowZoneSwitch) { /* QR zone stays preselected; switching allowed via HUD */ }
    $("btnZoneChange").classList.toggle("hidden", !canSwitch() && !(zoneLocked && s.allowZoneSwitch && s.layoutMode === "floorplan"));
    selectZone(zone);
    if (!joined) { pickCells = {}; renderEntry(); if (zone) selectZone(zone); }
  }

  function connect() {
    setStatus("연결 중…");
    var sock = new WebSocket(CL.wsURL());
    ws = sock;
    sock.addEventListener("open", function () {
      sock.send(JSON.stringify({ type: "hello", role: "audience", room: code, zone: isUnified() ? "" : zone }));
      retry = 0; goneRetries = 0;
      setStatus("연결됨");
      clock = new CL.Clock();
      ping(sock);
    });
    sock.addEventListener("message", function (ev) {
      var mm; try { mm = JSON.parse(ev.data); } catch (e) { return; }
      if (mm.type === "state") { state = mm.state; if (typeof mm.serverTimeMs === "number" && clock.samples === 0) { clock.offset = mm.serverTimeMs - Date.now(); } }
      else if (mm.type === "settings") { applySettings(mm.settings); }
      else if (mm.type === "pong" && typeof mm.t === "number") { clock.onPong(mm.t, mm.serverTimeMs, Date.now()); }
      else if (mm.type === "error" && mm.message) { setStatus(mm.message); }
    });
    sock.addEventListener("close", function (ev) {
      if (!joined || sock !== ws) return;
      if (ev.code === 4004 && goneRetries < 10) {
        // server may be restarting (desktop app auto-restart); rooms are restored from disk
        goneRetries++;
        setStatus("재연결 중…");
        setTimeout(function () { if (joined) connect(); }, 1000);
        return;
      }
      if (ev.code === 4004) { setStatus("방이 종료되었습니다"); return; }
      setStatus("재연결 중…");
      var delay = Math.min(15000, 500 * Math.pow(2, retry++)) * (0.7 + Math.random() * 0.6);
      setTimeout(function () { if (joined && sock === ws) connect(); }, delay);
    });
  }

  function ping(sock) {
    if (sock.readyState !== 1) return;
    sock.send(JSON.stringify({ type: "ping", t: Date.now() }));
    setTimeout(function () { ping(sock); }, clock.samples < 5 ? 1000 : 15000);
  }


  function scheduleHudHide() {
    clearTimeout(hudTimer);
    if (settings && !settings.autoHideHud) return;
    hudTimer = setTimeout(function () { hud.classList.add("hidden"); $("hudMapWrap").classList.add("hidden"); }, 2500);
  }
  stage.addEventListener("click", function () {
    setStatus((ws && ws.readyState === 1 ? "연결됨" : "재연결 중…"));
    hud.classList.remove("hidden"); scheduleHudHide();
  });
  hud.addEventListener("click", function (e) { e.stopPropagation(); scheduleHudHide(); });
  $("btnExit").addEventListener("click", function () {
    joined = false;
    if (ws) { var s = ws; ws = null; s.close(); }
    if (wakeLock) { try { wakeLock.release(); } catch (e) {} }
    try { if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
    stage.classList.add("hidden"); hud.classList.add("hidden"); entry.classList.remove("hidden");
    stage.style.backgroundColor = "#000";
  });

  var last = "";
  function frame() {
    if (joined) {
      var c = state ? CL.colorAt(state, isUnified() ? "" : zone, clock.now(), settings, seed) : "#000000";
      if (c !== last) { stage.style.backgroundColor = c; last = c; }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
