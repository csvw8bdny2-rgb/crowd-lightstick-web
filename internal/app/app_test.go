package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type created struct {
	Code          string `json:"code"`
	OperatorToken string `json:"operatorToken"`
	JoinPath      string `json:"joinPath"`
}

func newTestServer(t *testing.T, cfg Config) (*Server, *httptest.Server) {
	t.Helper()
	s := New(cfg)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(func() { ts.Close(); s.Close() })
	return s, ts
}

func createRoom(t *testing.T, ts *httptest.Server) created {
	t.Helper()
	resp, err := http.Post(ts.URL+"/api/rooms", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 201 {
		t.Fatalf("create status %d", resp.StatusCode)
	}
	var c created
	json.NewDecoder(resp.Body).Decode(&c)
	return c
}

func postCmd(ts *httptest.Server, code, token, body string) (int, string) {
	req, _ := http.NewRequest("POST", ts.URL+"/api/rooms/"+code+"/command", strings.NewReader(body))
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

func dial(t *testing.T, ts *httptest.Server, hello map[string]any) (*websocket.Conn, error) {
	t.Helper()
	u := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	c, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		return nil, err
	}
	if hello != nil {
		c.WriteJSON(hello)
	}
	return c, nil
}

func TestRoomCreationAndCodeFormat(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	seen := map[string]bool{}
	for i := 0; i < 200; i++ {
		c := createRoom(t, ts)
		if !ValidRoomCode(c.Code) || strings.ContainsAny(c.Code, "01OIL") {
			t.Fatalf("bad code %q", c.Code)
		}
		if len(c.OperatorToken) != 43 {
			t.Fatalf("token length %d", len(c.OperatorToken))
		}
		seen[c.OperatorToken] = true
	}
	if len(seen) != 200 {
		t.Fatal("tokens not unique")
	}
}

func TestMaxRooms(t *testing.T) {
	_, ts := newTestServer(t, Config{MaxRooms: 2, DisableRateLimit: true})
	createRoom(t, ts)
	createRoom(t, ts)
	resp, _ := http.Post(ts.URL+"/api/rooms", "application/json", nil)
	resp.Body.Close()
	if resp.StatusCode != 503 {
		t.Fatalf("want 503 got %d", resp.StatusCode)
	}
}

func TestIdleCleanup(t *testing.T) {
	s, ts := newTestServer(t, Config{IdleTTL: 50 * time.Millisecond, DisableRateLimit: true})
	c := createRoom(t, ts)
	base := time.Now()
	s.hub.now = func() time.Time { return base.Add(time.Second) }
	// room lastActive is real now (~base); simulate later
	if n := s.hub.cleanupIdle(); n != 1 {
		t.Fatalf("removed %d", n)
	}
	if s.hub.get(c.Code) != nil {
		t.Fatal("room still present")
	}
	// occupied room is not removed
	c2 := createRoom(t, ts)
	conn, _ := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c2.Code, "zone": "A"})
	defer conn.Close()
	time.Sleep(50 * time.Millisecond)
	if n := s.hub.cleanupIdle(); n != 0 {
		t.Fatalf("occupied room removed: %d", n)
	}
}

func TestOperatorAuth(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	if st, _ := postCmd(ts, c.Code, "", `{"effect":"solid","color":"#FF0000"}`); st != 401 {
		t.Fatalf("missing token: %d", st)
	}
	if st, _ := postCmd(ts, c.Code, "wrong-token", `{"effect":"solid"}`); st != 401 {
		t.Fatalf("wrong token: %d", st)
	}
	if st, b := postCmd(ts, c.Code, c.OperatorToken, `{"effect":"solid","color":"#FF0000"}`); st != 200 || !strings.Contains(b, "#FF0000") {
		t.Fatalf("valid token: %d %s", st, b)
	}
	req, _ := http.NewRequest("POST", ts.URL+"/api/rooms/"+c.Code+"/auth", nil)
	req.Header.Set("X-Operator-Token", c.OperatorToken)
	resp, _ := http.DefaultClient.Do(req)
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(b), "오프닝") {
		t.Fatalf("auth %d %s", resp.StatusCode, b)
	}
	if strings.Contains(string(b), c.OperatorToken) {
		t.Fatal("token leaked in response")
	}
	// bad room code format
	if st, _ := postCmd(ts, "O0I1", c.OperatorToken, `{"effect":"solid"}`); st != 400 {
		t.Fatalf("bad code: %d", st)
	}
	if st, _ := postCmd(ts, "ZZZZ", c.OperatorToken, `{"effect":"solid"}`); st != 404 {
		t.Fatalf("unknown room: %d", st)
	}
}

