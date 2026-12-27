package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	qrcode "github.com/skip2/go-qrcode"

	"crowdlightstick/web"
)

// Config holds runtime settings (from environment variables).
type Config struct {
	BaseURL           string
	AllowedOrigins    []string
	TrustProxy        bool
	MaxRooms          int
	MaxClientsPerRoom int
	IdleTTL           time.Duration
	CleanupInterval   time.Duration
	DisableRateLimit  bool
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

// ConfigFromEnv reads BASE_URL, ALLOWED_ORIGINS, TRUST_PROXY and limits.
func ConfigFromEnv() Config {
	base := strings.TrimRight(os.Getenv("BASE_URL"), "/")
	if base == "" {
		// Render provides the public https URL of the service.
		base = strings.TrimRight(os.Getenv("RENDER_EXTERNAL_URL"), "/")
	}
	c := Config{
		BaseURL:           base,
		TrustProxy:        os.Getenv("TRUST_PROXY") == "1" || strings.EqualFold(os.Getenv("TRUST_PROXY"), "true"),
		MaxRooms:          envInt("MAX_ROOMS", 500),
		MaxClientsPerRoom: envInt("MAX_CLIENTS_PER_ROOM", 3000),
		IdleTTL:           time.Duration(envInt("ROOM_IDLE_TTL_MIN", 180)) * time.Minute,
		CleanupInterval:   time.Minute,
	}
	for _, o := range strings.Split(os.Getenv("ALLOWED_ORIGINS"), ",") {
		if o = strings.TrimSpace(o); o != "" {
			c.AllowedOrigins = append(c.AllowedOrigins, strings.TrimRight(o, "/"))
		}
	}
	if c.BaseURL != "" {
		c.AllowedOrigins = append(c.AllowedOrigins, c.BaseURL)
	}
	return c
}

// Server is the HTTP handler.
type Server struct {
	cfg     Config
	hub     *hub
	limiter *ipLimiter
	up      websocket.Upgrader
	stop    chan struct{}
	wg      sync.WaitGroup
}

// New creates a server and starts idle-room cleanup.
func New(cfg Config) *Server {
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = 500
	}
	if cfg.MaxClientsPerRoom <= 0 {
		cfg.MaxClientsPerRoom = 3000
	}
	if cfg.IdleTTL <= 0 {
		cfg.IdleTTL = 3 * time.Hour
	}
	if cfg.CleanupInterval <= 0 {
		cfg.CleanupInterval = time.Minute
	}
	s := &Server{cfg: cfg, hub: newHub(cfg.MaxRooms, cfg.MaxClientsPerRoom, cfg.IdleTTL), limiter: newIPLimiter(), stop: make(chan struct{})}
	s.up = websocket.Upgrader{
		ReadBufferSize: 1024, WriteBufferSize: 1024,
		HandshakeTimeout: 10 * time.Second,
		CheckOrigin:      s.checkOrigin,
	}
	s.loadRooms()
	s.wg.Add(1)
	go s.janitor()
	if s.stateFile() != "" {
		s.wg.Add(1)
		go s.persistLoop()
	}
	return s
}

// Close stops background tasks and disconnects clients.
func (s *Server) Close() {
	select {
	case <-s.stop:
		return
	default:
		close(s.stop)
	}
	s.wg.Wait()
	s.saveRooms()
	s.hub.mu.Lock()
	var all []*client
	for _, r := range s.hub.rooms {
		r.mu.Lock()
		all = append(all, r.snapshotLocked()...)
		r.mu.Unlock()
	}
	s.hub.mu.Unlock()
	for _, c := range all {
		c.close()
	}
}

func (s *Server) janitor() {
	defer s.wg.Done()
	t := time.NewTicker(s.cfg.CleanupInterval)
	defer t.Stop()
	n := 0
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			if k := s.hub.cleanupIdle(); k > 0 {
				log.Printf("idle rooms removed: %d", k)
			}
			n++
			if n%5 == 0 {
				s.limiter.gc()
			}
		}
	}
}

const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self), screen-wake-lock=(self)")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

