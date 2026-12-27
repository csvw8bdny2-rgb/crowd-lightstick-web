/* global CL, CLAdmin */
// Music sync + time-coded show timeline. Audio is decoded locally only
// (file input -> ArrayBuffer -> AudioContext.decodeAudioData). No microphone,
// no getUserMedia, no upload.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var tl = { markers: [], snapOn: true, skimmer: true, cues: [], duration: 30, pos: 0, playing: false, speed: 1, loop: false, mode: "sim", lastTick: 0, activeIdx: -1, sel: -1, snap: 1, zoom: 1 };
  var audio = { ctx: null, buffer: null, el: null, url: null, mediaSrc: null, knownDuration: 0, loadSeq: 0, source: null, analyser: null, startedAt: 0, offset: 0, name: "", peaks: null, sections: null, bpm: 0 };
  var liveBeatLast = 0, liveBeatOn = false, beatArmed = true, bassAvg = 0;
  var lastRoom = null;

  function fmt(s) {
    s = Math.max(0, s || 0);
    var m = Math.floor(s / 60), r = s - m * 60;
    return (m < 10 ? "0" : "") + m + ":" + (r < 10 ? "0" : "") + r.toFixed(1);
  }
  function tlMsg(t) { $("tlMsg").textContent = t || ""; if (t) setTimeout(function () { if ($("tlMsg").textContent === t) $("tlMsg").textContent = ""; }, 3500); }
  function uid() { return "t" + Math.random().toString(36).slice(2, 9); }
  function settings() { return (window.CLAdmin && CLAdmin.getSettings()) || { layoutMode: "floorplan", layoutPreset: "zones4" }; }
  function zoneIds() { return CL.layout(settings()).cells.map(function (c) { return c.id; }); }

  // ---------------- default demo timeline (30s) ----------------
  function demoTimeline() {
    var ids = zoneIds();
    var cross = {}, alt = {};
    CL.layout(settings()).cells.forEach(function (c) {
      var even = (c.row + c.col) % 2 === 0;
      cross[c.id] = even ? { effect: "pulse", color: "#FF2D55", color2: "#FFFFFF", bpm: 120, hz: 2, speed: 1 } : { effect: "pulse", color: "#0A84FF", color2: "#FFFFFF", bpm: 60, hz: 2, speed: 1 };
      alt[c.id] = even ? { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", bpm: 60, hz: 2, speed: 1.2 } : { effect: "solid", color: "#FFD60A", color2: "#FFFFFF", bpm: 60, hz: 2, speed: 1 };
    });
    void ids;
    return [
      { id: uid(), start: 0, label: "오프닝 별빛", command: { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", speed: 1 } },
      { id: uid(), start: 6, label: "구역 교차 펄스", command: { effect: "per_zone", zonePrograms: cross } },
      { id: uid(), start: 12, label: "무대 파동", command: { effect: "ripple", color: "#00E5FF", color2: "#05051A", speed: 1.2 } },
      { id: uid(), start: 18, label: "구역 교차 별빛", command: { effect: "per_zone", zonePrograms: alt } },
      { id: uid(), start: 23, label: "무지개 웨이브", command: { effect: "rainbow", speed: 1.5, direction: "lr", spread: "zones" } },
      { id: uid(), start: 28, label: "암전", command: { effect: "blackout" } }
    ];
  }

  function sortCues() { tl.cues.sort(function (a, b) { return a.start - b.start; }); }

  function cueAt(t) {
    var idx = -1;
    for (var i = 0; i < tl.cues.length; i++) if (tl.cues[i].start <= t + 1e-6) idx = i;
    return idx;
  }

  function stateFromCue(cue, t) {
    var c = cue.command || {};
    return {
      effect: c.effect, color: c.color || "#FFFFFF", color2: c.color2 || "#1E3AFF", bpm: c.bpm || 60, hz: Math.min(c.hz || 2, 3),
      speed: c.speed || 1, direction: c.direction || "fb", spread: c.spread || "zones", zoneColors: c.zoneColors || {},
      zonePrograms: c.zonePrograms || {}, startedAtMs: (t - cue.start) * 1000, revision: 1
    };
  }

  // ---------------- rendering ----------------
  // snap helpers: tl.snap is the grid interval in seconds (0.1 = free)
  function snapT(t, free, exceptCue) {
    if (!tl.snapOn && !free) free = true;
    if (!free && tl.snapOn !== false) {
      // magnetic snap to neighbouring scene boundaries (within ~8px)
      var tol = 8 / trackWidth() * tl.duration, best = null;
      tl.cues.forEach(function (c) {
        if (c === exceptCue) return;
        if (Math.abs(c.start - t) <= tol && (best === null || Math.abs(c.start - t) < Math.abs(best - t))) best = c.start;
      });
      if (best !== null) return Math.max(0, Math.min(tl.duration, Math.round(best * 10) / 10));
    }
    var g = free ? 0.1 : (tl.snap || 0.1);
    t = Math.round(t / g) * g;
    t = Math.round(t * 10) / 10;
    return Math.max(0, Math.min(tl.duration, t));
  }
  function trackWidth() { return $("tlTrack").getBoundingClientRect().width || 1; }
  function timeAtX(clientX) {
    var r = $("tlTrack").getBoundingClientRect();
    return Math.max(0, Math.min(tl.duration, (clientX - r.left) / (r.width || 1) * tl.duration));
  }
  function niceStep(minPx) {
    var pxPerSec = trackWidth() / tl.duration;
    var steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    for (var i = 0; i < steps.length; i++) if (steps[i] * pxPerSec >= minPx) return steps[i];
    return 600;
  }
  // Grid lines are drawn on one viewport-sized canvas (no thousands of DOM nodes on long shows).
  // Minor lines follow the user's 눈금 간격 (snap) but are thinned automatically when denser than ~6px;
  // major lines follow the adaptive ruler step so they always line up with labels.
  function gridCanvas() {
    var g = $("tlGrid"); if (!g) return null;
    var cv = g.querySelector("canvas");
    if (!cv) { g.textContent = ""; cv = document.createElement("canvas"); cv.className = "tl-grid-canvas"; g.appendChild(cv); }
    return cv;
  }
  var gridLineCount = 0;
  function renderGrid() {
    var cv = gridCanvas(); if (!cv) return;
    var sc = $("tlScroll");
    var full = trackWidth();
    var vw = sc ? sc.clientWidth : full;
    var vl = sc ? sc.scrollLeft : 0;
    var h = cv.parentElement.clientHeight || 112;
    cv.style.position = "absolute"; cv.style.top = "0"; cv.style.left = vl + "px"; cv.style.width = vw + "px"; cv.style.height = "100%";
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(vw * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(vw * dpr); cv.height = Math.round(h * dpr); }
    var g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, vw, h);
    var pxPerSec = full / tl.duration;
    var iv = tl.snap || 1;
    var minor = iv;
    while (minor * pxPerSec < 6) minor *= 2;
    var major = niceStep(64);
    if (major < minor) major = minor;
    var t0 = vl / pxPerSec, t1 = Math.min(tl.duration, (vl + vw) / pxPerSec);
    var count = 0;
    function line(t, col) {
      var x = Math.round(t * pxPerSec - vl) + 0.5;
      g.strokeStyle = col; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); count++;
    }
    g.lineWidth = 1;
    if (minor < major) {
      for (var t = Math.ceil(t0 / minor - 1e-6) * minor; t <= t1 + 1e-6; t += minor) {
        if (Math.abs(t / major - Math.round(t / major)) < 1e-6) continue;
        line(t, "rgba(255,255,255,.07)");
      }
    }
    for (var t2 = Math.ceil(t0 / major - 1e-6) * major; t2 <= t1 + 1e-6; t2 += major) line(t2, "rgba(255,255,255,.17)");
    gridLineCount = count;
    cv.dataset.lines = String(count);
  }

  function renderRuler() {
    renderGrid();
    var r = $("tlRuler"); r.textContent = "";
    // labels need ~64px each; choose the smallest nice step that keeps them apart at any zoom
    var step = niceStep(64);
    var pxPerSec = trackWidth() / tl.duration;
    var sc = $("tlScroll");
    var vl = sc ? sc.scrollLeft : 0, vw = sc ? sc.clientWidth : trackWidth();
    // only build labels near the visible window (long, zoomed-in shows)
    var first = Math.max(0, Math.floor((vl - vw) / pxPerSec / step) * step);
    var last = Math.min(tl.duration, (vl + 2 * vw) / pxPerSec + step);
    for (var sv = first; sv <= last + 1e-6; sv += step) {
      var sec = Math.round(sv * 10) / 10;
      var el = document.createElement("span");
      el.className = "tick";
      el.style.left = (sec / tl.duration * 100) + "%";
      var m = Math.floor(sec / 60), ss = sec - m * 60;
      el.textContent = (m < 10 ? "0" : "") + m + ":" + (step < 1 ? (ss < 10 ? "0" : "") + ss.toFixed(1) : (Math.floor(ss) < 10 ? "0" : "") + Math.floor(ss));
      r.appendChild(el);
    }
  }
  var rulerScrollPending = false;
  if ($("tlScroll")) $("tlScroll").addEventListener("scroll", function () {
    if (rulerScrollPending) return;
    rulerScrollPending = true;
    requestAnimationFrame(function () { rulerScrollPending = false; renderRuler(); drawWave(); });
  }, { passive: true });

  var freshId = null, freshTimer = null;
  function markFresh(c) {
    freshId = c.id;
    clearTimeout(freshTimer);
    freshTimer = setTimeout(function () { freshId = null; renderCues(); }, 950);
  }
  function syncUpdateBtn() {
    var b = $("tlUpdateSel"); if (!b) return;
    var on = tl.sel >= 0 && !!tl.cues[tl.sel];
    b.disabled = !on;
    b.textContent = on ? "선택 블록 업데이트 (블록 " + (tl.sel + 1) + ")" : "선택 블록 업데이트";
  }

  var COLORS = { solid: "#6b7280", gradient: "#a855f7", pulse: "#f59e0b", strobe: "#ef4444", zones: "#10b981", wave: "#3b82f6", ripple: "#06b6d4", rainbow: "#ec4899", twinkle: "#6366f1", blackout: "#111827", per_zone: "#f97316" };

  function mmss(t) { var m = Math.floor(t / 60), ss = Math.floor(t % 60); return (m < 10 ? "0" : "") + m + ":" + (ss < 10 ? "0" : "") + ss; }

  function renderCues() {
    sortCues();
    var box = $("tlCues"); box.textContent = "";
    tl.cues.forEach(function (c, i) {
      var end = i + 1 < tl.cues.length ? tl.cues[i + 1].start : tl.duration;
      var el = document.createElement("div");
      el.className = "tl-cue" + (i === tl.sel ? " sel" : "") + (i === tl.activeIdx ? " active" : "");
      el.dataset.idx = String(i);
      el.style.left = (Math.min(c.start, tl.duration) / tl.duration * 100) + "%";
      el.style.width = Math.max(0.5, (Math.max(0, end - c.start)) / tl.duration * 100) + "%";
      el.style.backgroundColor = COLORS[(c.command || {}).effect] || "#555";
      el.textContent = mmss(c.start) + " " + c.label;
      if (c.id === freshId) el.classList.add("fresh");
      var trimH = document.createElement("span"); trimH.className = "tl-trim"; trimH.title = "왼쪽 가장자리를 드래그하여 시작 시간 조절";
      el.appendChild(trimH);
      el.title = "블록 " + (i + 1) + " · " + fmt(c.start) + " " + c.label + " · " + (CL.EFFECT_KO[(c.command || {}).effect] || "") + " (드래그로 시간 이동)";
      attachDrag(el, c);
      box.appendChild(el);
    });
    var sel = $("tlSel"); sel.textContent = "";
    tl.cues.forEach(function (c, i) {
      var o = document.createElement("option"); o.value = String(i); o.textContent = "블록 " + (i + 1) + " · " + fmt(c.start) + " " + c.label;
      sel.appendChild(o);
    });
    if (tl.sel >= 0 && tl.sel < tl.cues.length) sel.value = String(tl.sel);
    renderSceneList();
    markCuePads();
    syncUpdateBtn();
  }

  function renderSceneList() {
    var list = $("sceneList"); if (!list) return;
    list.textContent = "";
    if (!tl.cues.length) { var e = document.createElement("span"); e.className = "muted small"; e.textContent = "이펙트 블록이 없습니다. 음원을 첨부하고 '음원 분석 · 이펙트 자동 생성'을 눌러 보세요."; list.appendChild(e); return; }
    tl.cues.forEach(function (c, i) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "scene-btn" + (i === tl.sel ? " sel" : "") + (i === tl.activeIdx ? " active" : "");
      b.dataset.idx = String(i);
      var bar = document.createElement("span"); bar.className = "scene-bar"; bar.style.backgroundColor = COLORS[(c.command || {}).effect] || "#555";
      var n = document.createElement("span"); n.className = "scene-no"; n.textContent = "블록 " + (i + 1);
      var t = document.createElement("span"); t.className = "scene-time"; t.textContent = fmt(c.start);
      var l = document.createElement("span"); l.className = "scene-label"; l.textContent = c.label;
      b.appendChild(bar); b.appendChild(n); b.appendChild(t); b.appendChild(l);
      b.title = fmt(c.start) + " " + c.label + " · " + (CL.EFFECT_KO[(c.command || {}).effect] || "");
      b.addEventListener("click", function () { jumpToScene(tl.cues.indexOf(c)); });
      list.appendChild(b);
    });
  }

  function markCuePads() {
    var pads = document.querySelectorAll("#cueList .cue");
    pads.forEach(function (w) {
      var b = w.querySelector("button"); if (!b) return;
      var name = (b.textContent || "").replace(/^\d/, "").trim();
      var hit = -1;
      for (var i = 0; i < tl.cues.length; i++) if (tl.cues[i].label === name) { hit = i; break; }
      w.classList.toggle("scene-linked", hit >= 0);
      w.classList.toggle("scene-sel", hit >= 0 && hit === tl.sel);
    });
  }

  function selectCue(i) {
    tl.sel = i;
    var c = tl.cues[i];
    if (c) { $("tlStart").value = c.start; $("tlLabel").value = c.label; }
    renderCues();
  }

  function jumpToScene(i) {
    sortCues();
    var c = tl.cues[i];
    if (!c) return;
    tl.sel = i;
    tl.pos = Math.max(0, Math.min(tl.duration, c.start));
    if (tl.playing) { tl.lastTick = performance.now(); startAudio(tl.pos); }
    $("tlStart").value = c.start; $("tlLabel").value = c.label;
    tl.activeIdx = i;
    var st = stateFromCue(c, tl.pos);
    if (tl.mode === "sim") {
      CLAdmin.setSimOverride(st, 0);
    } else {
      CLAdmin.setSimOverride(null);
      CLAdmin.send(c.command);
    }
    renderCues();
    renderHead();
    tlMsg("블록 " + (i + 1) + " · " + c.label + " (" + fmt(c.start) + ")로 이동했습니다.");
  }

  function attachDrag(el, c) {
    var down = null;
    el.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      e.stopPropagation();
      var trim = !!(e.target && e.target.classList && e.target.classList.contains("tl-trim"));
      down = { x: e.clientX, start: c.start, moved: false, w: trackWidth(), trim: trim };
      if (trim) el.classList.add("trimming");
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
    });
    el.addEventListener("pointermove", function (e) {
      if (!down) return;
      var dx = e.clientX - down.x;
      if (!down.moved && Math.abs(dx) < 4) return;
      down.moved = true;
      el.classList.add("dragging");
      showDragTip(c.start);
      var t = snapT(down.start + dx / down.w * tl.duration, e.shiftKey, c);
      c.start = t;
      el.style.left = (t / tl.duration * 100) + "%";
      el.textContent = mmss(t) + " " + c.label;
      showDragTip(t);
      showSnapGuide(t, !e.shiftKey && tl.snap > 0.1);
    });
    function up(e) {
      if (!down) return;
      var moved = down.moved, wasTrim = down.trim; down = null;
      el.classList.remove("dragging");
      el.classList.remove("trimming");
      hideDragTip();
      hideSnapGuide();
      if (moved) lastDragEnd = performance.now();
      if (moved) {
        sortCues();
        var i = tl.cues.indexOf(c);
        tl.sel = i;
        $("tlStart").value = c.start; $("tlLabel").value = c.label;
        tl.activeIdx = -2;
        renderCues();
        markChanged();
        tlMsg("'" + c.label + "' 블록" + (wasTrim ? "의 시작을 " : "을 ") + fmt(c.start) + "로 옮겼습니다.");
      } else {
        jumpToScene(tl.cues.indexOf(c));
      }
    }
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", function () { down = null; el.classList.remove("dragging"); hideDragTip(); hideSnapGuide(); });
    el.addEventListener("dblclick", function (e) { e.stopPropagation(); });
    el.addEventListener("click", function (e) { e.stopPropagation(); });
  }

  var lastDragEnd = 0;
  function showDragTip(t) {
    var tip = $("tlDragTip"); if (!tip) return;
    tip.textContent = fmt(t);
    tip.style.left = (Math.max(0, Math.min(tl.duration, t)) / tl.duration * 100) + "%";
    tip.classList.remove("hidden");
  }
  function hideDragTip() { var tip = $("tlDragTip"); if (tip) tip.classList.add("hidden"); }
  function showSnapGuide(t, on) {
    var g = $("tlSnapGuide"); if (!g) return;
    if (!on) { g.classList.add("hidden"); return; }
    g.style.left = (t / tl.duration * 100) + "%";
    g.classList.remove("hidden");
  }
  function hideSnapGuide() { var g = $("tlSnapGuide"); if (g) g.classList.add("hidden"); }

  function syncTransport() {
    document.querySelectorAll("[data-tr=toggle]").forEach(function (b) {
      b.classList.toggle("playing", tl.playing);
      b.setAttribute("aria-pressed", tl.playing ? "true" : "false");
      var ico = b.querySelector(".tr-ico"), lab = b.querySelector(".tr-label");
      if (ico) ico.textContent = tl.playing ? "⏸" : "▶";
      if (lab) lab.textContent = tl.playing ? "일시정지" : "재생";
    });
    var d = $("dock"); if (d) d.classList.toggle("playing", tl.playing);
  }

  function renderHead() {
    $("tlHead").style.left = (Math.min(tl.pos, tl.duration) / tl.duration * 100) + "%";
    var txt = fmt(tl.pos) + " / " + fmt(tl.duration);
    $("tlTime").textContent = txt;
    if ($("tlTimeBig")) $("tlTimeBig").textContent = txt;
    syncTransport();
  }

  function drawWave() {
    var cv = $("waveCanvas");
    var sc = $("tlScroll");
    var full = cv.parentElement ? cv.parentElement.getBoundingClientRect().width : cv.clientWidth;
    var vw = sc ? sc.clientWidth : full;
    var vl = sc ? sc.scrollLeft : 0;
    // keep the canvas viewport-sized and pinned to the visible area (64x zoom of a 20 min show would otherwise need a >60,000px canvas)
    var sliced = full > vw + 2;
    if (sliced) {
      cv.style.position = "absolute"; cv.style.left = vl + "px"; cv.style.width = vw + "px"; cv.style.right = "auto";
    } else {
      cv.style.position = ""; cv.style.left = ""; cv.style.width = ""; cv.style.right = "";
    }
    var w = cv.clientWidth || 600, h = cv.clientHeight || 56;
    var offT = sliced ? vl / full * tl.duration : 0;
    var spanT = sliced ? vw / full * tl.duration : tl.duration;
    if (cv.width !== w * 2) { cv.width = w * 2; cv.height = h * 2; }
    var g = cv.getContext("2d");
    g.setTransform(2, 0, 0, 2, 0, 0);
    g.clearRect(0, 0, w, h);
    if (!audio.peaks) return;
    var n = audio.peaks.length;
    // sections background
    if (audio.sections) {
      var secColor = { intro: "rgba(99,102,241,.18)", buildup: "rgba(245,158,11,.18)", chorus: "rgba(236,72,153,.20)", outro: "rgba(16,185,129,.16)" };
      audio.sections.forEach(function (s) {
        g.fillStyle = secColor[s.kind] || "transparent";
        g.fillRect((s.start - offT) / spanT * w, 0, (s.end - s.start) / spanT * w, h);
      });
    }
    g.fillStyle = "#9fc0ff";
    var span = audioDuration() || tl.duration;
    for (var x = 0; x < w; x++) {
      var t = offT + x / w * spanT;
      if (t > span) break;
      var i = Math.floor(t / span * n);
      var p = audio.peaks[Math.min(n - 1, i)] || 0;
      var bh = Math.max(1, p * (h - 4));
      g.fillRect(x, (h - bh) / 2, 1, bh);
    }
  }

  function computePeaks(buf) {
    var ch = buf.getChannelData(0), n = 1200, block = Math.floor(ch.length / n) || 1, out = [];
    var max = 0;
    for (var i = 0; i < n; i++) {
      var s = i * block, e = Math.min(ch.length, s + block), peak = 0;
      for (var j = s; j < e; j += 4) { var v = Math.abs(ch[j]); if (v > peak) peak = v; }
      out.push(peak); if (peak > max) max = peak;
    }
    if (max > 0) out = out.map(function (v) { return v / max; });
    return out;
  }

  // ---------------- audio loading ----------------
  function ctx() {
    if (!audio.ctx) audio.ctx = new (window.AudioContext || window.webkitAudioContext)();
    return audio.ctx;
  }

  function setBuffer(buf, name) {
    stopAudio();
    releaseElement();
    audio.buffer = buf; audio.name = name;
    audio.peaks = computePeaks(buf);
    audio.sections = null;
    tl.duration = Math.max(1, Math.round(buf.duration * 10) / 10);
    $("tlDuration").value = tl.duration;
    $("musicInfo").textContent = name + " · " + fmt(buf.duration) + " · " + buf.sampleRate + "Hz";
    $("analysisInfo").textContent = "";
    tl.pos = 0; tl.activeIdx = -1;
    renderRuler(); renderCues(); renderHead(); drawWave();
  }

  // Uploaded audio files play through an <audio> element (streaming decode by the browser):
  // a 20-minute stereo track decoded to PCM would need ~400 MB of RAM and could freeze the UI.
  // Waveform peaks + analysis use a separate low-rate (8 kHz) decode held only for analysis.
  function releaseElement() {
    if (audio.el) { try { audio.el.pause(); } catch (e) {} try { audio.el.removeAttribute("src"); audio.el.load(); } catch (e) {} }
    if (audio.url) { try { URL.revokeObjectURL(audio.url); } catch (e) {} }
    audio.el = null; audio.url = null; audio.mediaSrc = null; audio.knownDuration = 0;
  }
  function lowRateCtx() {
    try { return new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 8000, 8000); } catch (e) { return ctx(); }
  }
  function computePeaksFrom(ch, n) {
    n = n || 2400;
    var block = Math.floor(ch.length / n) || 1, out = [], max = 0;
    var stride = block > 64 ? 2 : 1;
    for (var i = 0; i < n; i++) {
      var s0 = i * block, e = Math.min(ch.length, s0 + block), peak = 0;
      for (var j = s0; j < e; j += stride) { var v = Math.abs(ch[j]); if (v > peak) peak = v; }
      out.push(peak); if (peak > max) max = peak;
    }
    if (max > 0) out = out.map(function (v) { return v / max; });
    return out;
  }
  function loadAudioFile(f) {
    if (!f) return;
    if (f.size > 400 * 1024 * 1024) { tlMsg("파일이 너무 큽니다 (최대 400MB)."); return; }
    var seq = ++audio.loadSeq;
    stopAudio();
    releaseElement();
    audio.buffer = null; audio.analysis = null; audio.peaks = null; audio.sections = null;
    var el = new Audio();
    el.preload = "auto";
    var url = URL.createObjectURL(f);
    audio.el = el; audio.url = url; audio.name = f.name;
    $("musicInfo").textContent = f.name + " · 불러오는 중…";
    var meta = new Promise(function (resolve, reject) {
      el.addEventListener("loadedmetadata", function () { resolve(); }, { once: true });
      el.addEventListener("error", function () { reject(new Error("audio")); }, { once: true });
    });
    el.src = url;
    meta.then(function () {
      if (seq !== audio.loadSeq) return;
      var d = isFinite(el.duration) ? el.duration : 0;
      audio.knownDuration = d;
      if (d > 0) { tl.duration = Math.max(1, Math.min(3600, Math.round(d * 10) / 10)); $("tlDuration").value = tl.duration; }
      $("musicInfo").textContent = f.name + " · " + fmt(d) + " · 스트리밍 재생";
      $("analysisInfo").textContent = "";
      tl.pos = 0; tl.activeIdx = -1;
      renderRuler(); renderCues(); renderHead(); drawWave();
      markChanged();
      return f.arrayBuffer().then(function (ab) {
        if (seq !== audio.loadSeq) return null;
        return lowRateCtx().decodeAudioData(ab);
      }).then(function (buf) {
        if (!buf || seq !== audio.loadSeq) return;
        audio.peaks = computePeaksFrom(buf.getChannelData(0), 2400);
        audio.analysis = buf;
        if (!audio.knownDuration && buf.duration) { audio.knownDuration = buf.duration; }
        drawWave();
        $("musicInfo").textContent = f.name + " · " + fmt(audioDuration()) + " · 스트리밍 재생 · 파형 준비됨";
      }).catch(function () {
        if (seq === audio.loadSeq) $("musicInfo").textContent = f.name + " · " + fmt(audioDuration()) + " · 스트리밍 재생 (파형 생성 불가)";
      });
    }).catch(function () {
      if (seq !== audio.loadSeq) return;
      $("musicInfo").textContent = "음원을 읽을 수 없습니다.";
      releaseElement();
    });
  }
  $("audioFile").addEventListener("change", function () {
    var f = $("audioFile").files && $("audioFile").files[0];
    loadAudioFile(f);
    $("audioFile").value = "";
  });

  // Sample 24s multi-section rhythmic test track synthesized in memory.
  $("btnSample").addEventListener("click", function () {
    var sr = 22050, dur = 24;
    var off = new OfflineAudioContext(1, sr * dur, sr);
    var bpm = 120, beat = 60 / bpm;
    function env(node, t, a, d, peak) {
      node.gain.setValueAtTime(0.0001, t);
      node.gain.exponentialRampToValueAtTime(peak, t + a);
      node.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    }
    function kick(t, amp) {
      var o = off.createOscillator(), g = off.createGain();
      o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.18);
      env(g, t, 0.005, 0.25, amp); o.connect(g); g.connect(off.destination); o.start(t); o.stop(t + 0.3);
    }
    function hat(t, amp) {
      var len = Math.floor(sr * 0.05), b = off.createBuffer(1, len, sr), d = b.getChannelData(0);
      for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      var src = off.createBufferSource(), g = off.createGain(); src.buffer = b; g.gain.value = amp;
      src.connect(g); g.connect(off.destination); src.start(t);
    }
    function tone(t, f, d, amp, type) {
      var o = off.createOscillator(), g = off.createGain(); o.type = type || "sawtooth"; o.frequency.value = f;
      env(g, t, 0.02, d, amp); o.connect(g); g.connect(off.destination); o.start(t); o.stop(t + d + 0.05);
    }
    var chords = [220, 261.63, 329.63];
    for (var t = 0; t < dur; t += beat) {
      if (t < 6) { // 잔잔한 인트로
        if (Math.abs(t % (beat * 4)) < 1e-6) { tone(t, 220, beat * 3.5, 0.12, "sine"); tone(t, 329.63, beat * 3.5, 0.08, "sine"); }
      } else if (t < 12) { // 빌드업
        kick(t, 0.5); hat(t + beat / 2, 0.15 + (t - 6) * 0.03);
        tone(t, 440 * (1 + (t - 6) / 12), beat * 0.4, 0.08 + (t - 6) * 0.015, "triangle");
      } else if (t < 19) { // 하이라이트/후렴
        kick(t, 0.95); hat(t + beat / 2, 0.3); hat(t + beat / 4, 0.15);
        chords.forEach(function (f) { tone(t, f, beat * 0.8, 0.12, "sawtooth"); });
        tone(t + beat / 2, 659.25, beat * 0.3, 0.1, "square");
      } else { // 브레이크/엔딩
        if (Math.abs((t - 19) % (beat * 4)) < 1e-6) tone(t, 196, beat * 3, 0.1 * Math.max(0.2, 1 - (t - 19) / 5), "sine");
      }
    }
    $("musicInfo").textContent = "샘플 음원 생성 중…";
    off.startRendering().then(function (buf) { setBuffer(buf, "샘플 테스트 음원 (24초)"); }).catch(function () { $("musicInfo").textContent = "샘플 생성 실패"; });
  });

  // ---------------- analysis & auto cues ----------------
  function analyze(buf) {
    var ch = buf.getChannelData(0), sr = buf.sampleRate, win = 0.25;
    var n = Math.max(1, Math.floor(buf.duration / win)), rms = [];
    for (var i = 0; i < n; i++) {
      var s = Math.floor(i * win * sr), e = Math.min(ch.length, Math.floor((i + 1) * win * sr)), sum = 0;
      for (var j = s; j < e; j++) sum += ch[j] * ch[j];
      rms.push(Math.sqrt(sum / Math.max(1, e - s)));
    }
    // smooth
    var sm = rms.map(function (_, i) { var a = rms[Math.max(0, i - 1)], b = rms[i], c = rms[Math.min(n - 1, i + 1)]; return (a + b + c) / 3; });
    var sorted = sm.slice().sort(function (a, b) { return a - b; });
    var q = function (p) { return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]; };
    var peak = sorted[sorted.length - 1] || 1;
    // absolute thresholds relative to the track peak (robust for tracks with long quiet parts)
    var lo = peak * 0.3, hi = peak * 0.68;
    // onset envelope & tempo via autocorrelation
    var onset = sm.map(function (v, i) { return i ? Math.max(0, v - sm[i - 1]) : 0; });
    var bestLag = 0, best = -1;
    for (var lag = Math.round(60 / 180 / win); lag <= Math.round(60 / 60 / win); lag++) {
      var acc = 0;
      for (var k = lag; k < onset.length; k++) acc += onset[k] * onset[k - lag];
      if (acc > best) { best = acc; bestLag = lag; }
    }
    var bpm = bestLag ? Math.round(60 / (bestLag * win)) : 120;
    // sections: classify windows then merge
    // 1-second moving average so beat-level RMS swings do not fragment sections
    var avg = sm.map(function (_, i) { var s = 0, c = 0; for (var k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) { s += sm[k]; c++; } return s / c; });
    var kinds = avg.map(function (v, i) {
      if (v >= hi) return "chorus";
      if (v <= lo) return "quiet";
      return "buildup";
    });
    var secs = [];
    kinds.forEach(function (kd, i) {
      var last = secs[secs.length - 1];
      if (last && last.kind === kd) last.end = (i + 1) * win;
      else secs.push({ kind: kd, start: i * win, end: (i + 1) * win });
    });
    // merge very short sections (<2s) into previous
    var merged = [];
    secs.forEach(function (s) {
      var last = merged[merged.length - 1];
      if (last && (s.end - s.start) < 2) last.end = s.end;
      else if (last && last.kind === s.kind) last.end = s.end;
      else merged.push(s);
    });
    merged.forEach(function (s, i) {
      if (s.kind === "quiet") s.kind = (i === 0) ? "intro" : (i === merged.length - 1 ? "outro" : "quiet");
    });
    if (merged.length) merged[merged.length - 1].end = buf.duration;
    return { rms: sm, bpm: bpm, sections: merged, peak: peak };
  }

  var SEC_KO = { intro: "인트로", quiet: "잔잔한 구간", buildup: "빌드업", chorus: "하이라이트/후렴", outro: "엔딩" };

  function autoCues(res) {
    var cues = [];
    var beatBpm = Math.max(40, Math.min(180, res.bpm || 120));
    res.sections.forEach(function (s, i) {
      var start = Math.round(s.start * 10) / 10;
      if (s.kind === "intro" || s.kind === "quiet") {
        cues.push({ id: uid(), start: start, label: SEC_KO[s.kind] + " 별빛", command: { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", speed: 0.8 } });
      } else if (s.kind === "buildup") {
        cues.push({ id: uid(), start: start, label: "빌드업 웨이브", command: { effect: "wave", color: "#0A84FF", color2: "#101030", speed: 1.2, direction: i % 2 ? "lr" : "fb" } });
      } else if (s.kind === "chorus") {
        var cross = {};
        CL.layout(settings()).cells.forEach(function (c) {
          var even = (c.row + c.col) % 2 === 0;
          cross[c.id] = even ? { effect: "pulse", color: "#FF2D55", color2: "#FFD60A", bpm: beatBpm, hz: 2, speed: 1 } : { effect: "pulse", color: "#0A84FF", color2: "#FFFFFF", bpm: Math.max(10, beatBpm / 2), hz: 2, speed: 1 };
        });
        cues.push({ id: uid(), start: start, label: "후렴 구역 교차 펄스", command: { effect: "per_zone", zonePrograms: cross } });
        var mid = Math.round(((s.start + s.end) / 2) * 10) / 10;
        if (s.end - s.start >= 4) cues.push({ id: uid(), start: mid, label: "후렴 무대 파동", command: { effect: "ripple", color: "#FFD60A", color2: "#2A0A3A", speed: 1.5 } });
      } else if (s.kind === "outro") {
        cues.push({ id: uid(), start: start, label: "엔딩 소프트", command: { effect: "solid", color: "#3B2F6B" } });
        var bo = Math.max(start, Math.round((s.end - 1.5) * 10) / 10);
        if (bo > start) cues.push({ id: uid(), start: bo, label: "암전", command: { effect: "blackout" } });
      }
    });
    if (!cues.length || cues[0].start > 0) cues.unshift({ id: uid(), start: 0, label: "오프닝", command: { effect: "solid", color: "#FFFFFF" } });
    return cues;
  }

  $("btnAutoCue").addEventListener("click", function () {
    var abuf = audio.analysis || audio.buffer;
    if (!abuf) { tlMsg(audio.el ? "파형 분석 준비 중입니다. 잠시 후 다시 눌러 주세요." : "먼저 음원을 첨부하거나 샘플 음원을 생성하세요."); return; }
    var res = analyze(abuf);
    audio.sections = res.sections; audio.bpm = res.bpm;
    tl.cues = autoCues(res);
    tl.sel = -1; tl.activeIdx = -1;
    $("analysisInfo").textContent = "분석 결과: 추정 BPM " + res.bpm + " · 구간 " + res.sections.map(function (s) { return SEC_KO[s.kind] + " " + fmt(s.start) + "~" + fmt(s.end); }).join(" / ");
    renderCues(); drawWave();
    tlMsg("음원 분석 완료 · 이펙트 블록 " + tl.cues.length + "개를 자동 생성했습니다. 블록을 클릭하면 해당 시간으로 이동합니다."); markChanged();
  });

  // ---------------- audio transport ----------------
  function audioDuration() { return audio.el ? (isFinite(audio.el.duration) ? audio.el.duration : (audio.knownDuration || 0)) : (audio.buffer ? audio.buffer.duration : 0); }
  function ensureMediaGraph() {
    if (!audio.el || audio.mediaSrc) return;
    try {
      var c = ctx();
      audio.mediaSrc = c.createMediaElementSource(audio.el);
      if (!audio.analyser) { audio.analyser = c.createAnalyser(); audio.analyser.fftSize = 1024; audio.analyser.smoothingTimeConstant = 0.6; }
      audio.mediaSrc.connect(audio.analyser);
      audio.analyser.connect(c.destination);
    } catch (e) { audio.mediaSrc = null; }
  }
  function startAudio(offset) {
    if (audio.el) {
      stopAudio();
      ensureMediaGraph();
      if (audio.ctx && audio.ctx.state === "suspended") audio.ctx.resume();
      try { audio.el.playbackRate = tl.speed; } catch (e) {}
      var d = audioDuration();
      if (offset < d || d === 0) {
        try { audio.el.currentTime = Math.max(0, offset); } catch (e) {}
        var pr = audio.el.play();
        if (pr && pr.catch) pr.catch(function () {});
      }
      audio.source = audio.el;
      return;
    }
    if (!audio.buffer) return;
    stopAudio();
    var c = ctx();
    if (c.state === "suspended") c.resume();
    var src = c.createBufferSource();
    src.buffer = audio.buffer;
    src.playbackRate.value = tl.speed;
    if (!audio.analyser) { audio.analyser = c.createAnalyser(); audio.analyser.fftSize = 1024; audio.analyser.smoothingTimeConstant = 0.6; }
    src.connect(audio.analyser);
    audio.analyser.connect(c.destination);
    if (offset < audio.buffer.duration) src.start(0, offset);
    audio.source = src; audio.startedAt = c.currentTime; audio.offset = offset;
  }
  function stopAudio() {
    if (audio.source && audio.source === audio.el) { try { audio.el.pause(); } catch (e) {} audio.source = null; return; }
    if (audio.source) { try { audio.source.stop(); } catch (e) {} try { audio.source.disconnect(); } catch (e) {} audio.source = null; }
  }
  function audioPos() {
    if (audio.el) return audio.source === audio.el ? audio.el.currentTime : null;
    if (!audio.source || !audio.ctx) return null;
    return audio.offset + (audio.ctx.currentTime - audio.startedAt) * tl.speed;
  }

  // ---------------- timeline transport ----------------
  var scrubLive = false;
  function applyActive(force) {
    var idx = cueAt(tl.pos);
    if (idx === tl.activeIdx && !force) return;
    tl.activeIdx = idx;
    var cue = idx >= 0 ? tl.cues[idx] : null;
    if (tl.mode === "sim") {
      if (cue) {
        var st = stateFromCue(cue, tl.pos);
        CLAdmin.setSimOverride(st, st.startedAtMs);
      } else CLAdmin.setSimOverride({ effect: "blackout", color: "#000000", startedAtMs: 0 }, 0);
    } else if (cue && (tl.playing || scrubLive)) {
      CLAdmin.send(cue.command);
    } else if (!cue && scrubLive && tl.mode === "live") {
      CLAdmin.send({ effect: "blackout" });
    }
    renderCues();
  }

  function play() {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    if (tl.pos >= tl.duration) tl.pos = 0;
    tl.playing = true;
    tl.lastTick = performance.now();
    startTick();
    tl.activeIdx = -2;
    startAudio(tl.pos);
    applyActive(true);
  }
  function pause() {
    if (!tl.playing) return;
    tl.playing = false;
    stopAudio();
  }
  function stop() {
    tl.playing = false;
    stopAudio();
    tl.pos = 0; tl.activeIdx = -1;
    if (tl.mode === "sim") CLAdmin.setSimOverride(null);
    renderHead(); renderCues();
  }

  function togglePlay() {
    if (tl.playing) pause(); else play();
    renderHead();
  }
  function seekTo(t) {
    tl.pos = Math.max(0, Math.min(tl.duration, Math.round(t * 10) / 10));
    if (tl.playing) { tl.lastTick = performance.now(); startAudio(tl.pos); }
    tl.activeIdx = -2;
    if (tl.mode === "sim" || tl.playing) applyActive(true);
    renderHead();
  }
  function transportAction(a) {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    if (a === "toggle") togglePlay();
    else if (a === "stop") { stop(); syncTransport(); }
    else if (a === "start") seekTo(0);
    else if (a === "back") seekTo(tl.pos - 5);
    else if (a === "fwd") seekTo(tl.pos + 5);
  }
  document.querySelectorAll("[data-tr]").forEach(function (b) {
    b.addEventListener("click", function () { transportAction(b.dataset.tr); });
  });
  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
    if (!(e.key === "p" || e.key === "P" || e.code === "KeyP")) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (!window.CLAdmin || !CLAdmin.getRoom() || $("panel").classList.contains("hidden")) return;
    e.preventDefault();
    togglePlay();
  });
  $("tlSpeed").addEventListener("change", function () {
    tl.speed = parseFloat($("tlSpeed").value) || 1;
    if (tl.playing) startAudio(tl.pos);
  });
  $("tlLoop").addEventListener("change", function () { tl.loop = $("tlLoop").checked; });
  $("tlDuration").addEventListener("change", function () {
    var d = parseFloat($("tlDuration").value);
    if (!(d >= 5 && d <= 3600)) { $("tlDuration").value = tl.duration; return; }
    tl.duration = d; tl.pos = Math.min(tl.pos, d);
    renderRuler(); renderCues(); renderHead(); drawWave(); markChanged();
  });
  document.querySelectorAll("#tlMode button").forEach(function (b) {
    b.addEventListener("click", function () {
      tl.mode = b.dataset.mode;
      document.querySelectorAll("#tlMode button").forEach(function (x) { x.classList.toggle("on", x === b); });
      if (tl.mode === "live") CLAdmin.setSimOverride(null);
      else if (tl.playing || tl.pos > 0) { tl.activeIdx = -2; applyActive(true); }
    });
  });

  // scrubbing: click or drag on waveform / ruler / empty track moves the playhead (snapped)
  function scrubTo(clientX, shift) {
    var t = snapT(timeAtX(clientX), shift);
    tl.pos = t;
    tl.activeIdx = -2;
    scrubLive = tl.mode === "live";
    applyActive(true);
    scrubLive = false;
    renderHead();
    showDragTip(t);
    showSnapGuide(t, !shift && tl.snap > 0.1);
  }
  var scrub = null;
  $("tlTrack").addEventListener("pointerdown", function (e) {
    if (e.button !== 0 || e.target.closest(".tl-cue")) return;
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    scrub = { id: e.pointerId, moved: false, x: e.clientX };
    try { $("tlTrack").setPointerCapture(e.pointerId); } catch (err) {}
    $("tlTrack").classList.add("scrubbing");
    scrubTo(e.clientX, e.shiftKey);
    e.preventDefault();
  });
  $("tlTrack").addEventListener("pointermove", function (e) {
    if (!scrub || e.pointerId !== scrub.id) return;
    if (Math.abs(e.clientX - scrub.x) > 2) scrub.moved = true;
    scrubTo(e.clientX, e.shiftKey);
    // auto-scroll horizontally when zoomed and dragging near edges
    var sc = $("tlScroll");
    if (sc && tl.zoom > 1) {
      var sr = sc.getBoundingClientRect();
      if (e.clientX > sr.right - 24) sc.scrollLeft += 12;
      else if (e.clientX < sr.left + 24) sc.scrollLeft -= 12;
    }
  });
  function endScrub(e) {
    if (!scrub || (e && e.pointerId !== scrub.id)) return;
    if (tl.playing) { tl.lastTick = performance.now(); startAudio(tl.pos); }
    if (scrub.moved) lastDragEnd = performance.now();
    scrub = null;
    $("tlTrack").classList.remove("scrubbing");
    hideDragTip();
    hideSnapGuide();
  }
  $("tlTrack").addEventListener("pointerup", endScrub);
  $("tlTrack").addEventListener("pointercancel", endScrub);

  // snap interval selector
  if ($("tlSnap")) $("tlSnap").addEventListener("change", function () {
    var v = parseFloat($("tlSnap").value);
    tl.snap = (v === 0.1 || v === 0.5 || v === 1 || v === 2) ? v : 1;
    renderRuler();
  });

  // zoom (widen / narrow tick spacing) + Ctrl/Meta + wheel
  var ZOOMS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];
  function setZoom(z, anchorClientX) {
    z = Math.max(1, Math.min(64, z));
    var sc = $("tlScroll");
    var sr = sc.getBoundingClientRect();
    if (anchorClientX === undefined) {
      var hx = tl.pos / tl.duration * trackWidth() - sc.scrollLeft;
      if (hx >= 0 && hx <= sr.width) anchorClientX = sr.left + hx;
    }
    var ax = anchorClientX !== undefined ? anchorClientX - sr.left : sr.width / 2;
    var frac = (sc.scrollLeft + ax) / (trackWidth() || 1);
    tl.zoom = z;
    $("tlTrack").style.width = (z * 100) + "%";
    if ($("tlZoomReset")) $("tlZoomReset").textContent = (Math.round(z * 10) / 10) + "x";
    sc.scrollLeft = Math.max(0, frac * trackWidth() - ax);
    renderRuler(); drawWave();
  }
  function zoomStep(dir) {
    var i = 0;
    for (var k = 0; k < ZOOMS.length; k++) if (Math.abs(ZOOMS[k] - tl.zoom) < 0.01) i = k;
    if (dir > 0 && ZOOMS[i] < tl.zoom) { }
    setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))]);
  }
  if ($("tlZoomIn")) $("tlZoomIn").addEventListener("click", function () { zoomStep(1); });
  if ($("tlZoomOut")) $("tlZoomOut").addEventListener("click", function () { zoomStep(-1); });
  if ($("tlZoomReset")) $("tlZoomReset").addEventListener("click", function () { setZoom(1); });
  if ($("tlScroll")) $("tlScroll").addEventListener("wheel", function (e) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    var i = 0;
    for (var k = 0; k < ZOOMS.length; k++) if (ZOOMS[k] <= tl.zoom + 0.01) i = k;
    setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + (e.deltaY < 0 ? 1 : -1)))], e.clientX);
  }, { passive: false });

  // dock height resize handle (drag top border up/down)
  (function () {
    var h = null, dock = $("dock"); // v9: dock height handled by workspace.js splitter
    if (!h || !dock) return;
    var KEY = "cl_tl_track_h";
    function setH(px) {
      px = Math.round(Math.max(80, Math.min(Math.max(120, window.innerHeight - 420), px)));
      dock.style.setProperty("--tl-track-h", px + "px");
      drawWave();
      return px;
    }
    try { var saved = parseInt(localStorage.getItem(KEY), 10); if (saved >= 80) setH(saved); } catch (e) {}
    var drag = null;
    h.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      drag = { y: e.clientY, h: $("tlTrack").getBoundingClientRect().height || 112 };
      dock.classList.add("resizing");
      try { h.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    h.addEventListener("pointermove", function (e) {
      if (!drag) return;
      setH(drag.h + (drag.y - e.clientY));
    });
    function up() {
      if (!drag) return;
      drag = null; dock.classList.remove("resizing");
      try { localStorage.setItem(KEY, String(Math.round($("tlTrack").getBoundingClientRect().height))); } catch (e) {}
      window.dispatchEvent(new Event("resize"));
    }
    h.addEventListener("pointerup", up);
    h.addEventListener("pointercancel", up);
    h.addEventListener("dblclick", function () { dock.style.removeProperty("--tl-track-h"); try { localStorage.removeItem(KEY); } catch (e) {} drawWave(); });
  })();

  $("tlTrack").addEventListener("dblclick", function (e) {
    if (e.target.closest(".tl-cue")) return;
    if (performance.now() - lastDragEnd < 450) return;
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    var r = $("tlTrack").getBoundingClientRect();
    var t = Math.max(0, Math.min(tl.duration, (e.clientX - r.left) / (r.width || 1) * tl.duration));
    t = Math.round(t * 10) / 10;
    seekTo(t);
    var c = insertScene(inspectorCmd(), t, null);
    toast(fmt(c.start) + "에 이펙트 블록 추가됨");
  });

  // ---------------- quick effect insert ----------------
  var toastTimer = null;
  function toast(t) {
    var el = $("tlToast"); if (!el) { tlMsg(t); return; }
    el.textContent = t; el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add("hidden"); }, 1800);
    tlMsg(t);
  }
  function inspectorCmd() {
    if (CLAdmin.inspectorCommand) { try { return clone(CLAdmin.inspectorCommand()); } catch (e) {} }
    return clone(CLAdmin.currentCommand());
  }
  function inspectorColors() {
    if (CLAdmin.inspectorColors) { try { return CLAdmin.inspectorColors(); } catch (e) {} }
    return { color: "#FFFFFF", color2: null, fx: "solid" };
  }
  function chipCommand(fx) {
    var ic = inspectorColors();
    var col = ic.color || "#FFFFFF", col2 = ic.color2;
    switch (fx) {
      case "solid": return { effect: "solid", color: col };
      case "wave": return { effect: "wave", color: col === "#FFFFFF" && ic.fx === "solid" ? "#0A84FF" : col, color2: col2 || "#101030", speed: 1, direction: $("waveDir") ? $("waveDir").value : "fb" };
      case "ripple": return { effect: "ripple", color: col === "#FFFFFF" && ic.fx === "solid" ? "#00E5FF" : col, color2: col2 || "#05051A", speed: 1.2 };
      case "twinkle": return { effect: "twinkle", color: ic.fx === "solid" || ic.fx === "rainbow" || ic.fx === "zones" ? "#1B2A6B" : col, color2: col2 || "#FFFFFF", speed: 1 };
      case "rainbow": return { effect: "rainbow", speed: 1.2, direction: "lr", spread: "zones" };
      case "per_zone": {
        if (ic.fx === "per_zone") { var pc = inspectorCmd(); if (pc.effect === "per_zone") return pc; }
        var zp = {};
        CL.layout(settings()).cells.forEach(function (c, i) {
          var even = (c.row + c.col) % 2 === 0;
          zp[c.id] = even ? { effect: "pulse", color: col === "#FFFFFF" ? "#FF2D55" : col, color2: "#FFFFFF", bpm: 120, hz: 2, speed: 1 } : { effect: "pulse", color: col2 || "#0A84FF", color2: "#FFFFFF", bpm: 60, hz: 2, speed: 1 };
        });
        return { effect: "per_zone", zonePrograms: zp };
      }
      case "blackout": return { effect: "blackout" };
    }
    return { effect: "solid", color: col };
  }
  function insertScene(cmd, t, label) {
    t = Math.max(0, Math.min(tl.duration, Math.round(t * 10) / 10));
    var c = { id: uid(), start: t, label: (label || CL.EFFECT_KO[cmd.effect] || cmd.effect).slice(0, 30), command: clone(cmd) };
    tl.cues.push(c);
    sortCues();
    tl.sel = tl.cues.indexOf(c);
    $("tlStart").value = c.start; $("tlLabel").value = c.label;
    markFresh(c);
    tl.activeIdx = -2;
    if (tl.mode === "sim" || tl.playing) applyActive(true);
    renderCues();
    markChanged();
    return c;
  }
  $("tlAddCurrent").addEventListener("click", function () {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    var c = insertScene(inspectorCmd(), tl.pos, null);
    toast(fmt(c.start) + "에 현재 설정 블록 추가됨 · " + c.label);
  });
  document.querySelectorAll(".fx-chip[data-add-fx]").forEach(function (b) {
    b.addEventListener("click", function () {
      if (!window.CLAdmin || !CLAdmin.getRoom()) return;
      var c = insertScene(chipCommand(b.dataset.addFx), tl.pos, null);
      toast(fmt(c.start) + "에 이펙트 블록 추가됨 · " + c.label);
    });
  });
  $("tlUpdateSel").addEventListener("click", function () {
    var c = tl.cues[tl.sel];
    if (!c) { toast("업데이트할 블록을 먼저 선택하세요."); return; }
    var old = c.command || {};
    var cmd = inspectorCmd();
    var oldKo = CL.EFFECT_KO[old.effect] || old.effect;
    if (c.label === oldKo) c.label = (CL.EFFECT_KO[cmd.effect] || cmd.effect).slice(0, 30);
    c.command = cmd;
    $("tlLabel").value = c.label;
    markFresh(c);
    tl.activeIdx = -2;
    if (tl.mode === "sim" || tl.playing) applyActive(true);
    renderCues();
    markChanged();
    toast("블록 " + (tl.sel + 1) + " · " + fmt(c.start) + " 업데이트됨 · " + (CL.EFFECT_KO[cmd.effect] || cmd.effect));
  });

  // ---------------- cue editing ----------------
  $("tlAdd").addEventListener("click", function () {
    var cmd = CLAdmin.currentCommand();
    var label = CL.EFFECT_KO[cmd.effect] || cmd.effect;
    tl.cues.push({ id: uid(), start: Math.round(tl.pos * 10) / 10, label: label, command: JSON.parse(JSON.stringify(cmd)) });
    sortCues();
    renderCues();
    tlMsg("현재 연출을 " + fmt(tl.pos) + "에 이펙트 블록으로 추가했습니다."); markChanged();
  });
  $("tlSel").addEventListener("change", function () { selectCue(parseInt($("tlSel").value, 10)); });
  $("tlApply").addEventListener("click", function () {
    var c = tl.cues[tl.sel]; if (!c) { tlMsg("수정할 블록을 선택하세요."); return; }
    var st = parseFloat($("tlStart").value);
    if (!(st >= 0 && st <= tl.duration)) { tlMsg("시작 시간은 0~길이 범위여야 합니다."); return; }
    var label = $("tlLabel").value.trim();
    if (!label || label.length > 30) { tlMsg("큐 이름은 1~30자여야 합니다."); return; }
    c.start = Math.round(st * 10) / 10; c.label = label;
    renderCues(); markChanged();
  });
  $("tlDup").addEventListener("click", function () {
    var c = tl.cues[tl.sel]; if (!c) { tlMsg("복제할 블록을 선택하세요."); return; }
    tl.cues.push({ id: uid(), start: Math.min(tl.duration, c.start + 1), label: c.label + " 복사", command: JSON.parse(JSON.stringify(c.command)) });
    renderCues(); markChanged();
  });
  $("tlDel").addEventListener("click", function () {
    if (tl.sel < 0 || !tl.cues[tl.sel]) { tlMsg("삭제할 블록을 선택하세요."); return; }
    tl.cues.splice(tl.sel, 1); tl.sel = -1; tl.activeIdx = -2;
    renderCues(); markChanged();
  });

  // ---------------- project files (.lshow) + auto-save ----------------
  var AUTOSAVE_KEY = "cl_show_autosave_v1";
  var autosaveReady = false, autosaveTimer = null, pendingProject = null;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function safeName(t) {
    t = String(t || "").replace(/[\\\/:*?"<>|\x00-\x1f]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
    return t || "라이트쇼";
  }
  function download(name, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/octet-stream" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }
  function currentPlanForSave() {
    var st = settings();
    if (st.floorPlan && st.floorPlan.zones && st.floorPlan.zones.length) return clone(st.floorPlan);
    if (window.CLEditorPresets && st.layoutPreset && st.layoutPreset !== "custom") { try { return CLEditorPresets.get(st.layoutPreset); } catch (e) {} }
    return null;
  }
  function buildProject() {
    var st = settings();
    return {
      format: "crowd-lightstick-show",
      version: 2,
      savedAt: new Date().toISOString(),
      eventTitle: st.title || "",
      layoutMode: st.layoutMode || "floorplan",
      layoutPreset: st.layoutPreset || "zones4",
      floorPlan: currentPlanForSave(),
      cues: (CLAdmin.getCues ? CLAdmin.getCues() : []).map(function (c) { return { name: c.name, command: c.command, builtin: !!c.builtin }; }),
      timelineDuration: tl.duration,
      markers: tl.markers.map(function (m) { return { t: m.t, timeSec: m.t }; }),
      timelineScenes: tl.cues.map(function (c) { return { id: c.id, start: c.start, startSec: c.start, label: c.label, command: clone(c.command || {}) }; }),
      audioMeta: { name: audio.name || "", bpm: audio.bpm || 0, duration: (audio.el || audio.buffer) ? Math.round(audioDuration() * 10) / 10 : 0 },
      scenes: window.__showScenesForSave ? window.__showScenesForSave() : undefined,
      activeSceneIndex: window.__showActiveIndex ? window.__showActiveIndex() : 0
    };
  }
  function saveShow() {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    var proj = buildProject();
    download(safeName(proj.eventTitle) + ".lshow", proj);
    tlMsg("쇼 파일 '" + safeName(proj.eventTitle) + ".lshow'을 저장했습니다.");
  }
  function parseScenes(arr) {
    if (!Array.isArray(arr) || arr.length > 500) throw new Error("scenes");
    return arr.map(function (c) {
      var start = Number(c.startSec !== undefined ? c.startSec : c.start);
      if (!isFinite(start) || start < 0 || !c.command || typeof c.command.effect !== "string") throw new Error("scene");
      return { id: uid(), start: Math.round(start * 10) / 10, label: String(c.label || CL.EFFECT_KO[c.command.effect] || "블록").slice(0, 30), command: c.command };
    });
  }
  function applyProject(j, sourceLabel) {
    if (window.__showApplyProject && Array.isArray(j.scenes)) { window.__showApplyProject(j, sourceLabel); return; }
    var scenes = parseScenes(j.timelineScenes || j.cues);
    if (window.__showWrapV1) window.__showWrapV1(j);
    var d = Number(j.timelineDuration !== undefined ? j.timelineDuration : j.duration);
    if (isFinite(d) && d >= 1 && d <= 3600) { tl.duration = Math.max(d, 1); $("tlDuration").value = tl.duration; }
    tl.cues = scenes; tl.sel = -1; tl.activeIdx = -1; tl.pos = 0;
    tl.markers = parseMarkers(j.markers);
    if (tl.playing) { tl.playing = false; stopAudio(); }
    // floor plan
    var planNote = "";
    if (j.floorPlan && j.floorPlan.stage && Array.isArray(j.floorPlan.zones) && j.floorPlan.zones.length) {
      var st = settings();
      var same = st.layoutPreset === "custom" && JSON.stringify(st.floorPlan || null) === JSON.stringify(j.floorPlan);
      if (!same) CLAdmin.sendSettings({ layoutMode: j.layoutMode === "unified" ? "unified" : "floorplan", layoutPreset: "custom", floorPlan: j.floorPlan });
      planNote = " · 배치도 복원";
    } else if (j.layoutPreset && j.layoutPreset !== "custom") {
      CLAdmin.sendSettings({ layoutMode: j.layoutMode === "unified" ? "unified" : "floorplan", layoutPreset: j.layoutPreset });
      planNote = " · 배치도 복원";
    }
    if (j.eventTitle && typeof j.eventTitle === "string" && j.eventTitle !== settings().title) CLAdmin.sendSettings({ title: j.eventTitle.slice(0, 40) });
    // cue pads (custom pads only, skip duplicates)
    if (Array.isArray(j.cues) && j.timelineScenes) {
      var have = {};
      (CLAdmin.getCues ? CLAdmin.getCues() : []).forEach(function (c) { have[c.name] = true; });
      j.cues.forEach(function (c) {
        if (c && !c.builtin && typeof c.name === "string" && c.name && !have[c.name] && c.command) { CLAdmin.sendCmd({ type: "cue_save", name: c.name.slice(0, 30), command: c.command }); have[c.name] = true; }
      });
    }
    renderRuler(); renderCues(); renderHead(); drawWave();
    if (scenes.length) jumpToScene(0); else if (tl.mode === "sim") CLAdmin.setSimOverride(null);
    var note = (sourceLabel || "쇼 파일") + "을 열었습니다 · 씬 " + scenes.length + "개" + planNote;
    if (j.audioMeta && j.audioMeta.name && !audio.buffer && !audio.el) note += " · 이전에 연결한 음원: '" + String(j.audioMeta.name).slice(0, 60) + "' — 필요하면 음원 파일을 다시 첨부하세요";
    tlMsg(note);
    autosaveReady = true; markChanged();
  }
  function openShowFile(f) {
    if (!f) return;
    if (f.size > 1024 * 1024) { tlMsg("파일이 너무 큽니다."); return; }
    f.text().then(function (txt) {
      var j = JSON.parse(txt);
      if (!j || typeof j !== "object") throw new Error("format");
      if (j.format && j.format !== "crowd-lightstick-show" && j.format !== "crowd-lightstick-timeline") throw new Error("format");
      if (!CLAdmin.getRoom() || !CLAdmin.getSettings()) { pendingProject = { j: j, label: "쇼 파일" }; tlMsg("쇼를 시작한 뒤 불러옵니다."); return; }
      applyProject(j, "쇼 파일");
    }).catch(function () { tlMsg("쇼 파일을 읽을 수 없습니다. .lshow 파일인지 확인하세요."); });
  }
  $("tlExport").addEventListener("click", saveShow);
  if ($("btnShowSaveDrawer")) $("btnShowSaveDrawer").addEventListener("click", saveShow);
  $("tlImportBtn").addEventListener("click", function () { $("tlImport").click(); });
  if ($("btnShowOpenDrawer")) $("btnShowOpenDrawer").addEventListener("click", function () { $("tlImport").click(); });
  $("tlImport").addEventListener("change", function () {
    openShowFile($("tlImport").files && $("tlImport").files[0]);
    $("tlImport").value = "";
  });

  // auto-save to localStorage
  function readDraft() {
    try { var t = localStorage.getItem(AUTOSAVE_KEY); if (!t) return null; var j = JSON.parse(t); return j && (Array.isArray(j.timelineScenes) || Array.isArray(j.scenes)) ? j : null; } catch (e) { return null; }
  }
  function refreshRestoreButtons() {
    var has = !!readDraft();
    ["btnRestoreDraft", "btnRestoreDraft2", "btnRestoreDraft3", "btnRestoreDraft4"].forEach(function (id) { var b = $(id); if (b) b.classList.toggle("hidden", !has); });
  }
  function markChanged() {
    recordHistory();
    if (!autosaveReady || !window.CLAdmin || !CLAdmin.getRoom() || !CLAdmin.getSettings()) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(function () {
      try {
        localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(buildProject()));
        var d = new Date();
        $("autosaveInfo").textContent = "임시 자동저장 " + (d.getHours() < 10 ? "0" : "") + d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes();
        refreshRestoreButtons();
      } catch (e) {}
    }, 600);
  }
  function restoreDraft(createIfNeeded) {
    var j = readDraft();
    if (!j) { tlMsg("복원할 임시 저장 작업이 없습니다."); refreshRestoreButtons(); return; }
    if (CLAdmin.getRoom() && CLAdmin.getSettings() && !$("panel").classList.contains("hidden")) {
      $("dock").classList.remove("collapsed");
      applyProject(j, "최근 작업");
      return;
    }
    if (createIfNeeded && CLAdmin.createRoomFor) {
      pendingProject = { j: j, label: "최근 작업" };
      CLAdmin.createRoomFor(j);
    }
  }
  ["btnRestoreDraft2", "btnRestoreDraft3", "btnRestoreDraft4"].forEach(function (id) { var b = $(id); if (b) b.addEventListener("click", function () { restoreDraft(false); }); });
  if ($("btnRestoreDraft")) $("btnRestoreDraft").addEventListener("click", function () { restoreDraft(true); });
  refreshRestoreButtons();

  // cue pads: if a pad corresponds to a timeline scene (same name), jump the timeline to it
  $("cueList").addEventListener("click", function (e) {
    if (e.target.closest(".del")) return;
    var w = e.target.closest(".cue"); if (!w) return;
    var b = w.querySelector("button"); if (!b) return;
    var name = (b.textContent || "").replace(/^\d/, "").trim();
    for (var i = 0; i < tl.cues.length; i++) if (tl.cues[i].label === name) { jumpToScene(i); break; }
  });
  // cue pads re-render -> re-mark
  new MutationObserver(function () { markCuePads(); }).observe($("cueList"), { childList: true });

  $("tlDemo").addEventListener("click", function () {
    tl.duration = 30; $("tlDuration").value = 30;
    tl.cues = demoTimeline(); tl.sel = -1;
    renderRuler(); renderCues(); drawWave(); markChanged();
  });

  // ---------------- live beat reaction (AnalyserNode, throttled <= 3Hz) ----------------
  var freq = null;
  function beatCheck(now) {
    if (!$("liveBeat").checked || !tl.playing || !audio.analyser) { liveBeatOn = false; return; }
    if (!freq || freq.length !== audio.analyser.frequencyBinCount) freq = new Uint8Array(audio.analyser.frequencyBinCount);
    audio.analyser.getByteFrequencyData(freq);
    var bins = Math.max(1, Math.floor(freq.length * 150 / (audio.ctx.sampleRate / 2)));
    var sum = 0;
    for (var i = 0; i < bins; i++) sum += freq[i];
    var bass = sum / bins / 255;
    bassAvg = bassAvg * 0.9 + bass * 0.1;
    var hit = bass > bassAvg * 1.35 && bass > 0.25;
    if (hit && beatArmed && now - liveBeatLast >= 334) { // max ~3 Hz
      beatArmed = false; liveBeatLast = now;
      var flash = { effect: "solid", color: "#FFFFFF", startedAtMs: 0 };
      if (tl.mode === "sim") CLAdmin.setSimOverride(flash, 0);
      else CLAdmin.send({ effect: "solid", color: "#FFFFFF" });
      liveBeatOn = true;
    } else if (liveBeatOn && now - liveBeatLast >= 120) {
      liveBeatOn = false;
      tl.activeIdx = -2; applyActive(true);
    }
    if (bass < bassAvg * 1.1) beatArmed = true;
  }

  // ---------------- main loop ----------------
  // Performance: the playback loop only runs while the timeline is playing (capped to ~30 fps).
  // Room-change detection (load demo timeline) runs on a light 500 ms timer instead of every frame.
  var tlRaf = 0, tlLastDraw = 0;
  function tick(now) {
    tlRaf = 0;
    if (!tl.playing) return;
    if (now - tlLastDraw < 1000 / 30 - 1.5) { tlRaf = requestAnimationFrame(tick); return; }
    tlLastDraw = now;
    {
      var dt = (now - tl.lastTick) / 1000;
      tl.lastTick = now;
      var ap = audioPos();
      if (ap !== null && audioDuration() > 0 && ap <= audioDuration() + 0.05) tl.pos = ap;
      else tl.pos += dt * tl.speed;
      if (tl.pos >= tl.duration) {
        if (window.__sceneEnd) window.__sceneEnd();
        else if (tl.loop) { tl.pos = 0; startAudio(0); tl.activeIdx = -2; }
        else { tl.pos = tl.duration; tl.playing = false; stopAudio(); }
      }
      applyActive(false);
      beatCheck(now);
      renderHead();
      followPlayhead();
    }
    if (tl.playing) tlRaf = requestAnimationFrame(tick);
  }
  function startTick() { if (!tlRaf) { tlLastDraw = 0; tlRaf = requestAnimationFrame(tick); } }
  function checkRoom() {
  // detect room change -> load demo timeline
  if (window.CLAdmin) {
    var r = CLAdmin.getRoom();
    var visible = !$("panel").classList.contains("hidden");
    if (visible && r && r !== lastRoom && CLAdmin.getSettings()) {
      lastRoom = r;
      tl.duration = 30; $("tlDuration").value = 30;
      tl.cues = demoTimeline(); tl.pos = 0; tl.playing = false; tl.activeIdx = -1; tl.sel = -1; tl.markers = [];
      resetHistory();
      CLAdmin.setSimOverride(null);
      renderRuler(); renderCues(); renderHead(); drawWave();
      if (pendingProject) {
        var pp = pendingProject; pendingProject = null;
        try { applyProject(pp.j, pp.label); } catch (e) { tlMsg("쇼 파일을 적용하지 못했습니다."); }
      } else {
        autosaveReady = true;
        var restoreAfterRestart = false;
        try { restoreAfterRestart = localStorage.getItem("cl_restore_after_restart") === "1"; localStorage.removeItem("cl_restore_after_restart"); } catch (e) {}
        var draft = restoreAfterRestart ? readDraft() : null;
        if (draft) { try { applyProject(draft, "서버 재시작 전 작업"); tlMsg("내장 서버가 재시작되어 자동저장된 쇼를 복원했습니다."); } catch (e) {} }
      }
      refreshRestoreButtons();
    }
  }
  }
  setInterval(checkRoom, 500);
  checkRoom();
  window.addEventListener("resize", function () { drawWave(); renderRuler(); });

  // ================= v9 FCP-style timeline management =================
  var hist = [], future = [], histBase = null, restoringHist = false;
  function histSnap() { return JSON.stringify({ cues: tl.cues, markers: tl.markers, duration: tl.duration }); }
  function resetHistory() { hist = []; future = []; histBase = histSnap(); restoringHist = false; updateHistButtons(); }
  function recordHistory() {
    if (restoringHist) return;
    var cur = histSnap();
    if (histBase === null) { histBase = cur; return; }
    if (cur === histBase) return;
    hist.push(histBase);
    if (hist.length > 40) hist.shift();
    future = [];
    histBase = cur;
    updateHistButtons();
  }
  function updateHistButtons() {
    if ($("tlUndo")) $("tlUndo").disabled = !hist.length;
    if ($("tlRedo")) $("tlRedo").disabled = !future.length;
  }
  function restoreSnap(str) {
    var o = JSON.parse(str);
    restoringHist = true;
    tl.cues = o.cues; tl.markers = o.markers || [];
    if (o.duration) { tl.duration = o.duration; $("tlDuration").value = tl.duration; }
    tl.sel = -1; tl.activeIdx = -2;
    histBase = histSnap();
    renderRuler(); renderCues(); renderMarkers(); renderHead(); drawWave();
    if (tl.mode === "sim") { tl.activeIdx = -2; applyActive(true); }
    restoringHist = false;
    updateHistButtons();
    // persist restored state to autosave without recording history
    var keep = restoringHist; restoringHist = true; markChanged(); restoringHist = keep;
  }
  function undo() {
    recordHistory();
    if (!hist.length) { tlMsg("실행취소할 작업이 없습니다."); return; }
    future.push(histBase);
    restoreSnap(hist.pop());
    tlMsg("실행취소했습니다.");
  }
  function redo() {
    if (!future.length) { tlMsg("다시실행할 작업이 없습니다."); return; }
    hist.push(histBase);
    restoreSnap(future.pop());
    tlMsg("다시실행했습니다.");
  }
  function parseMarkers(arr) {
    if (!Array.isArray(arr)) return [];
    var out = [];
    arr.slice(0, 500).forEach(function (m) {
      var t = Number(m && typeof m === "object" ? (m.timeSec !== undefined ? m.timeSec : m.t) : m);
      if (isFinite(t) && t >= 0) out.push({ id: uid(), t: Math.round(t * 10) / 10 });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }
  function renderMarkers() {
    var box = $("tlMarkers"); if (!box) return;
    box.textContent = "";
    tl.markers.forEach(function (m) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "tl-marker";
      b.style.left = (Math.min(m.t, tl.duration) / tl.duration * 100) + "%";
      b.title = "마커 " + fmt(m.t) + " · 클릭: 이동 · 우클릭: 삭제";
      b.setAttribute("aria-label", "마커 " + fmt(m.t));
      b.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
      b.addEventListener("dblclick", function (e) { e.stopPropagation(); });
      b.addEventListener("click", function (e) { e.stopPropagation(); seekTo(m.t); });
      b.addEventListener("contextmenu", function (e) { e.preventDefault(); e.stopPropagation(); removeMarker(m); });
      box.appendChild(b);
    });
  }
  function removeMarker(m) {
    var i = tl.markers.indexOf(m); if (i < 0) return;
    tl.markers.splice(i, 1); renderMarkers(); markChanged();
    tlMsg("마커 " + fmt(m.t) + "을 삭제했습니다.");
  }
  function toggleMarker() {
    var t = Math.round(tl.pos * 10) / 10;
    var hit = null;
    tl.markers.forEach(function (m) { if (Math.abs(m.t - t) < 0.05) hit = m; });
    if (hit) { removeMarker(hit); return; }
    tl.markers.push({ id: uid(), t: t });
    tl.markers.sort(function (a, b) { return a.t - b.t; });
    renderMarkers(); markChanged();
    tlMsg("마커를 " + fmt(t) + "에 추가했습니다.");
  }
  function splitAtPlayhead() {
    sortCues();
    var t = Math.round(tl.pos * 10) / 10;
    var idx = cueAt(t);
    if (idx < 0) { tlMsg("재생 헤드 위치에 분할할 블록이 없습니다."); return; }
    var c = tl.cues[idx];
    if (Math.abs(c.start - t) < 0.05) { tlMsg("블록 시작 지점에서는 분할할 수 없습니다. 재생 헤드를 블록 안쪽으로 옮기세요."); return; }
    var n = { id: uid(), start: t, label: (c.label + " 분할").slice(0, 30), command: clone(c.command || {}) };
    tl.cues.splice(idx + 1, 0, n);
    sortCues();
    tl.sel = tl.cues.indexOf(n);
    $("tlStart").value = n.start; $("tlLabel").value = n.label;
    markFresh(n);
    renderCues(); markChanged();
    toast(fmt(t) + "에서 블록 분할됨 · " + n.label);
  }
  function setSnapOn(on) {
    tl.snapOn = !!on;
    var b = $("tlSnapToggle");
    if (b) { b.classList.toggle("on", tl.snapOn); b.setAttribute("aria-pressed", tl.snapOn ? "true" : "false"); }
    var tr = $("tlTrack"); if (tr) tr.classList.toggle("snap-off", !tl.snapOn);
  }
  function setSkimmer(on) {
    tl.skimmer = !!on;
    var b = $("tlSkimToggle");
    if (b) { b.classList.toggle("on", tl.skimmer); b.setAttribute("aria-pressed", tl.skimmer ? "true" : "false"); }
    if (!tl.skimmer && $("tlSkim")) $("tlSkim").classList.add("hidden");
  }
  function zoomFit() {
    setZoom(1);
    var sc = $("tlScroll"); if (sc) sc.scrollLeft = 0;
    tlMsg("전체 보기로 맞췄습니다.");
  }
  function followPlayhead() {
    if (tl.zoom <= 1) return;
    var sc = $("tlScroll"); if (!sc) return;
    var w = trackWidth(), vw = sc.clientWidth;
    var x = tl.pos / tl.duration * w;
    if (x < sc.scrollLeft + 20 || x > sc.scrollLeft + vw - 40) sc.scrollLeft = Math.max(0, x - vw * 0.25);
  }
  // skimmer
  (function () {
    var tr = $("tlTrack"), sk = $("tlSkim");
    if (!tr || !sk) return;
    tr.addEventListener("pointermove", function (e) {
      if (!tl.skimmer || scrub || e.buttons) { return; }
      var t = timeAtX(e.clientX);
      sk.style.left = (t / tl.duration * 100) + "%";
      $("tlSkimLabel").textContent = fmt(t);
      sk.classList.toggle("flip", t / tl.duration > 0.92);
      sk.classList.remove("hidden");
    });
    tr.addEventListener("pointerleave", function () { sk.classList.add("hidden"); });
    tr.addEventListener("pointerdown", function () { sk.classList.add("hidden"); });
  })();

  if ($("tlUndo")) $("tlUndo").addEventListener("click", undo);
  if ($("tlRedo")) $("tlRedo").addEventListener("click", redo);
  if ($("tlSplit")) $("tlSplit").addEventListener("click", splitAtPlayhead);
  if ($("tlDupBar")) $("tlDupBar").addEventListener("click", function () { $("tlDup").click(); });
  if ($("tlDelBar")) $("tlDelBar").addEventListener("click", function () { $("tlDel").click(); });
  if ($("tlMarker")) $("tlMarker").addEventListener("click", toggleMarker);
  if ($("tlFit")) $("tlFit").addEventListener("click", zoomFit);
  if ($("tlSnapToggle")) $("tlSnapToggle").addEventListener("click", function () { setSnapOn(!tl.snapOn); });
  if ($("tlSkimToggle")) $("tlSkimToggle").addEventListener("click", function () { setSkimmer(!tl.skimmer); });
  function toggleHelp(force) {
    var pop = $("shortcutPop"); if (!pop) return;
    var open = force !== undefined ? force : pop.classList.contains("hidden");
    pop.classList.toggle("hidden", !open);
    $("tlHelp").setAttribute("aria-expanded", open ? "true" : "false");
  }
  if ($("tlHelp")) $("tlHelp").addEventListener("click", function (e) { e.stopPropagation(); toggleHelp(); });
  if ($("shortcutClose")) $("shortcutClose").addEventListener("click", function () { toggleHelp(false); });
  document.addEventListener("pointerdown", function (e) {
    var pop = $("shortcutPop");
    if (pop && !pop.classList.contains("hidden") && !pop.contains(e.target) && e.target !== $("tlHelp")) toggleHelp(false);
  });

  document.addEventListener("keydown", function (e) {
    if (!window.CLAdmin || !CLAdmin.getRoom() || $("panel").classList.contains("hidden")) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    var mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && (e.code === "KeyZ" || e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && !e.altKey && (e.code === "KeyY" || e.key === "y")) { e.preventDefault(); redo(); return; }
    if (mod || e.altKey) return;
    if (e.key === "Escape") { var pop0 = $("shortcutPop"); if (pop0 && !pop0.classList.contains("hidden")) { toggleHelp(false); e.__clHandled = true; } return; }
    if (e.shiftKey && e.code === "KeyZ") { e.preventDefault(); zoomFit(); return; }
    if (e.shiftKey) return;
    if (e.repeat) return;
    if (e.code === "KeyN") { setSnapOn(!tl.snapOn); return; }
    if (e.code === "KeyS") { setSkimmer(!tl.skimmer); return; }
    if (e.code === "KeyB") { splitAtPlayhead(); return; }
    if (e.code === "KeyM") { toggleMarker(); return; }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (tl.sel >= 0 && tl.cues[tl.sel]) { e.preventDefault(); $("tlDel").click(); }
      return;
    }
    if (e.key === "?" || (e.shiftKey && e.code === "Slash")) { toggleHelp(); }
  });
  // re-render markers whenever ruler re-renders
  var _renderRuler = renderRuler;
  renderRuler = function () { _renderRuler(); renderMarkers(); };
  updateHistButtons();
  window.CLTimeline = {
    onLiveState: function () {},
    jumpToScene: jumpToScene,
    markChanged: markChanged,
    buildProject: buildProject,
    debug: function () {
      return { pos: tl.pos, playing: tl.playing, cues: tl.cues.length, mode: tl.mode, duration: tl.duration, sel: tl.sel, activeIdx: tl.activeIdx,
        scenes: tl.cues.map(function (c) { return { start: c.start, label: c.label, effect: (c.command || {}).effect }; }),
        headLeft: $("tlHead").style.left, time: $("tlTime").textContent, snap: tl.snap, zoom: tl.zoom,
        markers: tl.markers.map(function (m) { return m.t; }), undo: hist.length, redo: future.length, snapOn: tl.snapOn !== false, skimmer: tl.skimmer !== false,
        gridLines: gridLineCount, trackH: Math.round($("tlTrack").getBoundingClientRect().height), trackW: Math.round(trackWidth()),
        peaks: audio.peaks ? audio.peaks.length : 0, sections: audio.sections };
    }

  };

  // ================= 20-minute show navigation =================
  function scrollHeadIntoView() {
    var sc = $("tlScroll"); if (!sc || tl.zoom <= 1) return;
    var x = tl.pos / tl.duration * trackWidth(), vw = sc.clientWidth;
    if (x < sc.scrollLeft + 20 || x > sc.scrollLeft + vw - 40) sc.scrollLeft = Math.max(0, x - vw * 0.3);
    renderRuler(); drawWave();
  }
  function jumpScene(dir) {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    sortCues();
    if (!tl.cues.length) { tlMsg("이펙트 블록이 없습니다."); return; }
    var idx = -1;
    if (dir > 0) { for (var i = 0; i < tl.cues.length; i++) if (tl.cues[i].start > tl.pos + 0.05) { idx = i; break; } }
    else {
      for (var j = tl.cues.length - 1; j >= 0; j--) if (tl.cues[j].start < tl.pos - 0.05) { idx = j; break; }
      if (idx < 0) idx = 0;
    }
    if (idx < 0) { tlMsg("다음 블록이 없습니다."); return; }
    jumpToScene(idx);
    scrollHeadIntoView();
  }
  function jumpMarker(dir) {
    var ms = tl.markers.map(function (m) { return m.t; }).sort(function (a, b) { return a - b; });
    if (!ms.length) { tlMsg("마커가 없습니다. M 키로 마커를 추가하세요."); return; }
    var target = null;
    if (dir > 0) { for (var i = 0; i < ms.length; i++) if (ms[i] > tl.pos + 0.05) { target = ms[i]; break; } }
    else { for (var j = ms.length - 1; j >= 0; j--) if (ms[j] < tl.pos - 0.05) { target = ms[j]; break; } }
    if (target === null) { tlMsg(dir > 0 ? "다음 마커가 없습니다." : "이전 마커가 없습니다."); return; }
    seekTo(target); scrollHeadIntoView();
    tlMsg("마커 " + fmt(target) + "로 이동했습니다.");
  }
  function parseTimecode(v) {
    v = String(v || "").trim();
    if (!v) return null;
    var parts = v.split(":");
    if (parts.length > 3 || parts.some(function (x) { return !/^\d*(\.\d+)?$/.test(x.trim()) || x.trim() === ""; })) return null;
    var t = 0;
    parts.forEach(function (x) { t = t * 60 + parseFloat(x); });
    return isFinite(t) ? t : null;
  }
  function jumpInput() {
    var inp = $("tlJump"); if (!inp) return;
    var t = parseTimecode(inp.value);
    if (t === null) { tlMsg("시간 형식이 올바르지 않습니다. 예) 12:30 또는 750"); return; }
    if (t > tl.duration) { tlMsg("쇼 길이(" + fmt(tl.duration) + ")를 넘는 시간입니다."); return; }
    seekTo(t); scrollHeadIntoView();
    tlMsg(fmt(tl.pos) + "로 이동했습니다.");
    inp.blur();
  }
  if ($("tlPrevScene")) $("tlPrevScene").addEventListener("click", function () { jumpScene(-1); });
  if ($("tlNextScene")) $("tlNextScene").addEventListener("click", function () { jumpScene(1); });
  if ($("tlPrevMarker")) $("tlPrevMarker").addEventListener("click", function () { jumpMarker(-1); });
  if ($("tlNextMarker")) $("tlNextMarker").addEventListener("click", function () { jumpMarker(1); });
  if ($("tlJumpBtn")) $("tlJumpBtn").addEventListener("click", jumpInput);
  if ($("tlJump")) $("tlJump").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); jumpInput(); } e.stopPropagation(); });
  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (!window.CLAdmin || !CLAdmin.getRoom() || $("panel").classList.contains("hidden")) return;
    if (e.code === "BracketRight" || e.key === "]") { e.preventDefault(); if (e.shiftKey) jumpMarker(1); else jumpScene(1); }
    else if (e.code === "BracketLeft" || e.key === "[") { e.preventDefault(); if (e.shiftKey) jumpMarker(-1); else jumpScene(-1); }
  });

  // 20-minute event demo: 120 scenes + 24 markers over 1,200 s
  function demo20() {
    var fx = [
      { label: "오프닝 단색", command: { effect: "solid", color: "#FFFFFF" } },
      { label: "별빛", command: { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", speed: 1 } },
      { label: "웨이브", command: { effect: "wave", color: "#0A84FF", color2: "#05051A", speed: 1.2, direction: "lr" } },
      { label: "무대 파동", command: { effect: "ripple", color: "#00E5FF", color2: "#05051A", speed: 1.2 } },
      { label: "펄스", command: { effect: "pulse", color: "#FF2D55", color2: "#FFFFFF", bpm: 120, hz: 2, speed: 1 } },
      { label: "무지개", command: { effect: "rainbow", speed: 1.5, direction: "lr", spread: "zones" } },
      { label: "구역 색상", command: { effect: "zones", color: "#FFFFFF", zoneColors: { A: "#FF2D55", B: "#FFD60A", C: "#30D158", D: "#0A84FF" } } },
      { label: "그라데이션", command: { effect: "gradient", color: "#BF5AF2", color2: "#0A84FF", speed: 1 } }
    ];
    var cues = [];
    for (var i = 0; i < 120; i++) {
      var f = fx[i % fx.length];
      cues.push({ id: uid(), start: i * 10, label: (i + 1) + ". " + f.label, command: clone(f.command) });
    }
    cues.push({ id: uid(), start: 1199, label: "엔딩 암전", command: { effect: "blackout" } });
    var markers = [];
    for (var k = 1; k <= 24; k++) markers.push({ t: k * 50 - 25, timeSec: k * 50 - 25 });
    return { duration: 1200, cues: cues, markers: markers };
  }
  if ($("tlDemo20")) $("tlDemo20").addEventListener("click", function () {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    if (tl.playing) { tl.playing = false; stopAudio(); }
    var d = demo20();
    tl.duration = d.duration; $("tlDuration").value = d.duration;
    tl.cues = d.cues; tl.markers = d.markers.map(function (m) { return { id: uid(), t: m.t }; });
    tl.sel = -1; tl.activeIdx = -1; tl.pos = 0;
    renderRuler(); renderCues(); renderMarkers(); renderHead(); drawWave();
    markChanged();
    tlMsg("20분 행사 데모 쇼를 불러왔습니다 · 씬 " + tl.cues.length + "개 · 마커 " + tl.markers.length + "개");
  });


  // ================= Scene-first show controller (Show -> Scenes[] -> timeline per scene) =================
  // Top pads = 씬 순서 (Scenes). Blocks inside the bottom timeline = 이펙트 블록 / 큐 (effects) of the active scene.
  var show = { scenes: [], active: 0, clickPlay: false, armed: true };
  var AUDIO_KEYS = ["buffer", "el", "url", "mediaSrc", "knownDuration", "name", "peaks", "sections", "bpm", "analysis", "source"];
  function newShowScene(name, duration, events, markers, autoNext) {
    return { id: uid(), name: name || "새 씬", duration: duration || 30, autoNext: autoNext !== false, events: events || [], markers: markers || [],
      audioMeta: { name: "", bpm: 0, duration: 0 }, audio: null, hist: null };
  }
  function activeScene() { return show.scenes[show.active] || null; }
  function captureAudio() { var o = {}; AUDIO_KEYS.forEach(function (k) { o[k] = audio[k] === undefined ? null : audio[k]; }); return o; }
  function storeActive() {
    var s = activeScene(); if (!s) return;
    s.events = tl.cues; s.markers = tl.markers; s.duration = tl.duration;
    s.audio = captureAudio();
    s.audioMeta = { name: audio.name || "", bpm: audio.bpm || 0, duration: (audio.el || audio.buffer) ? Math.round(audioDuration() * 10) / 10 : 0 };
    s.hist = { hist: hist, future: future, histBase: histBase };
  }
  function loadSceneAudio(s) {
    stopAudio();
    var a = s.audio;
    AUDIO_KEYS.forEach(function (k) { audio[k] = a ? a[k] : (k === "knownDuration" || k === "bpm" ? 0 : (k === "name" ? "" : null)); });
    audio.loadSeq++;
    if (audio.el) { try { audio.el.pause(); } catch (e) {} }
    $("musicInfo").textContent = (audio.el || audio.buffer) ? ((audio.name || "음원") + " · " + fmt(audioDuration())) : "음원 없음";
    $("analysisInfo").textContent = "";
  }
  function mmssShort(t) { t = Math.max(0, t || 0); var m = Math.floor(t / 60), s = Math.floor(t % 60); return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s; }
  function padAccent(s) {
    var ev = (s.events || []).slice().sort(function (a, b) { return a.start - b.start; })[0];
    var cmd = ev ? (ev.command || {}) : {};
    if (cmd.effect === "blackout") return "#3A3F4B";
    if (cmd.color && /^#[0-9a-fA-F]{6}$/.test(cmd.color)) return cmd.color;
    return COLORS[cmd.effect] || "#8E95A5";
  }
  function renderScenePads() {
    storeActive();
    var list = $("cueList"); if (!list) return;
    if (list.querySelector("input.sp-rename")) return; // don't destroy an open rename field
    list.textContent = "";
    var total = 0;
    show.scenes.forEach(function (s, i) {
      total += s.duration || 0;
      var b = document.createElement("button");
      b.type = "button"; b.className = "scene-pad" + (i === show.active ? " active" : "") + (i === show.active && tl.playing ? " playing" : "");
      b.dataset.idx = String(i); b.setAttribute("role", "listitem");
      b.style.setProperty("--pad-accent", padAccent(s));
      var top = document.createElement("span"); top.className = "sp-top";
      var no = document.createElement("span"); no.className = "sp-no"; no.textContent = String(i + 1);
      var nm = document.createElement("span"); nm.className = "sp-name"; nm.textContent = s.name;
      top.appendChild(no); top.appendChild(nm);
      var meta = document.createElement("span"); meta.className = "sp-meta";
      var d = document.createElement("span"); d.textContent = mmssShort(s.duration);
      var n = document.createElement("span"); n.textContent = (s.events ? s.events.length : 0) + "개";
      meta.appendChild(d); meta.appendChild(n);
      if (s.audio && (s.audio.el || s.audio.buffer)) { var au = document.createElement("span"); au.textContent = "♪"; au.title = "음원: " + (s.audio.name || ""); meta.appendChild(au); }
      if (s.autoNext) { var an = document.createElement("span"); an.className = "sp-auto"; an.textContent = "→자동"; meta.appendChild(an); }
      b.appendChild(top); b.appendChild(meta);
      b.title = (i + 1) + ". " + s.name + " · " + fmt(s.duration) + " · 클릭: 준비(00:00) · 더블클릭: 바로 재생 · 이름 더블클릭 대신 Alt+더블클릭 또는 이름 길게? ";
      b.title = (i + 1) + ". " + s.name + " · " + fmt(s.duration) + " · 클릭: 준비(00:00) · 더블클릭: 바로 재생 · 이름 바꾸기: 패드에서 우클릭 없이 Shift+더블클릭";
      b.addEventListener("click", function (e) {
        if (e.detail > 1) return; // second click of a double-click: dblclick handler plays
        armScene(i, show.clickPlay);
      });
      b.addEventListener("dblclick", function (e) {
        e.preventDefault();
        if (e.shiftKey) { startRename(i); return; }
        armScene(i, true);
      });
      list.appendChild(b);
    });
    var sum = $("sceneOrderSummary");
    if (sum) sum.textContent = "씬 순서 · " + show.scenes.length + "개 씬 · 총 " + mmssShort(total);
    updateSceneHeader();
  }
  function startRename(i) {
    var pad = $("cueList").querySelector('.scene-pad[data-idx="' + i + '"]'); if (!pad) return;
    var nameEl = pad.querySelector(".sp-name"); if (!nameEl) return;
    var inp = document.createElement("input"); inp.className = "sp-rename"; inp.maxLength = 40; inp.value = show.scenes[i].name;
    nameEl.replaceWith(inp); inp.focus(); inp.select();
    var done = false;
    function finish(ok) {
      if (done) return; done = true;
      if (ok) { var v = inp.value.trim(); if (v) show.scenes[i].name = v.slice(0, 40); markChanged(); }
      inp.remove();
      renderScenePads();
    }
    inp.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); });
    inp.addEventListener("blur", function () { finish(true); });
    inp.addEventListener("click", function (e) { e.stopPropagation(); });
    inp.addEventListener("dblclick", function (e) { e.stopPropagation(); });
  }
  function updateSceneHeader() {
    var s = activeScene(); if (!s) return;
    var t = $("activeSceneTitle");
    if (t) t.textContent = (show.active + 1) + ". " + s.name + " 타임라인";
    var st = $("sceneArmState");
    if (st) {
      var cls = tl.playing ? "playing" : (show.armed ? "armed" : "paused");
      st.className = "scene-arm " + cls;
      st.textContent = tl.playing ? "재생 중" : (show.armed ? "준비됨 (Space / ▶ 재생)" : "일시정지 " + fmt(tl.pos));
    }
    var an = $("sceneAutoNext"); if (an) an.checked = !!s.autoNext;
    var p = $("btnPrevShowScene"); if (p) p.disabled = show.active <= 0;
    var n = $("btnNextShowScene"); if (n) n.disabled = show.active >= show.scenes.length - 1;
  }
  // Arm (준비): switch to scene i, playhead to 00:00, show its timeline and opening preview. Plays only if autoplay.
  function armScene(i, autoplay) {
    if (i < 0 || i >= show.scenes.length) return;
    if (tl.playing) { tl.playing = false; stopAudio(); }
    if (i !== show.active) {
      storeActive();
      show.active = i;
      var s = activeScene();
      tl.cues = s.events; tl.markers = s.markers; tl.duration = s.duration;
      $("tlDuration").value = tl.duration;
      loadSceneAudio(s);
      if (s.hist) { hist = s.hist.hist; future = s.hist.future; histBase = s.hist.histBase; } else { hist = []; future = []; histBase = null; }
      updateHistButtons();
    }
    tl.pos = 0; tl.sel = -1; tl.activeIdx = -2;
    show.armed = true;
    var sc = $("tlScroll"); if (sc) sc.scrollLeft = 0;
    renderRuler(); renderCues(); renderMarkers(); renderHead(); drawWave();
    applyActive(true);
    if (autoplay) { play(); }
    renderScenePads();
    tlMsg((show.active + 1) + ". " + activeScene().name + (autoplay ? " 재생 시작" : " 준비됨 · Space 또는 ▶ 재생"));
  }
  function ensureShow() {
    if (!show.scenes.length) {
      show.scenes = [newShowScene("씬 1", tl.duration, tl.cues, tl.markers, true)];
      show.active = 0;
    }
  }
  // playback end: loop > autoNext > stop
  function handleSceneEnd() {
    var s = activeScene();
    if (tl.loop) { tl.pos = 0; startAudio(0); tl.activeIdx = -2; return; }
    if (s && s.autoNext && show.active < show.scenes.length - 1) {
      storeActive();
      var next = show.active + 1;
      show.active = next;
      var ns = activeScene();
      tl.cues = ns.events; tl.markers = ns.markers; tl.duration = ns.duration; $("tlDuration").value = tl.duration;
      loadSceneAudio(ns);
      if (ns.hist) { hist = ns.hist.hist; future = ns.hist.future; histBase = ns.hist.histBase; } else { hist = []; future = []; histBase = null; }
      updateHistButtons();
      tl.pos = 0; tl.sel = -1; tl.activeIdx = -2; show.armed = false;
      tl.lastTick = performance.now();
      startAudio(0);
      var sc = $("tlScroll"); if (sc) sc.scrollLeft = 0;
      renderRuler(); renderCues(); renderMarkers(); drawWave();
      renderScenePads();
      tlMsg((next + 1) + ". " + ns.name + " 자동 재생");
      return;
    }
    tl.pos = tl.duration; tl.playing = false; stopAudio(); show.armed = false;
    renderScenePads();
  }

  // scene order operations
  function addShowScene() {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    ensureShow(); storeActive();
    var cmd = null;
    try { cmd = clone(CLAdmin.currentCommand ? CLAdmin.currentCommand() : { effect: "solid", color: "#FFFFFF" }); } catch (e) { cmd = { effect: "solid", color: "#FFFFFF" }; }
    var s = newShowScene("씬 " + (show.scenes.length + 1), 60, [{ id: uid(), start: 0, label: (CL.EFFECT_KO[cmd.effect] || "시작"), command: cmd }], [], true);
    show.scenes.splice(show.active + 1, 0, s);
    armScene(show.active + 1, false);
    markChanged();
    tlMsg("새 씬을 추가했습니다 · " + s.name);
  }
  function moveShowScene(dir) {
    var i = show.active, j = i + dir;
    if (j < 0 || j >= show.scenes.length) return;
    storeActive();
    var tmp = show.scenes[i]; show.scenes[i] = show.scenes[j]; show.scenes[j] = tmp;
    show.active = j;
    renderScenePads(); markChanged();
  }
  function dupShowScene() {
    ensureShow(); storeActive();
    var src = activeScene();
    var c = newShowScene(src.name + " 복사", src.duration, clone(src.events).map(function (e) { e.id = uid(); return e; }), clone(src.markers).map(function (m) { m.id = uid(); return m; }), src.autoNext);
    c.audioMeta = clone(src.audioMeta || {});
    show.scenes.splice(show.active + 1, 0, c);
    armScene(show.active + 1, false);
    markChanged();
    tlMsg("씬을 복제했습니다 · " + c.name + (src.audio && (src.audio.el || src.audio.buffer) ? " (음원은 복제되지 않으니 필요하면 다시 첨부하세요)" : ""));
  }
  function delShowScene() {
    if (show.scenes.length <= 1) { tlMsg("마지막 남은 씬은 삭제할 수 없습니다."); return; }
    var s = activeScene();
    if (s.audio && s.audio.url) { try { URL.revokeObjectURL(s.audio.url); } catch (e) {} }
    show.scenes.splice(show.active, 1);
    var ni = Math.min(show.active, show.scenes.length - 1);
    show.active = -1; // force reload
    show.scenes.forEach(function () {});
    var target = ni;
    // load target
    show.active = target;
    var ns = activeScene();
    tl.cues = ns.events; tl.markers = ns.markers; tl.duration = ns.duration; $("tlDuration").value = tl.duration;
    loadSceneAudio(ns);
    tl.pos = 0; tl.playing = false; tl.sel = -1; tl.activeIdx = -2; show.armed = true;
    hist = []; future = []; histBase = null; updateHistButtons();
    renderRuler(); renderCues(); renderMarkers(); renderHead(); drawWave(); applyActive(true);
    renderScenePads(); markChanged();
    tlMsg("씬을 삭제했습니다 · " + s.name);
  }
  if ($("btnSceneAdd")) $("btnSceneAdd").addEventListener("click", addShowScene);
  if ($("btnSceneLeft")) $("btnSceneLeft").addEventListener("click", function () { moveShowScene(-1); });
  if ($("btnSceneRight")) $("btnSceneRight").addEventListener("click", function () { moveShowScene(1); });
  if ($("btnSceneDup")) $("btnSceneDup").addEventListener("click", dupShowScene);
  if ($("btnSceneDel")) $("btnSceneDel").addEventListener("click", delShowScene);
  if ($("sceneClickPlay")) $("sceneClickPlay").addEventListener("change", function () { show.clickPlay = $("sceneClickPlay").checked; });
  if ($("sceneAutoNext")) $("sceneAutoNext").addEventListener("change", function () { var s = activeScene(); if (s) { s.autoNext = $("sceneAutoNext").checked; renderScenePads(); markChanged(); } });
  if ($("btnPrevShowScene")) $("btnPrevShowScene").addEventListener("click", function () { if (show.active > 0) armScene(show.active - 1, false); });
  if ($("btnNextShowScene")) $("btnNextShowScene").addEventListener("click", function () { if (show.active < show.scenes.length - 1) armScene(show.active + 1, false); });

  // number keys 1-9 arm scenes (handled here; app.js no longer triggers server cue pads)
  document.addEventListener("keydown", function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (!window.CLAdmin || !CLAdmin.getRoom() || $("panel").classList.contains("hidden")) return;
    if (/^[1-9]$/.test(e.key)) {
      var i = parseInt(e.key, 10) - 1;
      if (i < show.scenes.length) { e.preventDefault(); armScene(i, show.clickPlay); }
      return;
    }
    if (e.code === "Space") {
      e.preventDefault();
      togglePlay();
      if (tl.playing) show.armed = false;
      renderScenePads();
      return;
    }
    if (e.key === "Escape") {
      var pop = $("shortcutPop");
      if (pop && !pop.classList.contains("hidden")) { toggleHelp(false); return; }
      if (document.body.classList.contains("drawer-open")) return; // drawer handles closing
      e.preventDefault();
      var bb = $("btnBlackout"); if (bb) bb.click();
    }
  });

  // refresh pads when timeline content changes
  var _renderCuesPads = renderCues;
  renderCues = function () { _renderCuesPads(); if (show.scenes.length) { var s = activeScene(); if (s) { s.events = tl.cues; } renderScenePadsSoon(); } };
  var padsPending = false;
  function renderScenePadsSoon() { if (padsPending) return; padsPending = true; setTimeout(function () { padsPending = false; renderScenePads(); }, 0); }
  var _renderHeadPads = renderHead;
  renderHead = function () { _renderHeadPads(); updateSceneHeader(); };
  var _syncTransportPads = syncTransport;
  syncTransport = function () { _syncTransportPads(); updateSceneHeader(); };


  // ---------- scene-first glue ----------
  window.__sceneEnd = handleSceneEnd;
  function serializeScenes() {
    storeActive();
    return show.scenes.map(function (s) {
      return {
        id: s.id, name: s.name, duration: s.duration, autoNext: !!s.autoNext,
        events: (s.events || []).map(function (c) { return { id: c.id, start: c.start, startSec: c.start, label: c.label, command: clone(c.command || {}) }; }),
        markers: (s.markers || []).map(function (m) { return { t: m.t, timeSec: m.t }; }),
        audioMeta: clone(s.audioMeta || { name: "", bpm: 0, duration: 0 })
      };
    });
  }
  window.__showScenesForSave = serializeScenes;
  window.__showActiveIndex = function () { return show.active; };

  function parseShowScene(raw, i) {
    var dur = Number(raw.duration);
    if (!isFinite(dur) || dur < 1 || dur > 3600) dur = 30;
    var ev = parseScenes(Array.isArray(raw.events) ? raw.events : []);
    var mk = parseMarkers(raw.markers);
    var s = newShowScene(String(raw.name || ("씬 " + (i + 1))).slice(0, 40), dur, ev, mk, raw.autoNext !== false);
    if (raw.id && typeof raw.id === "string") s.id = raw.id.slice(0, 40);
    if (raw.audioMeta && typeof raw.audioMeta === "object") s.audioMeta = { name: String(raw.audioMeta.name || "").slice(0, 80), bpm: Number(raw.audioMeta.bpm) || 0, duration: Number(raw.audioMeta.duration) || 0 };
    return s;
  }
  function adoptScenes(list, activeIdx) {
    // drop runtime audio of previous scenes (their blob URLs) except the one currently loaded, which is released below
    show.scenes.forEach(function (s) {
      if (s.audio && s.audio.url && s.audio.url !== audio.url) { try { URL.revokeObjectURL(s.audio.url); } catch (e) {} }
    });
    show.scenes = list;
    show.active = Math.max(0, Math.min(list.length - 1, activeIdx | 0));
    var s = activeScene();
    tl.cues = s.events; tl.markers = s.markers; tl.duration = s.duration; $("tlDuration").value = tl.duration;
    tl.pos = 0; tl.playing = false; tl.sel = -1; tl.activeIdx = -2; show.armed = true;
    stopAudio();
    hist = []; future = []; histBase = null;
    renderRuler(); renderCues(); renderMarkers(); renderHead(); drawWave();
    if (tl.mode === "sim") applyActive(true);
    resetHistory();
    renderScenePads();
  }
  function applyFloorAndTitle(j) {
    var planNote = "";
    if (j.floorPlan && j.floorPlan.stage && Array.isArray(j.floorPlan.zones) && j.floorPlan.zones.length) {
      var st = settings();
      var same = st.layoutPreset === "custom" && JSON.stringify(st.floorPlan || null) === JSON.stringify(j.floorPlan);
      if (!same) CLAdmin.sendSettings({ layoutMode: j.layoutMode === "unified" ? "unified" : "floorplan", layoutPreset: "custom", floorPlan: j.floorPlan });
      planNote = " · 배치도 복원";
    } else if (j.layoutPreset && j.layoutPreset !== "custom") {
      CLAdmin.sendSettings({ layoutMode: j.layoutMode === "unified" ? "unified" : "floorplan", layoutPreset: j.layoutPreset });
      planNote = " · 배치도 복원";
    }
    if (j.eventTitle && typeof j.eventTitle === "string" && j.eventTitle !== settings().title) CLAdmin.sendSettings({ title: j.eventTitle.slice(0, 40) });
    return planNote;
  }
  window.__showApplyProject = function (j, sourceLabel) {
    if (j.scenes.length < 1 || j.scenes.length > 200) throw new Error("scenes");
    var list = j.scenes.map(parseShowScene);
    if (tl.playing) { tl.playing = false; stopAudio(); }
    releaseElement(); audio.buffer = null; audio.peaks = null; audio.name = ""; audio.sections = null;
    adoptScenes(list, Number(j.activeSceneIndex) || 0);
    var planNote = applyFloorAndTitle(j);
    var total = list.reduce(function (a, s) { return a + s.duration; }, 0);
    var nEv = list.reduce(function (a, s) { return a + s.events.length; }, 0);
    var note = (sourceLabel || "쇼 파일") + "을 열었습니다 · 씬 " + list.length + "개 · 총 " + mmssShort(total) + " · 이펙트 블록 " + nEv + "개" + planNote;
    var missing = list.filter(function (s) { return s.audioMeta && s.audioMeta.name; }).map(function (s) { return s.name + ": '" + s.audioMeta.name + "'"; });
    if (missing.length) note += " · 이전에 연결한 음원 — " + missing.join(", ") + " — 필요하면 음원 파일을 다시 첨부하세요";
    tlMsg(note);
    autosaveReady = true; markChanged();
  };
  // v1 files: the single timeline becomes Scene 1 (called before tl is replaced; finish after original apply)
  var pendingV1 = false;
  window.__showWrapV1 = function () { pendingV1 = true; };
  var _applyProjectOrig = applyProject;
  applyProject = function (j, label) {
    pendingV1 = false;
    _applyProjectOrig(j, label);
    if (pendingV1) {
      pendingV1 = false;
      var s = newShowScene((j && j.eventTitle) ? String(j.eventTitle).slice(0, 40) : "씬 1", tl.duration, tl.cues, tl.markers, true);
      show.scenes.forEach(function (o) { if (o.audio && o.audio.url && o.audio.url !== audio.url) { try { URL.revokeObjectURL(o.audio.url); } catch (e) {} } });
      s.audio = captureAudio();
      show.scenes = [s]; show.active = 0; show.armed = true;
      renderScenePads();
    }
  };

  // new room: start with one scene built from the default demo timeline
  var _checkRoomShow = checkRoom;
  var showRoom = null;
  checkRoom = function () {
    _checkRoomShow();
    if (!window.CLAdmin) return;
    var r = CLAdmin.getRoom();
    if (r && r !== showRoom && !$("panel").classList.contains("hidden") && CLAdmin.getSettings()) {
      showRoom = r;
      // if a project was applied during room init, applyProject already built the show
      if (!show.scenes.length || show.scenes[0].events !== tl.cues && !(show.scenes[show.active] && show.scenes[show.active].events === tl.cues)) {
        var s = newShowScene("씬 1", tl.duration, tl.cues, tl.markers, true);
        show.scenes = [s]; show.active = 0;
      }
      show.armed = !tl.playing;
      renderScenePads();
      if (pendingDemoShow) { pendingDemoShow = false; loadDemoShow(); }
    }
    if (!r) showRoom = null;
  };
  // The 500 ms interval registered earlier holds the original checkRoom, so poll the wrapper separately.
  setInterval(checkRoom, 250);

  // transport state -> armed flag
  var _playShow = play, _pauseShow = pause, _stopShow = stop;
  play = function () { _playShow(); if (tl.playing) show.armed = false; updateSceneHeader(); };
  pause = function () { _pauseShow(); show.armed = false; updateSceneHeader(); };
  stop = function () { _stopShow(); show.armed = true; renderScenePads(); };
  var _seekShow = seekTo;
  seekTo = function (t) { _seekShow(t); if (!tl.playing && tl.pos > 0) show.armed = false; else if (!tl.playing && tl.pos === 0) show.armed = true; updateSceneHeader(); };

  // demo button: 6-scene 20-minute show
  function demoShowScenes() {
    function ev(start, label, command) { return { id: uid(), start: start, label: label, command: command }; }
    function mk(arr) { return arr.map(function (t) { return { id: uid(), t: t }; }); }
    var solid = function (c) { return { effect: "solid", color: c }; };
    var defs = [
      { name: "오프닝", duration: 150, autoNext: true, markers: [0, 30, 90], events: [
        ev(0, "오프닝 암전 대기", { effect: "blackout" }),
        ev(10, "오프닝 화이트", solid("#FFFFFF")),
        ev(30, "별빛 인트로", { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", speed: 1 }),
        ev(60, "블루 웨이브", { effect: "wave", color: "#0A84FF", color2: "#05051A", speed: 1.2, direction: "lr" }),
        ev(100, "무대 파동", { effect: "ripple", color: "#00E5FF", color2: "#05051A", speed: 1.2 }),
        ev(130, "오프닝 피날레 그라데이션", { effect: "gradient", color: "#BF5AF2", color2: "#0A84FF", speed: 1 })] },
      { name: "MC 토크", duration: 180, autoNext: false, markers: [0, 90], events: [
        ev(0, "토크 웜 화이트", solid("#FFE8C2")),
        ev(40, "잔잔한 별빛", { effect: "twinkle", color: "#3A2A10", color2: "#FFE8C2", speed: 0.6 }),
        ev(90, "객석 안내 옐로", solid("#FFD60A")),
        ev(130, "토크 그라데이션", { effect: "gradient", color: "#FF9F0A", color2: "#3A2A10", speed: 0.6 }),
        ev(165, "다음 무대 예고 펄스", { effect: "pulse", color: "#FF9F0A", color2: "#FFFFFF", bpm: 80, hz: 1.3, speed: 1 })] },
      { name: "1부 메인 무대", duration: 270, autoNext: true, markers: [0, 60, 150, 220], events: [
        ev(0, "메인 스타트 레드", solid("#FF2D55")),
        ev(20, "레드 펄스", { effect: "pulse", color: "#FF2D55", color2: "#FFFFFF", bpm: 120, hz: 2, speed: 1 }),
        ev(60, "블루 웨이브", { effect: "wave", color: "#0A84FF", color2: "#05051A", speed: 1.4, direction: "lr" }),
        ev(100, "시안 파동", { effect: "ripple", color: "#00E5FF", color2: "#05051A", speed: 1.3 }),
        ev(140, "구역 색상", { effect: "zones", color: "#FFFFFF", zoneColors: { A: "#FF2D55", B: "#FFD60A", C: "#30D158", D: "#0A84FF" } }),
        ev(180, "퍼플 그라데이션", { effect: "gradient", color: "#BF5AF2", color2: "#0A84FF", speed: 1.2 }),
        ev(220, "후렴 스트로브", { effect: "strobe", color: "#FFFFFF", hz: 6, speed: 1 }),
        ev(250, "1부 엔딩 별빛", { effect: "twinkle", color: "#1B2A6B", color2: "#FFFFFF", speed: 1 })] },
      { name: "관객 참여 떼창", duration: 210, autoNext: true, markers: [0, 70, 150], events: [
        ev(0, "떼창 그린", solid("#30D158")),
        ev(30, "떼창 펄스", { effect: "pulse", color: "#30D158", color2: "#FFFFFF", bpm: 100, hz: 1.7, speed: 1 }),
        ev(70, "떼창 웨이브", { effect: "wave", color: "#30D158", color2: "#05200E", speed: 1, direction: "lr" }),
        ev(110, "떼창 무지개", { effect: "rainbow", speed: 1, direction: "lr", spread: "zones" }),
        ev(160, "떼창 박수 스트로브", { effect: "strobe", color: "#FFD60A", hz: 4, speed: 1 }),
        ev(190, "떼창 엔딩 옐로", solid("#FFD60A"))] },
      { name: "클라이맥스", duration: 240, autoNext: true, markers: [0, 60, 120, 180], events: [
        ev(0, "클라이맥스 시작 암전", { effect: "blackout" }),
        ev(5, "화이트 스트로브", { effect: "strobe", color: "#FFFFFF", hz: 8, speed: 1 }),
        ev(30, "핑크 무지개", { effect: "rainbow", speed: 2, direction: "lr", spread: "zones" }),
        ev(70, "레드 펄스", { effect: "pulse", color: "#FF2D55", color2: "#FFD60A", bpm: 140, hz: 2.3, speed: 1 }),
        ev(110, "고속 웨이브", { effect: "wave", color: "#FF375F", color2: "#0A84FF", speed: 2, direction: "rl" }),
        ev(150, "파동 폭발", { effect: "ripple", color: "#FFFFFF", color2: "#BF5AF2", speed: 2 }),
        ev(190, "구역 교차", { effect: "zones", color: "#FFFFFF", zoneColors: { A: "#0A84FF", B: "#FF2D55", C: "#FFD60A", D: "#30D158" } }),
        ev(220, "클라이맥스 피크 무지개", { effect: "rainbow", speed: 2.5, direction: "lr", spread: "zones" })] },
      { name: "앵콜·피날레", duration: 150, autoNext: false, markers: [0, 60, 120], events: [
        ev(0, "앵콜 콜 별빛", { effect: "twinkle", color: "#1B2A6B", color2: "#FFD60A", speed: 1.2 }),
        ev(25, "앵콜 무지개", { effect: "rainbow", speed: 1.5, direction: "lr", spread: "zones" }),
        ev(60, "피날레 그라데이션", { effect: "gradient", color: "#FFD60A", color2: "#FF2D55", speed: 1 }),
        ev(95, "피날레 웨이브", { effect: "wave", color: "#FFFFFF", color2: "#BF5AF2", speed: 1.2, direction: "lr" }),
        ev(125, "감사 인사 웜 화이트", solid("#FFE8C2")),
        ev(145, "엔딩 암전", { effect: "blackout" })] }
    ];
    return defs.map(function (d, i) {
      var s = newShowScene(d.name, d.duration, d.events, mk(d.markers), d.autoNext);
      return s;
    });
  }
  var pendingDemoShow = false;
  function loadDemoShow() {
    if (!window.CLAdmin || !CLAdmin.getRoom()) return;
    // Room timeline init (checkRoom) runs once settings arrive; if the demo is loaded before that,
    // remember it and reload it right after init so the init reset cannot clobber scene durations.
    pendingDemoShow = showRoom !== CLAdmin.getRoom();
    if (tl.playing) { tl.playing = false; stopAudio(); }
    adoptScenes(demoShowScenes(), 0);
    markChanged();
    var n = show.scenes.reduce(function (a, s) { return a + s.events.length; }, 0);
    tlMsg("20분 행사 데모 쇼를 불러왔습니다 · 씬 " + show.scenes.length + "개 · 총 20:00 · 이펙트 블록 " + n + "개");
  }
  if ($("tlDemo20")) {
    var demoBtn = $("tlDemo20");
    var fresh = demoBtn.cloneNode(true);
    demoBtn.parentNode.replaceChild(fresh, demoBtn);
    fresh.addEventListener("click", loadDemoShow);
  }

  // rename: double-click the scene name
  $("cueList").addEventListener("dblclick", function (e) {
    var nm = e.target.closest && e.target.closest(".sp-name");
    if (!nm) return;
    var pad = nm.closest(".scene-pad"); if (!pad) return;
    e.preventDefault(); e.stopPropagation();
    startRename(parseInt(pad.dataset.idx, 10));
  }, true);

  // debug
  if (window.CLTimeline && CLTimeline.debug) {
    var _dbg = CLTimeline.debug;
    CLTimeline.debug = function () {
      storeActive();
      var o = _dbg();
      o.showScenes = show.scenes.map(function (s) { return { name: s.name, duration: s.duration, autoNext: !!s.autoNext, events: s.events.length, markers: s.markers.length, audio: !!(s.audio && (s.audio.el || s.audio.buffer)), audioName: s.audio ? (s.audio.name || "") : "" }; });
      o.activeScene = show.active;
      o.armed = !!show.armed && !tl.playing;
      o.clickPlay = !!show.clickPlay;
      o.totalDuration = show.scenes.reduce(function (a, s) { return a + s.duration; }, 0);
      o.armText = $("sceneArmState") ? $("sceneArmState").textContent : "";
      return o;
    };
    CLTimeline.armScene = armScene;
    CLTimeline.loadDemoShow = loadDemoShow;
    CLTimeline.buildProject = buildProject;
  }
  ensureShow();
  renderScenePads();

})();