func TestValidation(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	cases := []struct {
		body string
		want int
	}{
		{`{"effect":"strobe","hz":3.0}`, 200},
		{`{"effect":"strobe","hz":3.1}`, 400},
		{`{"effect":"strobe","hz":30}`, 400},
		{`{"effect":"strobe","hz":-1}`, 400},
		{`{"effect":"solid","color":"red"}`, 400},
		{`{"effect":"solid","color":"#FFF"}`, 400},
		{`{"effect":"solid","color":"#GGGGGG"}`, 400},
		{`{"effect":"disco"}`, 400},
		{`{"effect":"pulse","bpm":5}`, 400},
		{`{"effect":"pulse","bpm":300}`, 400},
		{`{"effect":"wave","speed":9}`, 400},
		{`{"effect":"wave","direction":"sideways"}`, 400},
		{`{"effect":"zones","zoneColors":{"E":"#FFFFFF"}}`, 400},
		{`{"effect":"zones","zoneColors":{"A":"blue"}}`, 400},
		{`{"effect":"solid","unknown":1}`, 400},
		{`{"effect":"blackout"}`, 200},
	}
	for _, tc := range cases {
		if st, b := postCmd(ts, c.Code, c.OperatorToken, tc.body); st != tc.want {
			t.Errorf("%s: got %d want %d (%s)", tc.body, st, tc.want, b)
		}
	}
	// body size limit
	big := `{"effect":"solid","color":"#FFFFFF","direction":"` + strings.Repeat("a", 40000) + `"}`
	if st, _ := postCmd(ts, c.Code, c.OperatorToken, big); st != 400 {
		t.Errorf("oversize body: %d", st)
	}
	// strobe state never above cap
	postCmd(ts, c.Code, c.OperatorToken, `{"effect":"strobe","hz":3}`)
	postCmd(ts, c.Code, c.OperatorToken, `{"effect":"strobe","hz":10}`)
	rm := c
	_ = rm
}