// Handler returns the root handler with security headers.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		io.WriteString(w, "ok")
	})
	mux.HandleFunc("GET /{$}", s.serveFile("index.html", "text/html; charset=utf-8"))
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /join", s.serveFile("join.html", "text/html; charset=utf-8"))
	mux.HandleFunc("GET /join/{code}", s.joinRoom)
	mux.Handle("GET /static/", http.StripPrefix("/static/", cacheStatic(http.FileServerFS(web.Static()))))
	mux.HandleFunc("POST /api/rooms", s.createRoom)
	mux.HandleFunc("GET /api/rooms/{code}", s.roomInfo)
	mux.HandleFunc("POST /api/rooms/{code}/auth", s.operatorAuth)
	mux.HandleFunc("GET /api/rooms/{code}/qr.svg", s.qrSVG)
	mux.HandleFunc("POST /api/rooms/{code}/command", s.httpCommand)
	mux.HandleFunc("POST /api/rooms/{code}/settings", s.httpSettings)
	mux.HandleFunc("GET /print/{code}", s.printPage)
	mux.HandleFunc("GET /ws", s.wsHandler)
	return securityHeaders(mux)
}

func cacheStatic(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) serveFile(name, ctype string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, err := web.FS.ReadFile(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(b)
	}
}

func (s *Server) joinRoom(w http.ResponseWriter, r *http.Request) {
	code := NormalizeRoomCode(r.PathValue("code"))
	if !ValidRoomCode(code) {
		http.Redirect(w, r, "/join", http.StatusFound)
		return
	}
	s.serveFile("join.html", "text/html; charset=utf-8")(w, r)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			// right-most is the one appended by our trusted proxy
			cand := strings.TrimSpace(parts[len(parts)-1])
			if ip := net.ParseIP(cand); ip != nil {
				return ip.String()
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) limit(w http.ResponseWriter, r *http.Request, class string, rate, burst float64) bool {
	if !s.cfg.DisableRateLimit && !s.limiter.allow(class+":"+s.clientIP(r), rate, burst) {
		w.Header().Set("Retry-After", "10")
		writeErr(w, http.StatusTooManyRequests, "요청이 너무 많습니다. 잠시 후 다시 시도하세요.")
		return false
	}
	return true
}

func decodeJSON(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 32768)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("trailing data")
	}
	return nil
}

func (s *Server) publicBase(r *http.Request) string {
	if s.cfg.BaseURL != "" {
		return s.cfg.BaseURL
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if s.cfg.TrustProxy {
		if p := r.Header.Get("X-Forwarded-Proto"); p == "https" || p == "http" {
			scheme = p
		}
	}
	host := r.Host
	if _, err := url.Parse("http://" + host); err != nil || strings.ContainsAny(host, "/\\ <>\"'") {
		host = "localhost"
	}
	return scheme + "://" + host
}

func (s *Server) createRoom(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "create", 10.0/60, 5) {
		return
	}
	var patch SettingsPatch
	if r.ContentLength != 0 {
		if err := decodeJSON(w, r, &patch); err != nil {
			writeErr(w, http.StatusBadRequest, "요청 본문이 올바르지 않습니다.")
			return
		}
		if _, err := applySettings(defaultSettings(), patch); err != nil {
			writeErr(w, http.StatusBadRequest, strings.TrimPrefix(err.Error(), "invalid: "))
			return
		}
	}
	room, err := s.hub.createRoom()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "생성 가능한 방 수를 초과했습니다.")
		return
	}
	if r.ContentLength != 0 {
		if _, err := room.updateSettings(patch); err != nil {
			writeErr(w, http.StatusBadRequest, "설정이 올바르지 않습니다.")
			return
		}
	}
	joinPath := "/join/" + room.code
	writeJSON(w, http.StatusCreated, map[string]any{
		"code": room.code, "operatorToken": room.token,
		"joinPath": joinPath, "joinUrl": s.publicBase(r) + joinPath,
		"qrPath": "/api/rooms/" + room.code + "/qr.svg",
	})
}

