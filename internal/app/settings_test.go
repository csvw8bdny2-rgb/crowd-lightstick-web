package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func doJSON(method, url, token, body string) (int, string) {
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, _ := http.NewRequest(method, url, rd)
	if token != "" {
		req.Header.Set("X-Operator-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func createRoomWith(t *testing.T, ts *httptest.Server, body string) created {
	t.Helper()
	st, b := doJSON("POST", ts.URL+"/api/rooms", "", body)
	if st != 201 {
		t.Fatalf("create %d %s", st, b)
	}
	var c created
	json.Unmarshal([]byte(b), &c)
	return c
}

func TestRoomSettingsCreateAndUpdate(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoomWith(t, ts, `{"title":"가을 콘서트","layoutMode":"unified","layoutPreset":"zones6","qrStrategy":"per_zone"}`)
	st, b := doJSON("GET", ts.URL+"/api/rooms/"+c.Code, "", "")
	if st != 200 || !strings.Contains(b, "가을 콘서트") || !strings.Contains(b, `"layoutMode":"unified"`) || !strings.Contains(b, "A1") {
		t.Fatalf("info %d %s", st, b)
	}
	if strings.Contains(b, c.OperatorToken) {
		t.Fatal("token leaked in public info")
	}
	// default settings
	d := createRoom(t, ts)
	_, b = doJSON("GET", ts.URL+"/api/rooms/"+d.Code, "", "")
	if !strings.Contains(b, "라이트쇼 테스트 행사") || !strings.Contains(b, `"allowZoneSwitch":true`) {
		t.Fatalf("defaults %s", b)
	}
	// invalid create settings
	for _, bad := range []string{`{"layoutMode":"x"}`, `{"layoutPreset":"zones9"}`, `{"qrStrategy":"many"}`, `{"title":""}`, `{"title":"` + strings.Repeat("가", 41) + `"}`, `{"bogus":1}`} {
		if st, _ := doJSON("POST", ts.URL+"/api/rooms", "", bad); st != 400 {
			t.Errorf("create %s: %d", bad, st)
		}
	}
	// update requires operator token
	url := ts.URL + "/api/rooms/" + c.Code + "/settings"
	if st, _ := doJSON("POST", url, "", `{"qrStrategy":"single"}`); st != 401 {
		t.Fatalf("settings no token %d", st)
	}
	if st, _ := doJSON("POST", url, "nope", `{"qrStrategy":"single"}`); st != 401 {
		t.Fatalf("settings wrong token %d", st)
	}
	st, b = doJSON("POST", url, c.OperatorToken, `{"qrStrategy":"single","allowZoneSwitch":false,"autoHideHud":false,"layoutMode":"floorplan"}`)
	if st != 200 || !strings.Contains(b, `"allowZoneSwitch":false`) || !strings.Contains(b, `"autoHideHud":false`) || !strings.Contains(b, `"showStandbyGuide":true`) {
		t.Fatalf("settings update %d %s", st, b)
	}
	if st, _ := doJSON("POST", url, c.OperatorToken, `{"layoutPreset":"bad"}`); st != 400 {
		t.Fatalf("bad preset accepted")
	}
}

func TestSettingsBroadcastAndZonePolicy(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoomWith(t, ts, `{"layoutPreset":"zones6"}`)
	aud, _ := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "A1"})
	defer aud.Close()
	if _, err := readUntil(aud, "settings", 2*time.Second); err != nil {
		t.Fatalf("audience settings: %v", err)
	}
	// zone not in this layout rejected
	bad, _ := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "D"})
	if _, _, err := bad.ReadMessage(); !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Fatalf("zone D accepted in zones6: %v", err)
	}
	bad.Close()
	op, _ := dial(t, ts, map[string]any{"type": "hello", "role": "operator", "room": c.Code, "token": c.OperatorToken})
	defer op.Close()
	// audience cannot change settings
	aud.WriteJSON(map[string]any{"type": "settings", "settings": map[string]any{"title": "hack"}})
	if f, err := readUntil(aud, "error", 2*time.Second); err != nil || !strings.Contains(f.Message, "운영자") {
		t.Fatalf("audience settings change: %v %+v", err, f)
	}
	op.WriteJSON(map[string]any{"type": "settings", "settings": map[string]any{"allowZoneSwitch": false, "layoutPreset": "grid"}})
	if _, err := readUntil(aud, "settings", 2*time.Second); err != nil {
		t.Fatalf("settings broadcast: %v", err)
	}
	aud.WriteJSON(map[string]any{"type": "zone", "zone": "R2C3"})
	if f, err := readUntil(aud, "error", 2*time.Second); err != nil || !strings.Contains(f.Message, "허용하지") {
		t.Fatalf("zone switch policy: %v %+v", err, f)
	}
}

