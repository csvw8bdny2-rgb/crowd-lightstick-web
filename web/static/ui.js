/* Lightkey-style UI chrome: welcome templates, drawer, dock, contextual inspector.
   Pure presentation; all show logic stays in app.js / timeline.js / editor.js. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };

  // ---- welcome template cards -> hidden radios read by app.js ----
  var grid = $("tplGrid");
  if (grid) grid.addEventListener("click", function (e) {
    var b = e.target.closest(".tpl"); if (!b) return;
    grid.querySelectorAll(".tpl").forEach(function (t) { var on = t === b; t.classList.toggle("on", on); t.setAttribute("aria-checked", on ? "true" : "false"); });
    var m = document.querySelector('input[name="newMode"][value="' + b.dataset.mode + '"]'); if (m) m.checked = true;
    var p = document.querySelector('input[name="newPreset"][value="' + b.dataset.preset + '"]'); if (p) p.checked = true;
  });
  var rj = $("btnShowRejoin");
  if (rj) rj.addEventListener("click", function () {
    var f = $("rejoinForm"); f.classList.toggle("hidden");
    if (!f.classList.contains("hidden")) $("rejoinCode").focus();
  });

  // ---- top bar state mirrors panel visibility ----
  var panel = $("panel");
  function syncShow() {
    var live = panel && !panel.classList.contains("hidden");
    document.body.classList.toggle("in-show", !!live);
    if (!live) closeDrawer();
  }
  if (panel) { new MutationObserver(syncShow).observe(panel, { attributes: true, attributeFilter: ["class"] }); syncShow(); }

  // mirror room code into drawer heading
  var rc = $("roomCode"), rcd = $("roomCodeDrawer");
  if (rc && rcd) { new MutationObserver(function () { rcd.textContent = rc.textContent; }).observe(rc, { childList: true, characterData: true, subtree: true }); rcd.textContent = rc.textContent; }

  // ---- drawer ----
  function openDrawer() { $("roomDrawer").classList.remove("hidden"); $("drawerScrim").classList.remove("hidden"); document.body.classList.add("drawer-open"); }
  function closeDrawer() { var d = $("roomDrawer"); if (d) d.classList.add("hidden"); var s = $("drawerScrim"); if (s) s.classList.add("hidden"); document.body.classList.remove("drawer-open"); }
  if ($("btnRoomDrawer")) $("btnRoomDrawer").addEventListener("click", openDrawer);
  if ($("btnDrawerClose")) $("btnDrawerClose").addEventListener("click", closeDrawer);
  if ($("drawerScrim")) $("drawerScrim").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && document.body.classList.contains("drawer-open")) closeDrawer(); });
  var leave = $("btnLeave"); if (leave) leave.addEventListener("click", closeDrawer);

  // ---- bottom dock ----
  var dock = $("dock"), dt = $("btnDockToggle");
  if (dt) dt.addEventListener("click", function () {
    var collapsed = dock.classList.toggle("collapsed");
    dt.setAttribute("aria-expanded", collapsed ? "false" : "true");
    setTimeout(function () { window.dispatchEvent(new Event("resize")); }, 60);
  });

  // ---- contextual inspector ----
  var insp = $("inspector");
  var NAMES = { solid: "단색", gradient: "그라데이션", pulse: "펄스", wave: "웨이브", ripple: "파동", rainbow: "무지개", twinkle: "별빛", zones: "구역색", per_zone: "구역별 독립", strobe: "스트로브" };
  var PRIMARY = { solid: "solidColor", gradient: "gradA", pulse: "pulseColor", wave: "waveColor", ripple: "rippleColor", twinkle: "twinkleBase", strobe: "strobeColor", per_zone: "pzColor" };
  function setFx(fx) {
    if (!insp || !NAMES[fx]) return;
    insp.dataset.fx = fx;
    insp.querySelectorAll("#fxPills button").forEach(function (b) { b.classList.toggle("on", b.dataset.fx === fx); });
    $("fxName").textContent = NAMES[fx];
  }
  if (insp) insp.querySelector("#fxPills").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-fx]"); if (b) setFx(b.dataset.fx);
  });

  // color swatches: solid keeps its original "apply solid" behavior; for other
  // effects a swatch sets that effect's primary color.
  var presets = $("solidPresets");
  if (presets) presets.addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b || !insp) return;
    var fx = insp.dataset.fx;
    if (fx === "solid" || !PRIMARY[fx]) return;
    var sw = b.querySelector(".swatch"); if (!sw) return;
    e.stopImmediatePropagation();
    var hex = rgbToHex(sw.style.backgroundColor);
    if (hex) $(PRIMARY[fx]).value = hex;
  }, true);
  function rgbToHex(s) {
    if (!s) return "";
    if (s[0] === "#") return s.toLowerCase();
    var m = s.match(/\d+/g); if (!m) return "";
    return "#" + m.slice(0, 3).map(function (n) { var h = parseInt(n, 10).toString(16); return h.length < 2 ? "0" + h : h; }).join("");
  }
  if (presets) presets.querySelectorAll("button").forEach(function (b) { b.title = b.textContent; b.setAttribute("aria-label", b.textContent); });

  // wave direction pills -> hidden select
  var wd = $("waveDirSeg");
  if (wd) wd.addEventListener("click", function (e) {
    var b = e.target.closest("button[data-dir]"); if (!b) return;
    $("waveDir").value = b.dataset.dir;
    wd.querySelectorAll("button").forEach(function (x) { x.classList.toggle("on", x === b); });
  });

  // strobe readout
  var sh = $("strobeHz"), so = $("strobeHzOut");
  if (sh && so) { var upd = function () { so.textContent = (parseFloat(sh.value) || 0).toFixed(1); }; sh.addEventListener("input", upd); upd(); }

  // follow the live effect in the inspector (unless editing zones)
  var lastEffect = "";
  setInterval(function () {
    if (!window.CLAdmin || !panel || panel.classList.contains("hidden")) return;
    var st = CLAdmin.getState(); if (!st || !st.effect) return;
    if (st.effect !== lastEffect) {
      lastEffect = st.effect;
      if (NAMES[st.effect]) setFx(st.effect);
    }
  }, 400);

  // cue tile active ring
  var cues = $("cueList");
  if (cues) cues.addEventListener("click", function (e) {
    var w = e.target.closest(".cue"); if (!w || e.target.closest(".del")) return;
    cues.querySelectorAll(".cue.on").forEach(function (c) { c.classList.remove("on"); });
    w.classList.add("on");
  });
})();