// lookupRoom validates code format and finds room.
func (s *Server) lookupRoom(w http.ResponseWriter, r *http.Request) *room {
	code := NormalizeRoomCode(r.PathValue("code"))
	if !ValidRoomCode(code) {
		writeErr(w, http.StatusBadRequest, "방 코드 형식이 올바르지 않습니다.")
		return nil
	}
	rm := s.hub.get(code)
	if rm == nil {
		writeErr(w, http.StatusNotFound, "방을 찾을 수 없습니다.")
		return nil
	}
	return rm
}

func (s *Server) requireOperator(w http.ResponseWriter, r *http.Request, rm *room) bool {
	tok := r.Header.Get("X-Operator-Token")
	if tok == "" || len(tok) > 128 || !tokenEqual(tok, rm.token) {
		writeErr(w, http.StatusUnauthorized, "운영자 인증에 실패했습니다.")
		return false
	}
	return true
}

func (s *Server) roomInfo(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "api", 100, 1000) {
		return
	}
	code := NormalizeRoomCode(r.PathValue("code"))
	if !ValidRoomCode(code) {
		writeErr(w, http.StatusBadRequest, "방 코드 형식이 올바르지 않습니다.")
		return
	}
	rm := s.hub.get(code)
	out := map[string]any{"code": code, "exists": rm != nil}
	if rm != nil {
		st, zones := rm.settingsSnapshot()
		out["settings"] = st
		out["zones"] = zones
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) operatorAuth(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "auth", 20.0/60, 10) {
		return
	}
	rm := s.lookupRoom(w, r)
	if rm == nil || !s.requireOperator(w, r, rm) {
		return
	}
	rm.mu.Lock()
	st := rm.state.clone()
	rm.mu.Unlock()
	set, zones := rm.settingsSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{"code": rm.code, "state": st, "cues": rm.cuesSnapshot(), "settings": set, "zones": zones, "serverTimeMs": time.Now().UnixMilli()})
}

func (s *Server) qrSVG(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "api", 100, 1000) {
		return
	}
	rm := s.lookupRoom(w, r)
	if rm == nil {
		return
	}
	target := s.publicBase(r) + "/join/" + rm.code
	if zq := r.URL.Query().Get("zone"); zq != "" {
		st, _ := rm.settingsSnapshot()
		z, ok := canonicalZone(st, zq)
		if !ok || z == "" {
			writeErr(w, http.StatusBadRequest, "이 배치도에 없는 구역입니다.")
			return
		}
		target += "?zone=" + z
	}
	q, err := qrcode.New(target, qrcode.Medium)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "QR 생성 실패")
		return
	}
	bm := q.Bitmap()
	n := len(bm)
	var b bytes.Buffer
	fmt.Fprintf(&b, "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 %d %d\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"참여 QR\"><rect width=\"%d\" height=\"%d\" fill=\"#fff\"/><path fill=\"#000\" d=\"", n, n, n, n)
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if bm[y][x] {
				fmt.Fprintf(&b, "M%d %dh1v1h-1z", x, y)
			}
		}
	}
	b.WriteString("\"/></svg>")
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(b.Bytes())
}

func (s *Server) httpCommand(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "api", 100, 1000) {
		return
	}
	rm := s.lookupRoom(w, r)
	if rm == nil || !s.requireOperator(w, r, rm) {
		return
	}
	var cmd Command
	if err := decodeJSON(w, r, &cmd); err != nil {
		writeErr(w, http.StatusBadRequest, "요청 본문이 올바르지 않습니다.")
		return
	}
	st, err := rm.setState(cmd)
	if err != nil {
		writeErr(w, http.StatusBadRequest, strings.TrimPrefix(err.Error(), "invalid: "))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"state": st})
}