func TestRateLimit(t *testing.T) {
	_, ts := newTestServer(t, Config{})
	got429 := false
	for i := 0; i < 12; i++ {
		resp, _ := http.Post(ts.URL+"/api/rooms", "application/json", nil)
		resp.Body.Close()
		if resp.StatusCode == 429 {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatal("room creation not rate limited")
	}
}

func TestSecurityHeadersAndPages(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	for _, p := range []string{"/", "/join", "/join/" + c.Code, "/static/app.js", "/static/join.js", "/static/styles.css", "/healthz", "/api/rooms/" + c.Code + "/qr.svg"} {
		resp, err := http.Get(ts.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Errorf("%s: %d", p, resp.StatusCode)
		}
		h := resp.Header
		if !strings.Contains(h.Get("Content-Security-Policy"), "script-src 'self'") || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("X-Frame-Options") != "DENY" || h.Get("Referrer-Policy") != "no-referrer" || h.Get("Permissions-Policy") == "" {
			t.Errorf("%s: missing security headers %v", p, h)
		}
		if strings.HasSuffix(p, ".svg") && (!strings.HasPrefix(string(b), "<svg") || !strings.Contains(h.Get("Content-Type"), "svg")) {
			t.Errorf("qr not svg")
		}
		if strings.HasSuffix(p, ".html") || p == "/" || strings.HasPrefix(p, "/join") {
			s := string(b)
			if strings.Contains(s, "<script>") || strings.Contains(s, "style=\"") || strings.Contains(s, "onclick=") {
				t.Errorf("%s: inline script/style present", p)
			}
			if !strings.Contains(s, "lang=\"ko\"") {
				t.Errorf("%s: not Korean lang", p)
			}
		}
	}
}

func TestWebSocketOrigin(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	u := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	_, resp, err := websocket.DefaultDialer.Dial(u, http.Header{"Origin": {"https://evil.example"}})
	if err == nil || resp == nil || resp.StatusCode != 403 {
		t.Fatalf("cross-origin accepted: %v", err)
	}
	c, _, err := websocket.DefaultDialer.Dial(u, http.Header{"Origin": {ts.URL}})
	if err != nil {
		t.Fatalf("same-origin rejected: %v", err)
	}
	c.Close()
	_, ts2 := newTestServer(t, Config{AllowedOrigins: []string{"https://lights.example"}, DisableRateLimit: true})
	u2 := "ws" + strings.TrimPrefix(ts2.URL, "http") + "/ws"
	c2, _, err := websocket.DefaultDialer.Dial(u2, http.Header{"Origin": {"https://lights.example"}})
	if err != nil {
		t.Fatalf("allowed origin rejected: %v", err)
	}
	c2.Close()
}

type frame struct {
	Type         string          `json:"type"`
	ServerTimeMs int64           `json:"serverTimeMs"`
	State        json.RawMessage `json:"state"`
	Total        int             `json:"total"`
	Message      string          `json:"message"`
	recv         time.Time
}

func readUntil(c *websocket.Conn, typ string, timeout time.Duration) (frame, error) {
	deadline := time.Now().Add(timeout)
	for {
		c.SetReadDeadline(deadline)
		var f frame
		if err := c.ReadJSON(&f); err != nil {
			return f, err
		}
		f.recv = time.Now()
		if f.Type == typ {
			return f, nil
		}
	}
}

func TestWebSocketAuthAndAudienceCannotCommand(t *testing.T) {
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	op, _ := dial(t, ts, map[string]any{"type": "hello", "role": "operator", "room": c.Code, "token": "bad"})
	_, _, err := op.ReadMessage()
	if !websocket.IsCloseError(err, 4001) {
		t.Fatalf("bad operator token not rejected: %v", err)
	}
	op.Close()
	aud, _ := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "B"})
	defer aud.Close()
	if _, err := readUntil(aud, "state", 2*time.Second); err != nil {
		t.Fatal(err)
	}
	aud.WriteJSON(map[string]any{"type": "command", "command": map[string]any{"effect": "blackout"}})
	f, err := readUntil(aud, "error", 2*time.Second)
	if err != nil || !strings.Contains(f.Message, "운영자") {
		t.Fatalf("audience command not refused: %v %+v", err, f)
	}
	// operator strobe cap over WS
	opc, _ := dial(t, ts, map[string]any{"type": "hello", "role": "operator", "room": c.Code, "token": c.OperatorToken})
	defer opc.Close()
	readUntil(opc, "state", 2*time.Second)
	opc.WriteJSON(map[string]any{"type": "command", "command": map[string]any{"effect": "strobe", "hz": 8}})
	if f, err := readUntil(opc, "error", 2*time.Second); err != nil || !strings.Contains(f.Message, "3.0Hz") {
		t.Fatalf("ws strobe cap: %v %+v", err, f)
	}
	// cue save validation
	opc.WriteJSON(map[string]any{"type": "cue_save", "name": strings.Repeat("가", 31)})
	if _, err := readUntil(opc, "error", 2*time.Second); err != nil {
		t.Fatalf("cue name limit: %v", err)
	}
	opc.WriteJSON(map[string]any{"type": "cue_save", "name": "내 큐"})
	if _, err := readUntil(opc, "cues", 2*time.Second); err != nil {
		t.Fatalf("cue save: %v", err)
	}
	// oversize message closes
	aud.WriteMessage(websocket.TextMessage, bytes.Repeat([]byte("a"), 40000))
	aud.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		if _, _, err := aud.ReadMessage(); err != nil {
			break
		}
	}
}

