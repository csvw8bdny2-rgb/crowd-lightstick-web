package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

const customPlanJSON = `{"layoutPreset":"custom","floorPlan":{"stage":{"label":"돌출 무대","x":40,"y":2,"w":20,"h":70},"zones":[{"id":"VIP","label":"VIP석","x":2,"y":18,"w":36,"h":26},{"id":"FLOOR_L","label":"1층 좌측","x":62,"y":18,"w":36,"h":26},{"id":"STAND","label":"스탠딩","x":2,"y":50,"w":96,"h":46}]}}`

func getRaw(url string) (int, string) {
	resp, err := http.Get(url)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestCustomFloorPlanCreateAndLiveUpdate(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	st, b := getRaw(ts.URL + "/api/rooms/" + c.Code)
	if st != 200 || !strings.Contains(b, `"floorPlan"`) || !strings.Contains(b, `"id":"A"`) {
		t.Fatalf("default floorPlan missing: %d %s", st, b)
	}
	resp, err := http.Post(ts.URL+"/api/rooms", "application/json", strings.NewReader(customPlanJSON))
	if err != nil || resp.StatusCode != 201 {
		t.Fatalf("custom create: %v", err)
	}
	var cc created
	json.NewDecoder(resp.Body).Decode(&cc)
	resp.Body.Close()
	st, b = getRaw(ts.URL + "/api/rooms/" + cc.Code)
	for _, want := range []string{`"layoutPreset":"custom"`, "VIP석", `"id":"FLOOR_L"`, "스탠딩", "돌출 무대", `"x":40`} {
		if !strings.Contains(b, want) {
			t.Errorf("custom room missing %s: %s", want, b)
		}
	}

	aud, err := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "A"})
	if err != nil {
		t.Fatal(err)
	}
	defer aud.Close()
	if st, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/settings", c.OperatorToken, customPlanJSON); st != 200 {
		t.Fatalf("update custom %d %s", st, b)
	}
	deadline := time.Now().Add(3 * time.Second)
	got := false
	for time.Now().Before(deadline) && !got {
		aud.SetReadDeadline(deadline)
		_, raw, err := aud.ReadMessage()
		if err != nil {
			break
		}
		if strings.Contains(string(raw), `"type":"settings"`) && strings.Contains(string(raw), "VIP석") && strings.Contains(string(raw), "FLOOR_L") && strings.Contains(string(raw), "돌출 무대") {
			got = true
		}
	}
	if !got {
		t.Errorf("audience did not receive updated custom floorPlan")
	}
	a2, err := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "vip"})
	if err != nil {
		t.Fatal(err)
	}
	defer a2.Close()
	if st, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/settings", c.OperatorToken, `{"layoutPreset":"6zone"}`); st != 200 || !strings.Contains(b, `"id":"A1"`) {
		t.Errorf("alias 6zone: %d %s", st, b)
	}
	if st, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/settings", c.OperatorToken, `{"layoutPreset":"thrust"}`); st != 200 || !strings.Contains(b, `"BACK"`) {
		t.Errorf("thrust: %d %s", st, b)
	}
}

func TestCustomFloorPlanRejectsInvalid(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	url := ts.URL + "/api/rooms/" + c.Code + "/settings"
	mk := func(zones string) string {
		return `{"layoutPreset":"custom","floorPlan":{"stage":{"label":"무대","x":10,"y":2,"w":80,"h":12},"zones":[` + zones + `]}}`
	}
	var many []string
	for i := 0; i < 33; i++ {
		many = append(many, fmt.Sprintf(`{"id":"Z%d","label":"구역","x":0,"y":0,"w":10,"h":10}`, i))
	}
	bad := map[string]string{
		"zero zones":  mk(""),
		"33 zones":    mk(strings.Join(many, ",")),
		"duplicate":   mk(`{"id":"VIP","label":"가","x":0,"y":0,"w":10,"h":10},{"id":"VIP","label":"나","x":20,"y":0,"w":10,"h":10}`),
		"bad chars":   mk(`{"id":"V IP!","label":"가","x":0,"y":0,"w":10,"h":10}`),
		"korean id":   mk(`{"id":"구역","label":"가","x":0,"y":0,"w":10,"h":10}`),
		"long id":     mk(`{"id":"ABCDEFGHIJKLM","label":"가","x":0,"y":0,"w":10,"h":10}`),
		"x overflow":  mk(`{"id":"A","label":"가","x":80,"y":0,"w":30,"h":10}`),
		"y overflow":  mk(`{"id":"A","label":"가","x":0,"y":95,"w":10,"h":10}`),
		"too small":   mk(`{"id":"A","label":"가","x":0,"y":0,"w":3,"h":10}`),
		"negative":    mk(`{"id":"A","label":"가","x":-1,"y":0,"w":10,"h":10}`),
		"empty label": mk(`{"id":"A","label":" ","x":0,"y":0,"w":10,"h":10}`),
		"long label":  mk(`{"id":"A","label":"가나다라마바사아자차카타파하가나다라마바사","x":0,"y":0,"w":10,"h":10}`),
	}
	for name, body := range bad {
		if st, b := doJSON("POST", url, c.OperatorToken, body); st != 400 {
			t.Errorf("%s accepted: %d %s", name, st, b)
		}
	}
	if st, _ := doJSON("POST", url, "", customPlanJSON); st != 401 {
		t.Errorf("custom update without token: %d", st)
	}
	_, b := getRaw(ts.URL + "/api/rooms/" + c.Code)
	if !strings.Contains(b, `"layoutPreset":"zones4"`) {
		t.Errorf("layout changed by invalid updates: %s", b)
	}
	if st, b := doJSON("POST", url, c.OperatorToken, mk(strings.Join(many[:32], ","))); st != 200 {
		t.Errorf("32 zones rejected: %d %s", st, b)
	}
}

func TestCustomZoneQRAndPerZone(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	if st, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/settings", c.OperatorToken, customPlanJSON); st != 200 {
		t.Fatalf("setup %d %s", st, b)
	}
	for _, z := range []string{"VIP", "FLOOR_L", "STAND"} {
		if st, b := getRaw(ts.URL + "/api/rooms/" + c.Code + "/qr.svg?zone=" + z); st != 200 || !strings.Contains(b, "<svg") {
			t.Errorf("qr %s: %d", z, st)
		}
	}
	if st, _ := getRaw(ts.URL + "/api/rooms/" + c.Code + "/qr.svg?zone=A"); st != 404 && st != 400 {
		t.Errorf("qr for zone not in custom layout: %d", st)
	}
	if st, _ := getRaw(ts.URL + "/print/" + c.Code); st != 200 {
		t.Errorf("print page: %d", st)
	}
	ok := `{"effect":"per_zone","zonePrograms":{"VIP":{"effect":"solid","color":"#FF2D55"},"FLOOR_L":{"effect":"pulse","color":"#0A84FF","bpm":120}}}`
	if st, b := postCmd(ts, c.Code, c.OperatorToken, ok); st != 200 || !strings.Contains(b, `"VIP"`) {
		t.Errorf("custom per_zone: %d %s", st, b)
	}
	if st, b := postCmd(ts, c.Code, c.OperatorToken, `{"effect":"per_zone","zonePrograms":{"A":{"effect":"solid","color":"#FFFFFF"}}}`); st != 400 {
		t.Errorf("per_zone zone outside custom layout accepted: %d %s", st, b)
	}
	if st, b := postCmd(ts, c.Code, c.OperatorToken, `{"effect":"wave","color":"#FFFFFF","color2":"#000000","direction":"lr"}`); st != 200 {
		t.Errorf("wave: %d %s", st, b)
	}
}