func (s *Server) httpSettings(w http.ResponseWriter, r *http.Request) {
	if !s.limit(w, r, "api", 100, 1000) {
		return
	}
	rm := s.lookupRoom(w, r)
	if rm == nil || !s.requireOperator(w, r, rm) {
		return
	}
	var p SettingsPatch
	if err := decodeJSON(w, r, &p); err != nil {
		writeErr(w, http.StatusBadRequest, "요청 본문이 올바르지 않습니다.")
		return
	}
	st, err := rm.updateSettings(p)
	if err != nil {
		writeErr(w, http.StatusBadRequest, strings.TrimPrefix(err.Error(), "invalid: "))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": st, "zones": st.FloorPlan.ids()})
}

func (s *Server) printPage(w http.ResponseWriter, r *http.Request) {
	code := NormalizeRoomCode(r.PathValue("code"))
	if !ValidRoomCode(code) {
		http.NotFound(w, r)
		return
	}
	s.serveFile("print.html", "text/html; charset=utf-8")(w, r)
}

func (s *Server) checkOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // non-browser clients
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	o := strings.ToLower(u.Scheme + "://" + u.Host)
	for _, a := range s.cfg.AllowedOrigins {
		if strings.EqualFold(a, o) {
			return true
		}
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	if s.cfg.BaseURL != "" {
		if b, err := url.Parse(s.cfg.BaseURL); err == nil && strings.EqualFold(b.Host, u.Host) {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- websocket

const (
	wsReadLimit  = 32768
	pongWait     = 60 * time.Second
	pingPeriod   = 25 * time.Second
	writeWait    = 10 * time.Second
	helloTimeout = 10 * time.Second
)

type inMsg struct {
	Type     string         `json:"type"`
	Role     string         `json:"role,omitempty"`
	Room     string         `json:"room,omitempty"`
	Token    string         `json:"token,omitempty"`
	Zone     string         `json:"zone,omitempty"`
	T        *float64       `json:"t,omitempty"`
	ID       string         `json:"id,omitempty"`
	Name     string         `json:"name,omitempty"`
	Command  *Command       `json:"command,omitempty"`
	Settings *SettingsPatch `json:"settings,omitempty"`
}

func (s *Server) wsHandler(w http.ResponseWriter, r *http.Request) {
	// generous: many audience phones share one venue/carrier NAT address
	if !s.cfg.DisableRateLimit && !s.limiter.allow("ws:"+s.clientIP(r), 200, 3000) {
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	conn, err := s.up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)
	conn.SetReadDeadline(time.Now().Add(helloTimeout))

	_, data, err := conn.ReadMessage()
	if err != nil {
		conn.Close()
		return
	}
	var hello inMsg
	if err := json.Unmarshal(data, &hello); err != nil || hello.Type != "hello" {
		wsClose(conn, websocket.ClosePolicyViolation, "hello required")
		return
	}
	code := NormalizeRoomCode(hello.Room)
	if !ValidRoomCode(code) {
		wsClose(conn, websocket.ClosePolicyViolation, "bad room")
		return
	}
	rm := s.hub.get(code)
	if rm == nil {
		wsClose(conn, 4004, "room not found")
		return
	}
	var c *client
	switch hello.Role {
	case "operator":
		if len(hello.Token) > 128 || !tokenEqual(hello.Token, rm.token) {
			wsClose(conn, 4001, "unauthorized")
			return
		}
		c = newClient("operator", "")
	case "audience":
		rm.mu.Lock()
		z, ok := canonicalZone(rm.settings, hello.Zone)
		rm.mu.Unlock()
		if !ok {
			wsClose(conn, websocket.ClosePolicyViolation, "bad zone")
			return
		}
		c = newClient("audience", z)
	default:
		wsClose(conn, websocket.ClosePolicyViolation, "bad role")
		return
	}
	c.closeFn = func() { conn.Close() }

	rm.mu.Lock()
	if rm.closed || len(rm.clients) >= s.hub.maxCli {
		rm.mu.Unlock()
		wsClose(conn, websocket.CloseTryAgainLater, "room full")
		return
	}
	rm.clients[c] = struct{}{}
	rm.touch()
	welcome, _ := json.Marshal(map[string]any{"type": "welcome", "role": c.role, "room": rm.code, "serverTimeMs": time.Now().UnixMilli()})
	c.sendCtrl(welcome)
	c.sendCtrl(rm.settingsMsgLocked())
	c.sendState(rm.stateMsg)
	if c.role == "operator" {
		cb, _ := json.Marshal(map[string]any{"type": "cues", "cues": rm.cues})
		c.sendCtrl(cb)
	}
	rm.mu.Unlock()

	defer func() {
		rm.mu.Lock()
		delete(rm.clients, c)
		rm.touch()
		rm.mu.Unlock()
		c.close()
		rm.broadcastCounts()
	}()
	rm.broadcastCounts()

	go s.writeLoop(conn, c)
	s.readLoop(conn, c, rm)
}

func wsClose(conn *websocket.Conn, code int, reason string) {
	conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeWait))
	conn.Close()
}

func (s *Server) writeLoop(conn *websocket.Conn, c *client) {
	ping := time.NewTicker(pingPeriod)
	defer ping.Stop()
	for {
		if b := c.pop(); b != nil {
			conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := conn.WriteMessage(websocket.TextMessage, b); err != nil {
				c.close()
				return
			}
			continue
		}
		select {
		case <-c.done:
			conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, "bye"), time.Now().Add(writeWait))
			conn.Close()
			return
		case <-c.wake:
		case <-ping.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWait)); err != nil {
				c.close()
				return
			}
		}
	}
}

