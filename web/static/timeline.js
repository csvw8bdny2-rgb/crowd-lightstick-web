/* global CL, CLAdmin */
// Music sync + time-coded show timeline. Audio is decoded locally only
// (file input -> ArrayBuffer -> AudioContext.decodeAudioData). No microphone,
// no getUserMedia, no upload.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var tl = { markers: [], snapOn: true, skimmer: true, cues: [], duration: 30, pos: 0, playing: false, speed: 1, loop: false, mode: "sim", lastTick: 0, activeIdx: -1, sel: -1, snap: 1, zoom: 1 };
  var audio = { ctx: null, buffer: null, source: null, analyser: null, startedAt: 0, offset: 0, name: "", peaks: null, sections: null, bpm: 0 };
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
  function renderGrid() {
    var g = $("tlGrid"); if (!g) return;
    g.textContent = "";
    var iv = tl.snap || 1;
    var px = trackWidth() / tl.duration * iv;
    // if grid lines would be denser than ~5px, draw every Nth interval
    var mult = 1;
    while (px * mult < 5) mult *= 2;
    var major = niceStep(56);
    var n = Math.floor(tl.duration / (iv * mult) + 1e-6);
    for (var i = 0; i <= n; i++) {
      var t = i * iv * mult;
      var el = document.createElement("i");
      var isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      el.className = "gl" + (isMajor ? " major" : "");
      el.style.left = (t / tl.duration * 100) + "%";
      g.appendChild(el);
    }
  }
  function renderRuler() {
    renderGrid();
    var r = $("tlRuler"); r.textContent = "";
    var step = niceStep(56);
    for (var s = 0; s <= tl.duration + 1e-6; s += step) {
      var el = document.createElement("span");
      el.className = "tick";
      el.style.left = (s / tl.duration * 100) + "%";
      var m = Math.floor(s / 60), ss = s - m * 60;
      el.textContent = (m < 10 ? "0" : "") + m + ":" + (step < 1 ? (ss < 10 ? "0" : "") + ss.toFixed(1) : (Math.floor(ss) < 10 ? "0" : "") + Math.floor(ss));
      r.appendChild(el);
    }
  }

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
    b.textContent = on ? "선택 씬 업데이트 (씬 " + (tl.sel + 1) + ")" : "선택 씬 업데이트";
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
      el.title = "씬 " + (i + 1) + " · " + fmt(c.start) + " " + c.label + " · " + (CL.EFFECT_KO[(c.command || {}).effect] || "") + " (드래그로 시간 이동)";
      attachDrag(el, c);
      box.appendChild(el);
    });
    var sel = $("tlSel"); sel.textContent = "";
    tl.cues.forEach(function (c, i) {
      var o = document.createElement("option"); o.value = String(i); o.textContent = "씬 " + (i + 1) + " · " + fmt(c.start) + " " + c.label;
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
    if (!tl.cues.length) { var e = document.createElement("span"); e.className = "muted small"; e.textContent = "씬이 없습니다. 음원을 첨부하고 '음원 분석 · 씬 자동 생성'을 눌러 보세요."; list.appendChild(e); return; }
    tl.cues.forEach(function (c, i) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "scene-btn" + (i === tl.sel ? " sel" : "") + (i === tl.activeIdx ? " active" : "");
      b.dataset.idx = String(i);
      var bar = document.createElement("span"); bar.className = "scene-bar"; bar.style.backgroundColor = COLORS[(c.command || {}).effect] || "#555";
      var n = document.createElement("span"); n.className = "scene-no"; n.textContent = "씬 " + (i + 1);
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
    tlMsg("씬 " + (i + 1) + " · " + c.label + " (" + fmt(c.start) + ")로 이동했습니다.");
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
        tlMsg("'" + c.label + "' 씬" + (wasTrim ? "의 시작을 " : "을 ") + fmt(c.start) + "로 옮겼습니다.");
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
    var w = cv.clientWidth || 600, h = cv.clientHeight || 56;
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
        g.fillRect(s.start / tl.duration * w, 0, (s.end - s.start) / tl.duration * w, h);
      });
    }
    g.fillStyle = "#9fc0ff";
    var span = audio.buffer ? audio.buffer.duration : tl.duration;
    for (var x = 0; x < w; x++) {
      var t = x / w * tl.duration;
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

  $("audioFile").addEventListener("change", function () {
    var f = $("audioFile").files && $("audioFile").files[0];
    if (!f) return;
    if (f.size > 80 * 1024 * 1024) { tlMsg("파일이 너무 큽니다 (최대 80MB)."); return; }
    $("musicInfo").textContent = "디코딩 중…";
    f.arrayBuffer().then(function (ab) { return ctx().decodeAudioData(ab); }).then(function (buf) {
      setBuffer(buf, f.name);
    }).catch(function () { $("musicInfo").textContent = "음원을 읽을 수 없습니다."; });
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
    if (!audio.buffer) { tlMsg("먼저 음원을 첨부하거나 샘플 음원을 생성하세요."); return; }
    var res = analyze(audio.buffer);
    audio.sections = res.sections; audio.bpm = res.bpm;
    tl.cues = autoCues(res);
    tl.sel = -1; tl.activeIdx = -1;
    $("analysisInfo").textContent = "분석 결과: 추정 BPM " + res.bpm + " · 구간 " + res.sections.map(function (s) { return SEC_KO[s.kind] + " " + fmt(s.start) + "~" + fmt(s.end); }).join(" / ");
    renderCues(); drawWave();
    tlMsg("음원 분석 완료 · 씬 " + tl.cues.length + "개를 자동 생성했습니다. 씬을 클릭하면 해당 시간으로 이동합니다."); markChanged();
  });

  // ---------------- audio transport ----------------
  function startAudio(offset) {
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
    if (audio.source) { try { audio.source.stop(); } catch (e) {} try { audio.source.disconnect(); } catch (e) {} audio.source = null; }
  }
  function audioPos() {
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
  var ZOOMS = [1, 1.5, 2, 3, 4, 6, 8];
  function setZoom(z, anchorClientX) {
    z = Math.max(1, Math.min(8, z));
    var sc = $("tlScroll");
    var sr = sc.getBoundingClientRect();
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
    toast(fmt(c.start) + "에 씬 추가됨");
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
    toast(fmt(c.start) + "에 현재 설정 씬 추가됨 · " + c.label);
  });
  document.querySelectorAll(".fx-chip[data-add-fx]").forEach(function (b) {
    b.addEventListener("click", function () {
      if (!window.CLAdmin || !CLAdmin.getRoom()) return;
      var c = insertScene(chipCommand(b.dataset.addFx), tl.pos, null);
      toast(fmt(c.start) + "에 씬 추가됨 · " + c.label);
    });
  });
  $("tlUpdateSel").addEventListener("click", function () {
    var c = tl.cues[tl.sel];
    if (!c) { toast("업데이트할 씬을 먼저 선택하세요."); return; }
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
    toast("씬 " + (tl.sel + 1) + " · " + fmt(c.start) + " 업데이트됨 · " + (CL.EFFECT_KO[cmd.effect] || cmd.effect));
  });

  // ---------------- cue editing ----------------
  $("tlAdd").addEventListener("click", function () {
    var cmd = CLAdmin.currentCommand();
    var label = CL.EFFECT_KO[cmd.effect] || cmd.effect;
    tl.cues.push({ id: uid(), start: Math.round(tl.pos * 10) / 10, label: label, command: JSON.parse(JSON.stringify(cmd)) });
    sortCues();
    renderCues();
    tlMsg("현재 연출을 " + fmt(tl.pos) + "에 씬으로 추가했습니다."); markChanged();
  });
  $("tlSel").addEventListener("change", function () { selectCue(parseInt($("tlSel").value, 10)); });
  $("tlApply").addEventListener("click", function () {
    var c = tl.cues[tl.sel]; if (!c) { tlMsg("수정할 씬을 선택하세요."); return; }
    var st = parseFloat($("tlStart").value);
    if (!(st >= 0 && st <= tl.duration)) { tlMsg("시작 시간은 0~길이 범위여야 합니다."); return; }
    var label = $("tlLabel").value.trim();
    if (!label || label.length > 30) { tlMsg("큐 이름은 1~30자여야 합니다."); return; }
    c.start = Math.round(st * 10) / 10; c.label = label;
    renderCues(); markChanged();
  });
  $("tlDup").addEventListener("click", function () {
    var c = tl.cues[tl.sel]; if (!c) { tlMsg("복제할 씬을 선택하세요."); return; }
    tl.cues.push({ id: uid(), start: Math.min(tl.duration, c.start + 1), label: c.label + " 복사", command: JSON.parse(JSON.stringify(c.command)) });
    renderCues(); markChanged();
  });
  $("tlDel").addEventListener("click", function () {
    if (tl.sel < 0 || !tl.cues[tl.sel]) { tlMsg("삭제할 씬을 선택하세요."); return; }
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
      version: 1,
      savedAt: new Date().toISOString(),
      eventTitle: st.title || "",
      layoutMode: st.layoutMode || "floorplan",
      layoutPreset: st.layoutPreset || "zones4",
      floorPlan: currentPlanForSave(),
      cues: (CLAdmin.getCues ? CLAdmin.getCues() : []).map(function (c) { return { name: c.name, command: c.command, builtin: !!c.builtin }; }),
      timelineDuration: tl.duration,
      markers: tl.markers.map(function (m) { return { t: m.t, timeSec: m.t }; }),
      timelineScenes: tl.cues.map(function (c) { return { id: c.id, start: c.start, startSec: c.start, label: c.label, command: clone(c.command || {}) }; }),
      audioMeta: { name: audio.name || "", bpm: audio.bpm || 0, duration: audio.buffer ? Math.round(audio.buffer.duration * 10) / 10 : 0 }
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
      return { id: uid(), start: Math.round(start * 10) / 10, label: String(c.label || CL.EFFECT_KO[c.command.effect] || "씬").slice(0, 30), command: c.command };
    });
  }
  function applyProject(j, sourceLabel) {
    var scenes = parseScenes(j.timelineScenes || j.cues);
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
    if (j.audioMeta && j.audioMeta.name && !audio.buffer) note += " · 이전에 연결한 음원: '" + String(j.audioMeta.name).slice(0, 60) + "' — 필요하면 음원 파일을 다시 첨부하세요";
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
    try { var t = localStorage.getItem(AUTOSAVE_KEY); if (!t) return null; var j = JSON.parse(t); return j && Array.isArray(j.timelineScenes) ? j : null; } catch (e) { return null; }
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
  function tick(now) {
    if (tl.playing) {
      var dt = (now - tl.lastTick) / 1000;
      tl.lastTick = now;
      var ap = audioPos();
      if (ap !== null && audio.buffer && ap <= audio.buffer.duration + 0.05) tl.pos = ap;
      else tl.pos += dt * tl.speed;
      if (tl.pos >= tl.duration) {
        if (tl.loop) { tl.pos = 0; startAudio(0); tl.activeIdx = -2; }
        else { tl.pos = tl.duration; tl.playing = false; stopAudio(); }
      }
      applyActive(false);
      beatCheck(now);
      renderHead();
      followPlayhead();
    }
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
        }
        refreshRestoreButtons();
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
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
    if (idx < 0) { tlMsg("재생 헤드 위치에 분할할 씬이 없습니다."); return; }
    var c = tl.cues[idx];
    if (Math.abs(c.start - t) < 0.05) { tlMsg("씬 시작 지점에서는 분할할 수 없습니다. 재생 헤드를 씬 안쪽으로 옮기세요."); return; }
    var n = { id: uid(), start: t, label: (c.label + " 분할").slice(0, 30), command: clone(c.command || {}) };
    tl.cues.splice(idx + 1, 0, n);
    sortCues();
    tl.sel = tl.cues.indexOf(n);
    $("tlStart").value = n.start; $("tlLabel").value = n.label;
    markFresh(n);
    renderCues(); markChanged();
    toast(fmt(t) + "에서 씬 분할됨 · " + n.label);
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
    if (e.key === "Escape") { toggleHelp(false); return; }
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
        gridLines: $("tlGrid") ? $("tlGrid").children.length : 0, trackH: Math.round($("tlTrack").getBoundingClientRect().height), trackW: Math.round(trackWidth()),
        peaks: audio.peaks ? audio.peaks.length : 0, sections: audio.sections };
    }

  };
})();