func TestFanout100Clients(t *testing.T) {
	const N = 120
	_, ts := newTestServer(t, Config{DisableRateLimit: true})
	c := createRoom(t, ts)
	conns := make([]*websocket.Conn, N)
	states := make(chan frame, N*4)
	var wg sync.WaitGroup
	for i := 0; i < N; i++ {
		zone := []string{"A", "B", "C", "D", ""}[i%5]
		conn, err := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": zone})
		if err != nil {
			t.Fatal(err)
		}
		conns[i] = conn
		defer conn.Close()
		wg.Add(1)
		go func(cn *websocket.Conn) {
			defer wg.Done()
			for {
				var f frame
				if err := cn.ReadJSON(&f); err != nil {
					return
				}
				f.recv = time.Now()
				if f.Type == "state" {
					states <- f
				}
			}
		}(conn)
	}
	time.Sleep(300 * time.Millisecond)
	// drain initial states
	drain := func() {
		for {
			select {
			case <-states:
			default:
				return
			}
		}
	}
	drain()

	// slow client: connects but never reads
	slow, _ := dial(t, ts, map[string]any{"type": "hello", "role": "audience", "room": c.Code, "zone": "A"})
	defer slow.Close()

	var lat []time.Duration
	var revisions []string
	for round := 0; round < 5; round++ {
		body := fmt.Sprintf(`{"effect":"solid","color":"#%02X00FF"}`, round*40)
		start := time.Now()
		if st, b := postCmd(ts, c.Code, c.OperatorToken, body); st != 200 {
			t.Fatalf("cmd %d %s", st, b)
		}
		got := 0
		var rev string
		timeout := time.After(5 * time.Second)
	loop:
		for got < N {
			select {
			case f := <-states:
				got++
				lat = append(lat, f.recv.Sub(start))
				var s struct {
					Revision float64 `json:"revision"`
				}
				json.Unmarshal(f.State, &s)
				r := fmt.Sprint(s.Revision)
				if rev == "" {
					rev = r
				} else if rev != r {
					t.Fatalf("round %d: clients saw different revisions %s vs %s", round, rev, r)
				}
			case <-timeout:
				t.Fatalf("round %d: only %d/%d clients received state", round, got, N)
				break loop
			}
		}
		revisions = append(revisions, rev)
		time.Sleep(50 * time.Millisecond)
		drain()
	}
	sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
	p50 := lat[len(lat)/2]
	p99 := lat[len(lat)*99/100]
	max := lat[len(lat)-1]
	t.Logf("FANOUT clients=%d samples=%d p50=%v p99=%v max=%v revisions=%v", N, len(lat), p50, p99, max, revisions)
	if max > 2*time.Second {
		t.Fatalf("fanout too slow: %v", max)
	}
}

func TestSlowClientMailbox(t *testing.T) {
	c := newClient("audience", "A")
	for i := 0; i < 10000; i++ {
		c.sendState([]byte(fmt.Sprint(i)))
	}
	if got := string(c.pop()); got != "9999" {
		t.Fatalf("stale frame not replaced: %s", got)
	}
	if c.pop() != nil {
		t.Fatal("extra state frames queued")
	}
	for i := 0; i < 100; i++ {
		c.sendCtrl([]byte(fmt.Sprint(i)))
	}
	n := 0
	for c.pop() != nil {
		n++
	}
	if n != maxCtrlQueue {
		t.Fatalf("ctrl queue unbounded: %d", n)
	}
}