func (s *Server) readLoop(conn *websocket.Conn, c *client, rm *room) {
	conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})
	// per-connection message rate limit: 20/s burst 40
	var tokens = 40.0
	last := time.Now()
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		conn.SetReadDeadline(time.Now().Add(pongWait))
		now := time.Now()
		tokens += now.Sub(last).Seconds() * 20
		if tokens > 40 {
			tokens = 40
		}
		last = now
		if tokens < 1 {
			// Drop excess messages instead of disconnecting: a live operator scrubbing quickly
			// across many scenes must never be kicked off mid-show.
			continue
		}
		tokens--
		var m inMsg
		if err := json.Unmarshal(data, &m); err != nil {
			c.sendCtrl(errMsg("잘못된 메시지입니다"))
			continue
		}
		switch m.Type {
		case "ping":
			resp := map[string]any{"type": "pong", "serverTimeMs": time.Now().UnixMilli()}
			if m.T != nil {
				resp["t"] = *m.T
			}
			b, _ := json.Marshal(resp)
			c.sendCtrl(b)
		case "zone":
			if c.role != "audience" {
				continue
			}
			rm.mu.Lock()
			z, ok := canonicalZone(rm.settings, m.Zone)
			allowed := rm.settings.AllowZoneSwitch
			rm.mu.Unlock()
			if !ok {
				c.sendCtrl(errMsg("구역이 올바르지 않습니다"))
				continue
			}
			if !allowed && z != c.zone.Load().(string) {
				c.sendCtrl(errMsg("관리자가 구역 변경을 허용하지 않았습니다"))
				continue
			}
			c.zone.Store(z)
			rm.broadcastCounts()
		case "command":
			if !s.opOnly(c) {
				continue
			}
			if m.Command == nil {
				c.sendCtrl(errMsg("명령이 없습니다"))
				continue
			}
			if _, err := rm.setState(*m.Command); err != nil {
				c.sendCtrl(errMsg(strings.TrimPrefix(err.Error(), "invalid: ")))
			}
		case "settings":
			if !s.opOnly(c) {
				continue
			}
			if m.Settings == nil {
				c.sendCtrl(errMsg("설정이 없습니다"))
				continue
			}
			if _, err := rm.updateSettings(*m.Settings); err != nil {
				c.sendCtrl(errMsg(strings.TrimPrefix(err.Error(), "invalid: ")))
			}
		case "cue_trigger":
			if !s.opOnly(c) {
				continue
			}
			rm.mu.Lock()
			var found *Cue
			for i := range rm.cues {
				if rm.cues[i].ID == m.ID {
					cp := rm.cues[i]
					found = &cp
				}
			}
			rm.mu.Unlock()
			if found == nil {
				c.sendCtrl(errMsg("큐를 찾을 수 없습니다"))
				continue
			}
			if _, err := rm.setState(found.Command); err != nil {
				c.sendCtrl(errMsg("큐 실행 실패"))
			}
		case "cue_save":
			if !s.opOnly(c) {
				continue
			}
			name, err := validCueName(m.Name)
			if err != nil {
				c.sendCtrl(errMsg(strings.TrimPrefix(err.Error(), "invalid: ")))
				continue
			}
			rm.mu.Lock()
			if len(rm.cues) >= maxCues {
				rm.mu.Unlock()
				c.sendCtrl(errMsg("큐는 최대 30개까지 저장할 수 있습니다"))
				continue
			}
			cmd := Command{}
			if m.Command != nil {
				cmd = *m.Command
			} else {
				cmd = stateToCommand(rm.state)
			}
			// validate by dry-run apply
			if _, err := applyCommand(rm.state, cmd, 0, rm.settings); err != nil {
				rm.mu.Unlock()
				c.sendCtrl(errMsg(strings.TrimPrefix(err.Error(), "invalid: ")))
				continue
			}
			rm.cues = append(rm.cues, Cue{ID: "c" + randID(), Name: name, Command: cmd})
			rm.touch()
			rm.mu.Unlock()
			rm.broadcastCues()
		case "cue_delete":
			if !s.opOnly(c) {
				continue
			}
			rm.mu.Lock()
			idx := -1
			for i := range rm.cues {
				if rm.cues[i].ID == m.ID {
					if rm.cues[i].Builtin {
						rm.mu.Unlock()
						c.sendCtrl(errMsg("기본 큐는 삭제할 수 없습니다"))
						idx = -2
						break
					}
					idx = i
				}
			}
			if idx == -2 {
				continue
			}
			if idx < 0 {
				rm.mu.Unlock()
				c.sendCtrl(errMsg("큐를 찾을 수 없습니다"))
				continue
			}
			rm.cues = append(rm.cues[:idx], rm.cues[idx+1:]...)
			rm.touch()
			rm.mu.Unlock()
			rm.broadcastCues()
		default:
			c.sendCtrl(errMsg("알 수 없는 메시지 유형입니다"))
		}
	}
}

