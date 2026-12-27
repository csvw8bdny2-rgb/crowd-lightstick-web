package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestPerZoneValidation(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	ok := `{"effect":"per_zone","zonePrograms":{"A":{"effect":"pulse","color":"#ff2d55","bpm":120},"B":{"effect":"solid","color":"#0A84FF"},"C":{"effect":"strobe","color":"#FFFFFF","hz":3},"D":{"effect":"twinkle","color":"#1B2A6B","color2":"#FFFFFF","speed":1.5}}}`
	st, b := postCmd(ts, c.Code, c.OperatorToken, ok)
	if st != 200 || !strings.Contains(b, `"effect":"per_zone"`) || !strings.Contains(b, `"#FF2D55"`) {
		t.Fatalf("valid per_zone: %d %s", st, b)
	}
	bad := []string{
		`{"effect":"per_zone","zonePrograms":{"Z8":{"effect":"solid","color":"#FFFFFF"}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"strobe","color":"#FFFFFF","hz":3.5}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"strobe","color":"#FFFFFF","hz":12}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"wave","color":"#FFFFFF"}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"rainbow","color":"#FFFFFF"}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"solid","color":"red"}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"pulse","color":"#FFFFFF","bpm":500}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"twinkle","color":"#FFFFFF","speed":9}}}`,
		`{"effect":"per_zone","zonePrograms":{"A":{"effect":"solid","color":"#FFFFFF","bogus":1}}}`,
	}
	for _, body := range bad {
		if st, b := postCmd(ts, c.Code, c.OperatorToken, body); st != 400 {
			t.Errorf("accepted invalid per_zone %s: %d %s", body, st, b)
		}
	}
	if st, _ := postCmd(ts, c.Code, "", ok); st != 401 {
		t.Errorf("per_zone without token: %d", st)
	}
	// grid zones accepted once the room uses the grid layout
	if st, b := doJSON("POST", ts.URL+"/api/rooms/"+c.Code+"/settings", c.OperatorToken, `{"layoutPreset":"grid4x4"}`); st != 200 {
		t.Fatalf("switch grid %d %s", st, b)
	}
	if st, b := postCmd(ts, c.Code, c.OperatorToken, `{"effect":"per_zone","zonePrograms":{"R4C4":{"effect":"blackout"}}}`); st != 200 || !strings.Contains(b, `"R4C4"`) {
		t.Errorf("grid zone program: %d %s", st, b)
	}
}

func TestPerZoneBroadcastSync(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	phones := make([]interface{ Close() error }, 0)
	conns := make([]chan frame, 0)
	for _, z := range []string{"A", "B", "C", "D"} {
		conn, err := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": z})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		phones = append(phones, conn)
		ch := make(chan frame, 8)
		conns = append(conns, ch)
		go func() {
			for {
				var f frame
				if err := conn.ReadJSON(&f); err != nil {
					return
				}
				if f.Type == "state" {
					ch <- f
				}
			}
		}()
	}
	time.Sleep(200 * time.Millisecond)
	body := `{"effect":"per_zone","zonePrograms":{"A":{"effect":"solid","color":"#FF0000"},"B":{"effect":"solid","color":"#00FF00"},"C":{"effect":"pulse","color":"#0000FF","bpm":90},"D":{"effect":"blackout"}}}`
	if st, b := postCmd(ts, c.Code, c.OperatorToken, body); st != 200 {
		t.Fatalf("cmd %d %s", st, b)
	}
	var started []float64
	for i, ch := range conns {
		deadline := time.After(3 * time.Second)
		found := false
		for !found {
			select {
			case f := <-ch:
				var s struct {
					Effect       string                     `json:"effect"`
					StartedAtMs  float64                    `json:"startedAtMs"`
					ZonePrograms map[string]json.RawMessage `json:"zonePrograms"`
				}
				json.Unmarshal(f.State, &s)
				if s.Effect == "per_zone" {
					if len(s.ZonePrograms) < 4 {
						t.Fatalf("phone %d missing programs", i)
					}
					started = append(started, s.StartedAtMs)
					found = true
				}
			case <-deadline:
				t.Fatalf("phone %d did not receive per_zone", i)
			}
		}
	}
	for _, v := range started {
		if v != started[0] {
			t.Fatalf("startedAt differs across phones: %v", started)
		}
	}
	_ = phones
}
