
/* v9 FCP-style workspace management: panel toggles, presets, splitters, persistence. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var KEY = "cl_workspace_v1";
  var panel = $("panel"), dock = $("dock"), ws = document.querySelector(".workspace");
  if (!panel || !dock || !ws) return;
  var st = { inspOpen: true, inspW: 0, tlOpen: false, dockH: 0, preset: "default" };
  try { var j = JSON.parse(localStorage.getItem(KEY) || "null"); if (j && typeof j === "object") { for (var k in st) if (j[k] !== undefined) st[k] = j[k]; } } catch (e) {}
  function save() { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) {} }
  function refresh() { setTimeout(function () { window.dispatchEvent(new Event("resize")); }, 60); }
  function maxDock() { return Math.round(window.innerHeight * 0.68); }
  function clampDock(h) { return Math.round(Math.max(150, Math.min(maxDock(), h))); }
  function clampInsp(w) { return Math.round(Math.max(260, Math.min(520, w))); }

  function setDockOpen(open) {
    var collapsed = dock.classList.contains("collapsed");
    if (collapsed === !open) return;
    dock.classList.toggle("collapsed", !open);
  }
  function apply() {
    document.body.classList.toggle("insp-hidden", !st.inspOpen);
    if (st.inspW) ws.style.setProperty("--insp-w", clampInsp(st.inspW) + "px"); else ws.style.removeProperty("--insp-w");
    dock.classList.toggle("collapsed", !st.tlOpen);
    panel.classList.toggle("tl-collapsed", !st.tlOpen);
    var dt = $("btnDockToggle"); if (dt) dt.setAttribute("aria-expanded", st.tlOpen ? "true" : "false");
    if (st.dockH) { dock.classList.add("sized"); dock.style.setProperty("--dock-h", clampDock(st.dockH) + "px"); }
    else { dock.classList.remove("sized"); dock.style.removeProperty("--dock-h"); }
    var bi = $("btnToggleInspector"), bt = $("btnToggleTimeline");
    if (bi) { bi.classList.toggle("on", !!st.inspOpen); bi.setAttribute("aria-pressed", st.inspOpen ? "true" : "false"); }
    if (bt) { bt.classList.toggle("on", !!st.tlOpen); bt.setAttribute("aria-pressed", st.tlOpen ? "true" : "false"); }
    document.querySelectorAll("#wsPresets button").forEach(function (b) { b.classList.toggle("on", b.dataset.ws === st.preset); });
    refresh();
  }
  function preset(p) {
    st.preset = p;
    if (p === "timeline") { st.inspOpen = true; st.tlOpen = true; st.dockH = Math.round(window.innerHeight * 0.52); }
    else if (p === "live") { st.inspOpen = false; st.tlOpen = false; }
    else { st.inspOpen = true; st.tlOpen = true; st.dockH = 0; }
    apply(); save();
  }
  if ($("btnToggleInspector")) $("btnToggleInspector").addEventListener("click", function () { st.inspOpen = !st.inspOpen; st.preset = "custom"; apply(); save(); });
  if ($("btnToggleTimeline")) $("btnToggleTimeline").addEventListener("click", function () { st.tlOpen = !st.tlOpen; st.preset = "custom"; apply(); save(); });
  document.querySelectorAll("#wsPresets button").forEach(function (b) { b.addEventListener("click", function () { preset(b.dataset.ws); }); });
  // dock's own toggle button stays in sync
  var dt = $("btnDockToggle");
  if (dt) dt.addEventListener("click", function () { setTimeout(function () { st.tlOpen = !dock.classList.contains("collapsed"); panel.classList.toggle("tl-collapsed", !st.tlOpen); st.preset = "custom"; apply(); save(); }, 0); });
  // restore buttons may open the dock programmatically
  new MutationObserver(function () {
    var open = !dock.classList.contains("collapsed");
    if (open !== !!st.tlOpen) { st.tlOpen = open; panel.classList.toggle("tl-collapsed", !open); var bt = $("btnToggleTimeline"); if (bt) { bt.classList.toggle("on", open); bt.setAttribute("aria-pressed", open ? "true" : "false"); } refresh(); }
  }).observe(dock, { attributes: true, attributeFilter: ["class"] });

  // vertical splitter (inspector width)
  var sv = $("splitV");
  if (sv) {
    var dv = null;
    sv.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      var insp = $("inspector");
      dv = { x: e.clientX, w: insp.getBoundingClientRect().width };
      document.body.classList.add("splitting-v");
      try { sv.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    sv.addEventListener("pointermove", function (e) {
      if (!dv) return;
      st.inspW = clampInsp(dv.w - (e.clientX - dv.x));
      ws.style.setProperty("--insp-w", st.inspW + "px");
    });
    function upv() { if (!dv) return; dv = null; document.body.classList.remove("splitting-v"); st.preset = "custom"; save(); refresh(); }
    sv.addEventListener("pointerup", upv); sv.addEventListener("pointercancel", upv);
    sv.addEventListener("dblclick", function () { st.inspW = 0; apply(); save(); });
  }
  // horizontal splitter (timeline dock height)
  var sh = $("dockResize");
  if (sh) {
    var dh = null;
    sh.addEventListener("pointerdown", function (e) {
      if (e.button !== 0 || dock.classList.contains("collapsed")) return;
      dh = { y: e.clientY, h: dock.getBoundingClientRect().height, track: $("tlTrack").getBoundingClientRect().height };
      document.body.classList.add("splitting-h");
      try { sh.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault(); e.stopImmediatePropagation();
    });
    sh.addEventListener("pointermove", function (e) {
      if (!dh) return;
      var delta = dh.y - e.clientY;
      st.dockH = clampDock(dh.h + delta);
      dock.classList.add("sized");
      dock.style.setProperty("--dock-h", st.dockH + "px");
      dock.style.setProperty("--tl-track-h", Math.round(Math.max(70, dh.track + delta)) + "px");
      e.stopImmediatePropagation();
    });
    function uph(e) {
      if (!dh) return; dh = null; document.body.classList.remove("splitting-h"); st.preset = "custom"; save(); refresh();
      if (e) e.stopImmediatePropagation();
    }
    sh.addEventListener("pointerup", uph); sh.addEventListener("pointercancel", uph);
    sh.addEventListener("dblclick", function (e) { st.dockH = 0; dock.style.removeProperty("--tl-track-h"); apply(); save(); e.stopImmediatePropagation(); });
  }
  window.CLWorkspace = { state: function () { return JSON.parse(JSON.stringify(st)); } };
  apply();
})();