func (s *Server) opOnly(c *client) bool {
	if c.role != "operator" {
		c.sendCtrl(errMsg("운영자만 사용할 수 있습니다"))
		return false
	}
	return true
}

func errMsg(msg string) []byte {
	b, _ := json.Marshal(map[string]string{"type": "error", "message": msg})
	return b
}

func stateToCommand(s State) Command {
	c := Command{Effect: s.Effect, Color: s.Color, Color2: s.Color2, BPM: fptr(s.BPM), Hz: fptr(s.Hz), Speed: fptr(s.Speed), Direction: s.Direction}
	c.ZoneColors = s.clone().ZoneColors
	c.Spread = s.Spread
	if s.ZonePrograms != nil {
		c.ZonePrograms = s.clone().ZonePrograms
	}
	return c
}

// ---------------------------------------------------------------- rate limiter

type bucket struct {
	tokens float64
	last   time.Time
}

type ipLimiter struct {
	mu sync.Mutex
	m  map[string]*bucket
}

func newIPLimiter() *ipLimiter { return &ipLimiter{m: map[string]*bucket{}} }

func (l *ipLimiter) allow(key string, ratePerSec, burst float64) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.m) > 100000 {
		l.m = map[string]*bucket{}
	}
	b := l.m[key]
	if b == nil {
		b = &bucket{tokens: burst, last: now}
		l.m[key] = b
	}
	b.tokens += now.Sub(b.last).Seconds() * ratePerSec
	if b.tokens > burst {
		b.tokens = burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (l *ipLimiter) gc() {
	cut := time.Now().Add(-15 * time.Minute)
	l.mu.Lock()
	defer l.mu.Unlock()
	for k, b := range l.m {
		if b.last.Before(cut) {
			delete(l.m, k)
		}
	}
}

var _ = context.Background

func (s *Server) persistLoop() {
	defer s.wg.Done()
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.saveRooms()
		}
	}
}
