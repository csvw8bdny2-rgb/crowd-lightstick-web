/* global CL */
(function () {
  "use strict";
  var m = location.pathname.match(/^\/print\/([^\/]+)\/?$/);
  var code = m ? decodeURIComponent(m[1]).toUpperCase() : "";
  var cards = document.getElementById("cards");
  document.getElementById("printCode").textContent = code;
  document.getElementById("btnPrint").addEventListener("click", function () { window.print(); });
  function card(title, src, url) {
    var d = document.createElement("div"); d.className = "qr-card";
    var h = document.createElement("h2"); h.textContent = title;
    var img = document.createElement("img"); img.src = src; img.alt = title + " QR";
    var p = document.createElement("p"); p.textContent = url;
    var c = document.createElement("p"); c.textContent = "방 코드 " + code;
    d.appendChild(h); d.appendChild(img); d.appendChild(c); d.appendChild(p);
    cards.appendChild(d);
  }
  fetch("/api/rooms/" + encodeURIComponent(code)).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); }).then(function (res) {
    if (!res.ok || !res.j.exists) { document.getElementById("printMsg").textContent = "방을 찾을 수 없습니다."; return; }
    var s = res.j.settings;
    document.getElementById("printTitle").textContent = s.title + " · QR 카드";
    card("공통 참여 QR", "/api/rooms/" + code + "/qr.svg", location.origin + "/join/" + code);
    if (s.layoutMode === "floorplan") {
      CL.layout(s).cells.forEach(function (c) {
        card(c.label + (c.sub ? " (" + c.sub + ")" : "") + " 구역 (" + c.id + ") 전용 QR", "/api/rooms/" + code + "/qr.svg?zone=" + encodeURIComponent(c.id), location.origin + "/join/" + code + "?zone=" + encodeURIComponent(c.id));
      });
    }
  }).catch(function () { document.getElementById("printMsg").textContent = "서버에 연결할 수 없습니다."; });
})();