func TestQRZoneValidation(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts) // zones4
	for _, tc := range []struct {
		q    string
		want int
	}{{"", 200}, {"?zone=A", 200}, {"?zone=d", 200}, {"?zone=A1", 400}, {"?zone=R1C1", 400}, {"?zone=%3Cscript%3E", 400}} {
		resp, err := http.Get(ts.URL + "/api/rooms/" + c.Code + "/qr.svg" + tc.q)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("qr %s: %d want %d", tc.q, resp.StatusCode, tc.want)
		}
		if tc.want == 200 && !strings.HasPrefix(string(b), "<svg") {
			t.Errorf("qr %s not svg", tc.q)
		}
	}
	g := createRoomWith(t, ts, `{"layoutPreset":"grid"}`)
	if st, _ := doJSON("GET", ts.URL+"/api/rooms/"+g.Code+"/qr.svg?zone=R4C4", "", ""); st != 200 {
		t.Errorf("grid zone qr %d", st)
	}
	if st, _ := doJSON("GET", ts.URL+"/print/"+c.Code, "", ""); st != 200 {
		t.Errorf("print page %d", st)
	}
	if st, _ := doJSON("GET", ts.URL+"/join/"+c.Code+"?zone=A", "", ""); st != 200 {
		t.Errorf("join with zone %d", st)
	}
}

func TestNewEffectsValidation(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoomWith(t, ts, `{"layoutPreset":"grid"}`)
	ok := []string{
		`{"effect":"ripple","color":"#00E5FF","color2":"#05051A","speed":1.5}`,
		`{"effect":"rainbow","spread":"all","direction":"lr"}`,
		`{"effect":"rainbow","spread":"zones","direction":"bf"}`,
		`{"effect":"twinkle","color":"#1B2A6B","color2":"#FFFFFF"}`,
		`{"effect":"wave","direction":"lr"}`,
		`{"effect":"wave","direction":"rl"}`,
		`{"effect":"wave","direction":"fb"}`,
		`{"effect":"wave","direction":"bf"}`,
		`{"effect":"zones","zoneColors":{"R1C1":"#FF0000","R4C4":"#00FF00"}}`,
	}
	for _, b := range ok {
		if st, body := postCmd(ts, c.Code, c.OperatorToken, b); st != 200 {
			t.Errorf("%s: %d %s", b, st, body)
		}
	}
	bad := []string{
		`{"effect":"rainbow","spread":"diagonal"}`,
		`{"effect":"wave","direction":"up"}`,
		`{"effect":"ripple","speed":0}`,
		`{"effect":"twinkle","color2":"white"}`,
		`{"effect":"zones","zoneColors":{"Z9":"#FFFFFF"}}`,
		`{"effect":"strobe","hz":3.01}`,
	}
	for _, b := range bad {
		if st, _ := postCmd(ts, c.Code, c.OperatorToken, b); st != 400 {
			t.Errorf("%s accepted", b)
		}
	}
	_, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/auth", c.OperatorToken, "")
	for _, name := range []string{"오프닝 별빛", "무대 파동", "떼창 골드", "무지개 웨이브", "앵콜 펄스", "암전"} {
		if !strings.Contains(b, name) {
			t.Errorf("missing demo cue %s", name)
		}
	}
}

func TestLayoutZones(t *testing.T) {
	if len(ZonesFor("zones4")) != 4 || len(ZonesFor("zones6")) != 6 || len(ZonesFor("grid")) != 16 {
		t.Fatal("zone counts")
	}
	if !zoneInLayout(Settings{LayoutPreset: "grid"}, "R4C4") || zoneInLayout(Settings{LayoutPreset: "zones4"}, "R1C1") {
		t.Fatal("zoneInLayout")
	}
}
