/* global CL, CLAdmin */
// 자유 구획 편집기: drag/resize stage + zones on the venue simulator canvas.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var editing = false, draft = null, sel = null, snapStep = 2, dirty = false;
  var ID_RE = /^[A-Za-z0-9_-]{1,12}$/;

  var PRESETS = {
    zones4: { stage: { label: "무대 / STAGE", x: 10, y: 2, w: 80, h: 12 }, zones: [
      { id: "A", label: "A 앞좌", x: 2, y: 18, w: 47, h: 39 }, { id: "B", label: "B 앞우", x: 51, y: 18, w: 47, h: 39 },
      { id: "C", label: "C 뒤좌", x: 2, y: 59, w: 47, h: 39 }, { id: "D", label: "D 뒤우", x: 51, y: 59, w: 47, h: 39 }] },
    zones6: null, grid: null,
    thrust: { stage: { label: "돌출 무대", x: 40, y: 2, w: 20, h: 70 }, zones: [
      { id: "L1", label: "좌측 앞", x: 2, y: 18, w: 36, h: 26 }, { id: "R1", label: "우측 앞", x: 62, y: 18, w: 36, h: 26 },
      { id: "L2", label: "좌측 뒤", x: 2, y: 46, w: 36, h: 26 }, { id: "R2", label: "우측 뒤", x: 62, y: 46, w: 36, h: 26 },
      { id: "BACK", label: "중앙 뒤", x: 2, y: 74, w: 96, h: 24 }] },
    blank: { stage: { label: "무대", x: 10, y: 2, w: 80, h: 12 }, zones: [
      { id: "Z1", label: "구역 1", x: 10, y: 30, w: 80, h: 50 }] }
  };
  function gridPlan(rows, cols) {
    var fp = { stage: { label: "무대 / STAGE", x: 10, y: 2, w: 80, h: 12 }, zones: [] }, gap = 2;
    var cw = (100 - gap * (cols + 1)) / cols, ch = (98 - 18 - gap * (rows - 1)) / rows;
    for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
      var id = rows === 2 ? ["A", "B"][r] + (c + 1) : "R" + (r + 1) + "C" + (c + 1);
      fp.zones.push({ id: id, label: rows === 2 ? id : (r + 1) + "-" + (c + 1), x: gap + c * (cw + gap), y: 18 + r * (ch + gap), w: cw, h: ch });
    }
    return fp;
  }
  PRESETS.zones6 = gridPlan(2, 3);
  PRESETS.grid = gridPlan(4, 4);
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function presetPlan(name) { return clone(PRESETS[name] || PRESETS.zones4); }
  window.CLEditorPresets = { get: presetPlan };

  function r2(v) { return Math.round(v * 100) / 100; }
  function snap(v) { return snapStep ? Math.round(v / snapStep) * snapStep : v; }
  function clampRect(r) {
    r.w = Math.max(5, Math.min(100, r.w)); r.h = Math.max(5, Math.min(100, r.h));
    r.x = Math.max(0, Math.min(100 - r.w, r.x)); r.y = Math.max(0, Math.min(100 - r.h, r.y));
    r.x = r2(r.x); r.y = r2(r.y); r.w = r2(r.w); r.h = r2(r.h);
  }
  function currentPlan() {
    var s = CLAdmin.getSettings();
    if (s && s.floorPlan && s.floorPlan.zones && s.floorPlan.zones.length) return clone(s.floorPlan);
    return presetPlan("zones4");
  }
  function setMsg(t) { $("edMsg").textContent = t || ""; }

  function findZone(id) { return draft.zones.filter(function (z) { return z.id === id; })[0]; }
  function selectedRect() { if (sel === "__stage") return draft.stage; return sel ? findZone(sel) : null; }

  function place(el, r) { el.style.left = r.x + "%"; el.style.top = r.y + "%"; el.style.width = r.w + "%"; el.style.height = r.h + "%"; }

  function render() {
    var map = $("simMap");
    map.textContent = "";
    map.classList.add("fp", "editing");
    var canvas = document.createElement("div");
    canvas.className = "fp-canvas";
    canvas.id = "edCanvas";
    var st = document.createElement("div");
    st.className = "fp-stage ed-item" + (sel === "__stage" ? " ed-sel" : "");
    st.dataset.stage = "1";
    st.textContent = draft.stage.label || "무대";
    place(st, draft.stage);
    st.appendChild(handle());
    canvas.appendChild(st);
    draft.zones.forEach(function (z) {
      var el = document.createElement("div");
      el.className = "zone-cell fp-zone ed-item" + (sel === z.id ? " ed-sel" : "");
      el.dataset.zone = z.id;
      place(el, z);
      var n = document.createElement("span"); n.className = "zc-name"; n.textContent = z.label; el.appendChild(n);
      var i = document.createElement("span"); i.className = "zc-sub"; i.textContent = z.id; el.appendChild(i);
      el.appendChild(handle());
      canvas.appendChild(el);
    });
    map.appendChild(canvas);
    syncInspector();
  }
  function handle() { var h = document.createElement("span"); h.className = "ed-handle"; h.title = "크기 조절"; return h; }

  function syncInspector() {
    var isStage = sel === "__stage";
    var z = sel && !isStage ? findZone(sel) : null;
    $("edLabel").value = isStage ? (draft.stage.label || "") : (z ? z.label : "");
    $("edId").value = z ? z.id : "";
    $("edId").disabled = !z;
    $("edLabel").disabled = !z && !isStage;
    $("edSelInfo").textContent = isStage ? "무대 선택됨" : (z ? "선택: " + z.label + " (" + z.id + ")" : "구역을 클릭해 선택하세요");
    var r = selectedRect();
    $("edCoords").textContent = r ? "x " + r.x + " · y " + r.y + " · w " + r.w + " · h " + r.h : "";
    $("edCount").textContent = "구역 " + draft.zones.length + "/32" + (dirty ? " · 저장 안 됨" : "");
  }

  function setEditing(on) {
    editing = on;
    document.body.classList.toggle("layout-editing", on);
    $("btnEditToggle").classList.toggle("on", on);
    $("btnEditToggle").textContent = on ? "구획 편집 종료" : "구획 편집";
    $("editorBar").classList.toggle("hidden", !on);
    $("simMap").classList.toggle("editing", on);
    if (on) {
      draft = currentPlan(); dirty = false; sel = draft.zones[0] ? draft.zones[0].id : "__stage";
      $("simUnified").classList.add("hidden");
      $("simMap").classList.remove("hidden");
      render();
      setMsg("구역을 끌어 이동, 오른쪽 아래 손잡이로 크기 조절. 끝나면 '구획 적용'을 누르세요.");
    } else {
      draft = null;
      CLAdmin.rebuildSim();
    }
  }
  $("btnEditToggle").addEventListener("click", function () { setEditing(!editing); });
  $("edCancel").addEventListener("click", function () { setEditing(false); });

  // pointer drag / resize
  var drag = null;
  $("simMap").addEventListener("pointerdown", function (e) {
    if (!editing) return;
    var item = e.target.closest(".ed-item");
    if (!item) { sel = null; render(); return; }
    e.preventDefault();
    var canvas = $("edCanvas").getBoundingClientRect();
    var isStage = item.dataset.stage === "1";
    sel = isStage ? "__stage" : item.dataset.zone;
    var r = selectedRect();
    drag = { resize: !!e.target.closest(".ed-handle"), sx: e.clientX, sy: e.clientY, ox: r.x, oy: r.y, ow: r.w, oh: r.h, cw: canvas.width, ch: canvas.height, el: item };
    try { $("simMap").setPointerCapture(e.pointerId); } catch (err) {}
    document.querySelectorAll("#edCanvas .ed-sel").forEach(function (x) { x.classList.remove("ed-sel"); });
    item.classList.add("ed-sel");
    syncInspector();
  });
  $("simMap").addEventListener("pointermove", function (e) {
    if (!editing || !drag) return;
    var r = selectedRect(); if (!r) return;
    var dx = (e.clientX - drag.sx) / drag.cw * 100, dy = (e.clientY - drag.sy) / drag.ch * 100;
    if (drag.resize) {
      r.w = Math.max(5, Math.min(100 - r.x, snap(drag.ow + dx)));
      r.h = Math.max(5, Math.min(100 - r.y, snap(drag.oh + dy)));
    } else {
      r.x = snap(drag.ox + dx); r.y = snap(drag.oy + dy);
    }
    clampRect(r);
    dirty = true;
    var el = document.querySelector('#edCanvas .ed-sel');
    if (el) place(el, r);
    syncInspector();
  });
  function endDrag() { drag = null; }
  $("simMap").addEventListener("pointerup", endDrag);
  $("simMap").addEventListener("pointercancel", endDrag);

  function freeId(base) {
    var ids = draft.zones.map(function (z) { return z.id; });
    for (var n = 1; n < 100; n++) { var c = base + n; if (ids.indexOf(c) < 0) return c; }
    return "Z" + Date.now() % 100000;
  }
  $("edAdd").addEventListener("click", function () {
    if (draft.zones.length >= 32) { setMsg("구역은 최대 32개입니다."); return; }
    var id = freeId("Z");
    var k = draft.zones.length;
    var z = { id: id, label: "구역 " + (k + 1), x: 4, y: 20, w: 24, h: 20 };
    // prefer a spot that does not overlap existing zones or the stage
    var rects = draft.zones.concat([draft.stage]);
    function overlaps(a, b) { return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; }
    outer: for (var yy = 16; yy <= 80; yy += 4) for (var xx = 0; xx <= 76; xx += 4) {
      var cand = { x: xx, y: yy, w: 24, h: 20 };
      if (!rects.some(function (o) { return overlaps(cand, o); })) { z.x = xx; z.y = yy; break outer; }
    }
    clampRect(z);
    draft.zones.push(z); sel = id; dirty = true; render();
  });
  $("edDup").addEventListener("click", function () {
    var z = sel && sel !== "__stage" ? findZone(sel) : null;
    if (!z) { setMsg("복제할 구역을 선택하세요."); return; }
    if (draft.zones.length >= 32) { setMsg("구역은 최대 32개입니다."); return; }
    var c = clone(z); c.id = freeId("Z"); c.label = (z.label + " 복사").slice(0, 20); c.x += 4; c.y += 4; clampRect(c);
    draft.zones.push(c); sel = c.id; dirty = true; render();
  });
  $("edDel").addEventListener("click", function () {
    if (!sel || sel === "__stage") { setMsg("삭제할 구역을 선택하세요."); return; }
    if (draft.zones.length <= 1) { setMsg("구역은 최소 1개가 필요합니다."); return; }
    draft.zones = draft.zones.filter(function (z) { return z.id !== sel; });
    sel = draft.zones[0].id; dirty = true; render();
  });
  $("edLabel").addEventListener("input", function () {
    var v = $("edLabel").value;
    if (sel === "__stage") draft.stage.label = v;
    else { var z = findZone(sel); if (z) z.label = v; }
    dirty = true;
    var el = document.querySelector("#edCanvas .ed-sel");
    if (el) { var n = el.querySelector(".zc-name"); if (n) n.textContent = v; else if (el.dataset.stage) { var h = el.querySelector(".ed-handle"); el.textContent = v; if (h) el.appendChild(h); } }
    $("edCount").textContent = "구역 " + draft.zones.length + "/32 · 저장 안 됨";
  });
  $("edId").addEventListener("change", function () {
    var z = sel && sel !== "__stage" ? findZone(sel) : null; if (!z) return;
    var v = $("edId").value.trim();
    if (!ID_RE.test(v)) { setMsg("구역 코드는 영문·숫자·_- 1~12자여야 합니다."); $("edId").value = z.id; return; }
    if (draft.zones.some(function (o) { return o !== z && o.id === v; })) { setMsg("구역 코드가 중복되었습니다."); $("edId").value = z.id; return; }
    z.id = v; sel = v; dirty = true; setMsg(""); render();
  });
  $("edSnap").addEventListener("change", function () { snapStep = parseFloat($("edSnap").value) || 0; });
  document.querySelectorAll("[data-stage-preset]").forEach(function (b) {
    b.addEventListener("click", function () {
      var p = b.dataset.stagePreset;
      if (p === "top") draft.stage = { label: "무대 / STAGE", x: 10, y: 2, w: 80, h: 12 };
      else if (p === "center") draft.stage = { label: "중앙 무대", x: 35, y: 38, w: 30, h: 24 };
      else draft.stage = { label: "돌출 무대", x: 40, y: 2, w: 20, h: 70 };
      sel = "__stage"; dirty = true; render();
    });
  });
  $("edTemplate").addEventListener("change", function () {
    var v = $("edTemplate").value; if (!v) return;
    draft = presetPlan(v); sel = draft.zones[0].id; dirty = true; render();
    $("edTemplate").value = "";
  });

  function validateDraft() {
    if (!draft.zones.length || draft.zones.length > 32) return "구역은 1~32개여야 합니다.";
    var seen = {};
    for (var i = 0; i < draft.zones.length; i++) {
      var z = draft.zones[i];
      z.label = (z.label || "").trim();
      if (!ID_RE.test(z.id)) return "구역 코드가 올바르지 않습니다: " + z.id;
      if (seen[z.id]) return "구역 코드가 중복되었습니다: " + z.id;
      seen[z.id] = true;
      if (!z.label || Array.from(z.label).length > 20) return "구역 이름은 1~20자여야 합니다: " + z.id;
    }
    draft.stage.label = (draft.stage.label || "").trim() || "무대";
    return "";
  }
  $("edApply").addEventListener("click", function () {
    var err = validateDraft(); if (err) { setMsg(err); return; }
    CLAdmin.sendSettings({ layoutPreset: "custom", floorPlan: clone(draft) });
    dirty = false; setMsg("구획을 적용했습니다. QR·인쇄·관객 화면에 반영됩니다.");
    if (window.CLTimeline && CLTimeline.markChanged) setTimeout(function () { CLTimeline.markChanged(); }, 800);
    syncInspector();
  });
  $("edExport").addEventListener("click", function () {
    var st = CLAdmin.getSettings() || {};
    var blob = new Blob([JSON.stringify({ format: "crowd-lightstick-plan", version: 1, eventTitle: st.title || "", floorPlan: draft }, null, 2)], { type: "application/octet-stream" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob); var t = String(((CLAdmin.getSettings() || {}).title) || "라이트쇼").replace(/[\\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 60) || "라이트쇼";
    a.download = t + "-layout.lplan";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  });
  $("edImport").addEventListener("click", function () { $("edFile").click(); });
  $("edFile").addEventListener("change", function () {
    var f = $("edFile").files[0]; if (!f) return;
    f.text().then(function (t) {
      var j = JSON.parse(t);
      var fp = j.floorPlan || j.customLayout || j;
      if (!fp || !fp.stage || !Array.isArray(fp.zones)) throw new Error("형식");
      draft = clone(fp); sel = draft.zones[0] ? draft.zones[0].id : "__stage"; dirty = true; render();
      setMsg("배치도를 불러왔습니다. '구획 적용'을 눌러 반영하세요.");
    }).catch(function () { setMsg("배치도 파일을 읽을 수 없습니다. .lplan 파일인지 확인하세요."); });
    $("edFile").value = "";
  });

  window.CLEditor = {
    isEditing: function () { return editing; },
    // called by app.js when settings arrive; keep unsaved draft
    onSettings: function () { if (editing && !dirty) { draft = currentPlan(); if (sel !== "__stage" && !findZone(sel)) sel = draft.zones[0].id; render(); } },
    startIfRequested: function () {
      var want = false;
      try { want = sessionStorage.getItem("cl_edit_on_start") === "1"; sessionStorage.removeItem("cl_edit_on_start"); } catch (e) {}
      if (want && !editing) setEditing(true);
    }
  };
})();
