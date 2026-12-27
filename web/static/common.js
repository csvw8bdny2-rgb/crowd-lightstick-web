// Shared layout + animation engine. The audience phones and the admin venue
// simulator both call CL.colorAt(), so the preview matches real phones exactly.
(function (g) {
  "use strict";
  var MAX_HZ = 3.0;

  function hex(c) {
    if (typeof c !== "string" || !/^#[0-9a-fA-F]{6}$/.test(c)) return [0, 0, 0];
    return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
  }
  function rgb(a) { return "rgb(" + Math.round(a[0]) + "," + Math.round(a[1]) + "," + Math.round(a[2]) + ")"; }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function scale(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
  function frac(x) { return x - Math.floor(x); }
  function clamp01(x) { return Math.max(0, Math.min(1, x)); }

  function hsl(h, s, l) {
    h = ((h % 360) + 360) % 360;
    var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2, r = 0, gg = 0, b = 0;
    if (h < 60) { r = c; gg = x; } else if (h < 120) { r = x; gg = c; } else if (h < 180) { gg = c; b = x; }
    else if (h < 240) { gg = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
    return rgb([(r + m) * 255, (gg + m) * 255, (b + m) * 255]);
  }
  function hash(n) { var x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }

  // Layout description: cells with normalized coordinates (0..1) derived from the
  // room's floorPlan (stage + zone rectangles in 0..100 percentage coordinates).
  // x: 0 = 좌 (left) .. 1 = 우 (right); y: 0 = 앞 (top) .. 1 = 뒤 (bottom)
  var PRESET_PLANS = {
    zones4: { stage: { label: "무대 / STAGE", x: 10, y: 2, w: 80, h: 12 }, zones: [
      { id: "A", label: "A 앞좌", x: 2, y: 18, w: 47, h: 39 }, { id: "B", label: "B 앞우", x: 51, y: 18, w: 47, h: 39 },
      { id: "C", label: "C 뒤좌", x: 2, y: 59, w: 47, h: 39 }, { id: "D", label: "D 뒤우", x: 51, y: 59, w: 47, h: 39 }] },
  };
  function floorPlan(settings) {
    var fp = settings && settings.floorPlan;
    if (fp && fp.zones && fp.zones.length && fp.stage) return fp;
    return null;
  }
  function layout(settings) {
    var mode = settings && settings.layoutMode === "unified" ? "unified" : "floorplan";
    var preset = (settings && settings.layoutPreset) || "zones4";
    var fp = floorPlan(settings);
    if (fp) {
      var cells = fp.zones.map(function (z) {
        return { id: z.id, label: z.label || z.id, x: (z.x + z.w / 2) / 100, y: (z.y + z.h / 2) / 100, rect: z };
      });
      var st = fp.stage;
      return { mode: mode, preset: preset, cells: cells, stage: st, plan: fp,
        stageCenter: { x: (st.x + st.w / 2) / 100, y: (st.y + st.h / 2) / 100 } };
    }
    var cells = [];
    if (preset === "zones6") {
      ["A", "B"].forEach(function (row, r) {
        for (var c = 0; c < 3; c++) cells.push({ id: row + (c + 1), label: row + (c + 1), row: r, col: c, x: (c + 0.5) / 3, y: (r + 0.5) / 2 });
      });
      return { mode: mode, preset: preset, rows: 2, cols: 3, cells: cells, stageCenter: { x: 0.5, y: 0 } };
    }
    if (preset === "grid") {
      for (var r = 0; r < 4; r++) for (var c = 0; c < 4; c++) {
        var id = "R" + (r + 1) + "C" + (c + 1);
        cells.push({ id: id, label: (r + 1) + "-" + (c + 1), row: r, col: c, x: (c + 0.5) / 4, y: (r + 0.5) / 4 });
      }
      return { mode: mode, preset: preset, rows: 4, cols: 4, cells: cells, stageCenter: { x: 0.5, y: 0 } };
    }
    cells = [
      { id: "A", label: "A", sub: "앞좌", row: 0, col: 0, x: 0.25, y: 0.25 },
      { id: "B", label: "B", sub: "앞우", row: 0, col: 1, x: 0.75, y: 0.25 },
      { id: "C", label: "C", sub: "뒤좌", row: 1, col: 0, x: 0.25, y: 0.75 },
      { id: "D", label: "D", sub: "뒤우", row: 1, col: 1, x: 0.75, y: 0.75 }
    ];
    return { mode: mode, preset: "zones4", rows: 2, cols: 2, cells: cells, stageCenter: { x: 0.5, y: 0 } };
  }


  function canonicalZone(settings, z) {
    z = String(z || "").trim();
    var ids = layout(settings).cells.map(function (c) { return c.id; });
    if (ids.indexOf(z) >= 0) return z;
    var m = ids.filter(function (id) { return id.toLowerCase() === z.toLowerCase(); });
    return m.length === 1 ? m[0] : z;
  }
  function zoneValid(settings0, z0) {
    if (!z0) return true;
    var zz = canonicalZone(settings0, z0);
    return layout(settings0).cells.some(function (c) { return c.id === zz; });
  }
  function zoneLabel(settings, z) {
    if (!z) return "미지정";
    var c = layout(settings).cells.filter(function (c) { return c.id === z; })[0];
    if (!c) return z;
    if (c.rect) return c.label + " (" + c.id + ")";
    return c.label + (c.sub ? " (" + c.sub + ")" : "") + " 구역";
  }

  function position(settings, zone) {
    if (!settings || settings.layoutMode === "unified") return { x: 0.5, y: 0.5 };
    var cells = layout(settings).cells;
    for (var i = 0; i < cells.length; i++) if (cells[i].id === zone) return { x: cells[i].x, y: cells[i].y };
    return { x: 0.5, y: 0.5 };
  }

  function wavePos(dir, p) {
    switch (dir) {
      case "lr": return p.x;          // 좌 → 우
      case "rl": return 1 - p.x;      // 우 → 좌
      case "bf": case "reverse": return 1 - p.y; // 뒤 → 앞 (객석→무대)
      default: return p.y;            // fb / forward: 앞 → 뒤 (무대→객석)
    }
  }

  // colorAt(state, zone, nowMs, settings, seed)
  function colorAt(st, zone, nowMs, settings, seed) {
    if (!st) return "#000000";
    var t = Math.max(0, nowMs - (st.startedAtMs || 0)) / 1000;
    var c1 = hex(st.color), c2 = hex(st.color2);
    var p = position(settings, zone);
    var speed = st.speed || 1;
    seed = seed || 0;
    if (st.effect === "per_zone") {
      var zp = null, progs = st.zonePrograms || {};
      if (settings && settings.layoutMode === "unified") {
        // unified: everyone shows the same program (first defined in layout order)
        var order = ["A", "B", "C", "D"].concat(layout(settings).cells.map(function (c) { return c.id; }));
        for (var oi = 0; oi < order.length && !zp; oi++) zp = progs[order[oi]] || null;
      } else {
        zp = progs[zone] || null;
      }
      if (!zp) return rgb(c1);
      var sub = { effect: zp.effect, color: zp.color, color2: zp.color2 || "#FFFFFF", bpm: zp.bpm || 60, hz: zp.hz || 2, speed: zp.speed || 1, startedAtMs: st.startedAtMs };
      return colorAt(sub, zone, nowMs, settings, seed);
    }
    switch (st.effect) {
      case "blackout": return "#000000";
      case "solid": return rgb(c1);
      case "gradient": {
        var k = 0.5 - 0.5 * Math.cos(2 * Math.PI * t * speed / 4);
        return rgb(mix(c1, c2, k));
      }
      case "pulse": {
        var bpm = st.bpm || 60;
        var b = 0.15 + 0.85 * (0.5 - 0.5 * Math.cos(2 * Math.PI * t * bpm / 60));
        return rgb(scale(c1, b));
      }
      case "strobe": {
        var hz = Math.min(st.hz || 2, MAX_HZ); // client-side safety cap
        return frac(t * hz) < 0.5 ? rgb(c1) : "#000000";
      }
      case "zones": {
        if (settings && settings.layoutMode === "unified") return rgb(c1);
        var zc = st.zoneColors || {};
        return rgb(hex(zc[zone] || st.color));
      }
      case "wave": {
        var ph = frac(t * speed / 2 - wavePos(st.direction, p) * 0.85);
        var inten = Math.pow(0.5 + 0.5 * Math.cos(2 * Math.PI * ph), 3);
        return rgb(mix(c2, c1, inten));
      }
      case "ripple": {
        var sc = layout(settings).stageCenter || { x: 0.5, y: 0 };
        var d = Math.sqrt((p.x - sc.x) * (p.x - sc.x) + (p.y - sc.y) * (p.y - sc.y)) / 1.12; // from stage center
        var rp = frac(t * speed / 2.5 - d * 1.2);
        var ri = Math.pow(0.5 + 0.5 * Math.cos(2 * Math.PI * rp), 3);
        return rgb(mix(c2, c1, ri));
      }
      case "rainbow": {
        var off = st.spread === "all" ? 0 : wavePos(st.direction, p) * 0.6;
        return hsl((frac(t * speed / 6 - off)) * 360, 0.95, 0.55);
      }
      case "twinkle": {
        // each phone (seed) twinkles with its own phase; simulator seats use seat seeds
        var period = 1.6 / speed;
        var phs = frac(t / period + hash(seed + 1));
        var amp = hash(seed * 7 + Math.floor(t / period + hash(seed + 1)) + 3);
        var spark = Math.pow(Math.max(0, 1 - Math.abs(phs - 0.5) * 6), 2) * (0.4 + 0.6 * amp);
        return rgb(mix(scale(c1, 0.85), c2, clamp01(spark)));
      }
      default: return rgb(c1);
    }
  }

  var EFFECT_KO = { solid: "단색", gradient: "그라데이션", pulse: "펄스", strobe: "스트로브", zones: "구역별 색상", wave: "웨이브", ripple: "무대 파동", rainbow: "무지개 파도", twinkle: "별빛 반짝임", blackout: "암전", per_zone: "구역별 독립 연출" };

  function Clock() { this.offset = 0; this.best = Infinity; this.samples = 0; }
  Clock.prototype.onPong = function (sentAt, serverTimeMs, recvAt) {
    var rtt = recvAt - sentAt;
    var off = serverTimeMs + rtt / 2 - recvAt;
    if (this.samples < 5 || rtt <= this.best) { this.offset = off; this.best = rtt; }
    else { this.offset = this.offset * 0.8 + off * 0.2; }
    this.samples++;
  };
  Clock.prototype.now = function () { return Date.now() + this.offset; };

  function wsURL() { return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"; }

  // Renders the stage + zone blocks at their floor-plan coordinates.
  // Returns map zoneId -> cell element.
  function place(el, r) {
    el.style.left = r.x + "%"; el.style.top = r.y + "%";
    el.style.width = r.w + "%"; el.style.height = r.h + "%";
  }
  function renderMap(container, settings, opts) {
    opts = opts || {};
    var L = layout(settings);
    container.textContent = "";
    var map = {};
    if (L.plan) {
      container.classList.add("fp");
      var canvas = document.createElement("div");
      canvas.className = "fp-canvas";
      var stage = document.createElement("div");
      stage.className = "fp-stage";
      stage.dataset.stage = "1";
      stage.textContent = opts.stageLabel && L.stage.label === "무대 / STAGE" ? opts.stageLabel : (L.stage.label || "무대");
      place(stage, L.stage);
      canvas.appendChild(stage);
      L.cells.forEach(function (c) {
        var el = document.createElement(opts.pick ? "button" : "div");
        if (opts.pick) el.type = "button";
        el.className = "zone-cell fp-zone";
        el.dataset.zone = c.id;
        place(el, c.rect);
        var name = document.createElement("span"); name.className = "zc-name"; name.textContent = c.label;
        el.appendChild(name);
        var idt = document.createElement("span"); idt.className = "zc-sub"; idt.textContent = c.id;
        el.appendChild(idt);
        if (opts.counts) { var cnt = document.createElement("span"); cnt.className = "zc-count"; cnt.textContent = "0"; el.appendChild(cnt); }
        if (opts.pick) el.setAttribute("aria-label", c.label + " 구역 선택");
        canvas.appendChild(el);
        map[c.id] = el;
      });
      container.appendChild(canvas);
      map.__canvas = canvas;
      return map;
    }
    container.classList.remove("fp");
    container.style.setProperty("--cols", String(L.cols));
    var stage2 = document.createElement("div");
    stage2.className = "stage-bar";
    stage2.textContent = opts.stageLabel || "무대 / STAGE";
    container.appendChild(stage2);
    var grid = document.createElement("div");
    grid.className = "zone-grid" + (opts.pick ? " pickable" : "");
    grid.style.gridTemplateColumns = "repeat(" + L.cols + ", 1fr)";
    L.cells.forEach(function (c) {
      var el = document.createElement(opts.pick ? "button" : "div");
      if (opts.pick) el.type = "button";
      el.className = "zone-cell";
      el.dataset.zone = c.id;
      var name = document.createElement("span"); name.className = "zc-name"; name.textContent = c.label;
      el.appendChild(name);
      if (c.sub) { var sub = document.createElement("span"); sub.className = "zc-sub"; sub.textContent = c.sub; el.appendChild(sub); }
      if (opts.counts) { var cnt = document.createElement("span"); cnt.className = "zc-count"; cnt.textContent = "0"; el.appendChild(cnt); }
      if (opts.pick) el.setAttribute("aria-label", c.label + (c.sub ? " " + c.sub : "") + " 구역 선택");
      grid.appendChild(el);
      map[c.id] = el;
    });
    container.appendChild(grid);
    var back = document.createElement("div"); back.className = "back-label"; back.textContent = "객석 뒤쪽";
    container.appendChild(back);
    return map;
  }

  g.CL = { colorAt: colorAt, Clock: Clock, wsURL: wsURL, EFFECT_KO: EFFECT_KO, layout: layout, zoneValid: zoneValid, canonicalZone, zoneLabel: zoneLabel, renderMap: renderMap, floorPlan: floorPlan, MAX_HZ: MAX_HZ };
})(window);
