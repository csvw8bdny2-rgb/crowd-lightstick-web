// Package app implements the crowd-lightstick server: rooms, realtime fan-out,
// operator authentication, rate limiting and the embedded Korean web UI.
package app

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

// Zones are the audience zones. "" means 미지정.
var Zones = []string{"A", "B", "C", "D"}

const roomAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789" // no 0 O 1 I L

var (
	roomCodeRe = regexp.MustCompile("^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$")
	colorRe    = regexp.MustCompile("^#[0-9A-Fa-f]{6}$")
)

// ValidRoomCode reports whether s is a well-formed room code.
func ValidRoomCode(s string) bool { return roomCodeRe.MatchString(s) }

// NormalizeRoomCode upper-cases and trims user input.
func NormalizeRoomCode(s string) string { return strings.ToUpper(strings.TrimSpace(s)) }

func validZone(z string) bool {
	return z == "" || z == "A" || z == "B" || z == "C" || z == "D"
}

func randRoomCode() string {
	b := make([]byte, 4)
	out := make([]byte, 4)
	for i := range out {
		for {
			if _, err := rand.Read(b[i : i+1]); err != nil {
				panic(err)
			}
			// rejection sampling to avoid modulo bias (256 % 31 != 0)
			if int(b[i]) < 256-(256%len(roomAlphabet)) {
				out[i] = roomAlphabet[int(b[i])%len(roomAlphabet)]
				break
			}
		}
	}
	return string(out)
}

func randToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func randID() string {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// tokenEqual compares SHA-256 digests in constant time (length independent).
func tokenEqual(got, want string) bool {
	g := sha256.Sum256([]byte(got))
	w := sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(g[:], w[:]) == 1 && len(got) == len(want)
}

// ---------------------------------------------------------------- state

// State is the lightshow state broadcast to every client in a room.
type State struct {
	Effect       string                 `json:"effect"`
	Color        string                 `json:"color"`
	Color2       string                 `json:"color2"`
	BPM          float64                `json:"bpm"`
	Hz           float64                `json:"hz"`
	Speed        float64                `json:"speed"`
	Direction    string                 `json:"direction"`
	ZoneColors   map[string]string      `json:"zoneColors"`
	Spread       string                 `json:"spread"` // rainbow: all | zones
	ZonePrograms map[string]ZoneProgram `json:"zonePrograms,omitempty"`
	StartedAtMs  int64                  `json:"startedAtMs"`
	Revision     uint64                 `json:"revision"`
}

func defaultState(now int64) State {
	return State{
		Effect: "solid", Color: "#FFFFFF", Color2: "#1E3AFF", BPM: 60, Hz: 2, Speed: 1,
		Direction: "fb", Spread: "zones",
		ZoneColors:  map[string]string{"A": "#FF2D55", "B": "#FFD60A", "C": "#30D158", "D": "#0A84FF"},
		StartedAtMs: now,
	}
}

func (s State) clone() State {
	c := s
	c.ZoneColors = make(map[string]string, len(s.ZoneColors))
	for k, v := range s.ZoneColors {
		c.ZoneColors[k] = v
	}
	if s.ZonePrograms != nil {
		c.ZonePrograms = make(map[string]ZoneProgram, len(s.ZonePrograms))
		for k, v := range s.ZonePrograms {
			c.ZonePrograms[k] = v
		}
	}
	return c
}

// ZoneProgram is one zone's independent effect in per_zone mode.
type ZoneProgram struct {
	Effect string  `json:"effect"`
	Color  string  `json:"color"`
	Color2 string  `json:"color2,omitempty"`
	BPM    float64 `json:"bpm,omitempty"`
	Hz     float64 `json:"hz,omitempty"`
	Speed  float64 `json:"speed,omitempty"`
}

// Command is an operator lightshow command (also stored inside cues).
type Command struct {
	Effect       string                 `json:"effect"`
	Color        string                 `json:"color,omitempty"`
	Color2       string                 `json:"color2,omitempty"`
	BPM          *float64               `json:"bpm,omitempty"`
	Hz           *float64               `json:"hz,omitempty"`
	Speed        *float64               `json:"speed,omitempty"`
	Direction    string                 `json:"direction,omitempty"`
	ZoneColors   map[string]string      `json:"zoneColors,omitempty"`
	Spread       string                 `json:"spread,omitempty"`
	ZonePrograms map[string]ZoneProgram `json:"zonePrograms,omitempty"`
}

// Cue is a saved preset.
type Cue struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Builtin bool    `json:"builtin"`
	Command Command `json:"command"`
}

const (
	MaxStrobeHz = 3.0
	maxCues     = 30
	maxCueName  = 30
)

func fptr(f float64) *float64 { return &f }

func defaultCues() []Cue {
	return []Cue{
		{ID: "b1", Name: "오프닝 별빛", Builtin: true, Command: Command{Effect: "twinkle", Color: "#1B2A6B", Color2: "#FFFFFF", Speed: fptr(1)}},
		{ID: "b2", Name: "무대 파동", Builtin: true, Command: Command{Effect: "ripple", Color: "#00E5FF", Color2: "#05051A", Speed: fptr(1)}},
		{ID: "b3", Name: "떼창 골드", Builtin: true, Command: Command{Effect: "pulse", Color: "#FFD60A", BPM: fptr(72)}},
		{ID: "b4", Name: "무지개 웨이브", Builtin: true, Command: Command{Effect: "rainbow", Speed: fptr(1), Direction: "lr", Spread: "zones"}},
		{ID: "b5", Name: "앵콜 펄스", Builtin: true, Command: Command{Effect: "pulse", Color: "#FF5FA2", BPM: fptr(120)}},
		{ID: "b6", Name: "암전", Builtin: true, Command: Command{Effect: "blackout"}},
	}
}

var errInvalid = errors.New("invalid")

func verr(msg string) error { return fmt.Errorf("%w: %s", errInvalid, msg) }

func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func checkColor(name, c string) error {
	if !colorRe.MatchString(c) {
		return verr(name + " 색상은 #RRGGBB 형식이어야 합니다")
	}
	return nil
}

// applyCommand validates cmd and applies it onto prev. Values above the strobe
// cap are rejected (never silently accepted).
func applyCommand(prev State, cmd Command, now int64, st Settings) (State, error) {
	s := prev.clone()
	switch cmd.Effect {
	case "solid", "gradient", "pulse", "strobe", "zones", "wave", "ripple", "rainbow", "twinkle", "blackout", "per_zone":
	default:
		return prev, verr("알 수 없는 효과입니다")
	}
	if cmd.Color != "" {
		if err := checkColor("기본", cmd.Color); err != nil {
			return prev, err
		}
		s.Color = strings.ToUpper(cmd.Color)
	}
	if cmd.Color2 != "" {
		if err := checkColor("보조", cmd.Color2); err != nil {
			return prev, err
		}
		s.Color2 = strings.ToUpper(cmd.Color2)
	}
	if cmd.BPM != nil {
		if !finite(*cmd.BPM) || *cmd.BPM < 10 || *cmd.BPM > 240 {
			return prev, verr("BPM은 10~240 범위여야 합니다")
		}
		s.BPM = *cmd.BPM
	}
	if cmd.Hz != nil {
		if !finite(*cmd.Hz) || *cmd.Hz <= 0 || *cmd.Hz > MaxStrobeHz {
			return prev, verr("스트로브 주파수는 0 초과 3.0Hz 이하여야 합니다")
		}
		s.Hz = *cmd.Hz
	}
	if cmd.Speed != nil {
		if !finite(*cmd.Speed) || *cmd.Speed < 0.1 || *cmd.Speed > 5 {
			return prev, verr("속도는 0.1~5 범위여야 합니다")
		}
		s.Speed = *cmd.Speed
	}
	if cmd.Direction != "" {
		switch cmd.Direction {
		case "forward", "reverse", "lr", "rl", "fb", "bf":
		default:
			return prev, verr("방향은 lr, rl, fb, bf 중 하나여야 합니다")
		}
		s.Direction = cmd.Direction
	}
	if cmd.ZoneColors != nil {
		if len(cmd.ZoneColors) > 32 {
			return prev, verr("구역 색상이 너무 많습니다")
		}
		for z, c := range cmd.ZoneColors {
			if !zoneInLayout(st, z) || z == "" {
				return prev, verr("알 수 없는 구역입니다")
			}
			if err := checkColor("구역 "+z, c); err != nil {
				return prev, err
			}
			s.ZoneColors[z] = strings.ToUpper(c)
		}
	}
	if cmd.Spread != "" {
		if cmd.Spread != "all" && cmd.Spread != "zones" {
			return prev, verr("무지개 흐름은 all 또는 zones 여야 합니다")
		}
		s.Spread = cmd.Spread
	}
	if cmd.ZonePrograms != nil {
		if len(cmd.ZonePrograms) > 32 {
			return prev, verr("구역별 연출은 최대 32개까지입니다")
		}
		if s.ZonePrograms == nil {
			s.ZonePrograms = map[string]ZoneProgram{}
		}
		for z, zp := range cmd.ZonePrograms {
			if !zoneInLayout(st, z) || z == "" {
				return prev, verr("알 수 없는 구역입니다")
			}
			v, err := validateZoneProgram(z, zp)
			if err != nil {
				return prev, err
			}
			s.ZonePrograms[z] = v
		}
	}
	if cmd.Effect == "per_zone" && len(s.ZonePrograms) == 0 {
		s.ZonePrograms = defaultZonePrograms()
	}
	if cmd.Effect == "blackout" {
		s.Color = "#000000"
	}
	// hard safety invariant
	if s.Hz > MaxStrobeHz {
		s.Hz = MaxStrobeHz
	}
	s.Effect = cmd.Effect
	s.StartedAtMs = now
	s.Revision = prev.Revision + 1
	return s, nil
}

func validCueName(n string) (string, error) {
	n = strings.TrimSpace(n)
	if n == "" || utf8.RuneCountInString(n) > maxCueName {
		return "", verr("큐 이름은 1~30자여야 합니다")
	}
	for _, r := range n {
		if unicode.IsControl(r) {
			return "", verr("큐 이름에 제어 문자를 쓸 수 없습니다")
		}
	}
	return n, nil
}

// ---------------------------------------------------------------- rooms

type room struct {
	code  string
	token string

	mu         sync.Mutex
	state      State
	stateMsg   []byte // pre-serialized broadcast payload
	cues       []Cue
	clients    map[*client]struct{}
	lastActive time.Time
	closed     bool
	settings   Settings
}

type hub struct {
	mu       sync.Mutex
	rooms    map[string]*room
	maxRooms int
	maxCli   int
	idleTTL  time.Duration
	now      func() time.Time
}

func newHub(maxRooms, maxCli int, ttl time.Duration) *hub {
	return &hub{rooms: map[string]*room{}, maxRooms: maxRooms, maxCli: maxCli, idleTTL: ttl, now: time.Now}
}

var errRoomLimit = errors.New("room limit")

func (h *hub) createRoom() (*room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.rooms) >= h.maxRooms {
		return nil, errRoomLimit
	}
	now := h.now()
	for i := 0; i < 50; i++ {
		code := randRoomCode()
		if _, exists := h.rooms[code]; exists {
			continue
		}
		r := &room{
			code: code, token: randToken(),
			state: defaultState(now.UnixMilli()), cues: defaultCues(),
			clients: map[*client]struct{}{}, lastActive: now,
			settings: defaultSettings(),
		}
		r.stateMsg = r.buildStateMsgLocked(now.UnixMilli())
		h.rooms[code] = r
		return r, nil
	}
	return nil, errRoomLimit
}

func (h *hub) get(code string) *room {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.rooms[code]
}

func (h *hub) roomCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms)
}

// cleanupIdle removes rooms with no connected clients idle for longer than TTL.
func (h *hub) cleanupIdle() int {
	now := h.now()
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for code, r := range h.rooms {
		r.mu.Lock()
		idle := len(r.clients) == 0 && now.Sub(r.lastActive) > h.idleTTL
		if idle {
			r.closed = true
		}
		r.mu.Unlock()
		if idle {
			delete(h.rooms, code)
			n++
		}
	}
	return n
}

func (r *room) buildStateMsgLocked(nowMs int64) []byte {
	b, _ := json.Marshal(struct {
		Type         string `json:"type"`
		ServerTimeMs int64  `json:"serverTimeMs"`
		State        State  `json:"state"`
	}{"state", nowMs, r.state})
	return b
}

func (r *room) touch() { r.lastActive = time.Now() }

// setState applies and broadcasts; returns the new state.
func (r *room) setState(cmd Command) (State, error) {
	now := time.Now()
	r.mu.Lock()
	s, err := applyCommand(r.state, cmd, now.UnixMilli(), r.settings)
	if err != nil {
		r.mu.Unlock()
		return State{}, err
	}
	r.state = s
	r.stateMsg = r.buildStateMsgLocked(now.UnixMilli())
	r.touch()
	msg := r.stateMsg
	clients := r.snapshotLocked()
	r.mu.Unlock()
	for _, c := range clients {
		c.sendState(msg)
	}
	return s, nil
}

func (r *room) snapshotLocked() []*client {
	out := make([]*client, 0, len(r.clients))
	for c := range r.clients {
		out = append(out, c)
	}
	return out
}

type counts struct {
	Type  string         `json:"type"`
	Total int            `json:"total"`
	Zones map[string]int `json:"zones"`
	Ops   int            `json:"operators"`
}

func (r *room) countsLocked() counts {
	c := counts{Type: "counts", Zones: map[string]int{"none": 0}}
	for _, z := range r.settings.FloorPlan.ids() {
		c.Zones[z] = 0
	}
	for cl := range r.clients {
		if cl.role != "audience" {
			c.Ops++
			continue
		}
		c.Total++
		z := cl.zone.Load().(string)
		if z == "" || !zoneInLayout(r.settings, z) {
			c.Zones["none"]++
		} else {
			c.Zones[z]++
		}
	}
	return c
}

// broadcastCounts sends audience counts to operators only.
func (r *room) broadcastCounts() {
	r.mu.Lock()
	b, _ := json.Marshal(r.countsLocked())
	var ops []*client
	for c := range r.clients {
		if c.role == "operator" {
			ops = append(ops, c)
		}
	}
	r.mu.Unlock()
	for _, c := range ops {
		c.sendCtrl(b)
	}
}

func (r *room) cuesSnapshot() []Cue {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Cue(nil), r.cues...)
}

func (r *room) broadcastCues() {
	r.mu.Lock()
	b, _ := json.Marshal(map[string]any{"type": "cues", "cues": r.cues})
	var ops []*client
	for c := range r.clients {
		if c.role == "operator" {
			ops = append(ops, c)
		}
	}
	r.mu.Unlock()
	for _, c := range ops {
		c.sendCtrl(b)
	}
}

// ---------------------------------------------------------------- clients

// client has a non-blocking outbound mailbox: the latest state frame replaces
// any unsent older state (stale frames are dropped), while a small bounded
// control queue carries pongs/counts/cues. A slow phone never blocks others.
type client struct {
	role string
	zone atomic.Value // string

	mu      sync.Mutex
	state   []byte
	ctrl    [][]byte
	closed  bool
	wake    chan struct{}
	done    chan struct{}
	closeFn func()
}

const maxCtrlQueue = 32

func newClient(role, zone string) *client {
	c := &client{role: role, wake: make(chan struct{}, 1), done: make(chan struct{})}
	c.zone.Store(zone)
	return c
}

func (c *client) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *client) sendState(b []byte) {
	c.mu.Lock()
	if !c.closed {
		c.state = b
	}
	c.mu.Unlock()
	c.signal()
}

func (c *client) sendCtrl(b []byte) {
	c.mu.Lock()
	if !c.closed {
		if len(c.ctrl) >= maxCtrlQueue {
			c.ctrl = c.ctrl[1:]
		}
		c.ctrl = append(c.ctrl, b)
	}
	c.mu.Unlock()
	c.signal()
}

// pop returns next frame: control frames first, then latest state.
func (c *client) pop() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.ctrl) > 0 {
		b := c.ctrl[0]
		c.ctrl = c.ctrl[1:]
		return b
	}
	b := c.state
	c.state = nil
	return b
}

func (c *client) close() {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		close(c.done)
	}
	c.mu.Unlock()
	if c.closeFn != nil {
		c.closeFn()
	}
}

// settingsSnapshot returns current settings and the active zone list.
func (r *room) settingsSnapshot() (Settings, []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.settings, r.settings.FloorPlan.ids()
}

func (r *room) settingsMsgLocked() []byte {
	b, _ := json.Marshal(map[string]any{"type": "settings", "settings": r.settings, "zones": r.settings.FloorPlan.ids()})
	return b
}

// updateSettings validates and applies a patch, resets zones that no longer
// exist in the layout, and broadcasts settings to every client.
func (r *room) updateSettings(p SettingsPatch) (Settings, error) {
	r.mu.Lock()
	ns, err := applySettings(r.settings, p)
	if err != nil {
		r.mu.Unlock()
		return Settings{}, err
	}
	r.settings = ns
	for c := range r.clients {
		if c.role == "audience" {
			z := c.zone.Load().(string)
			if !zoneInLayout(ns, z) {
				c.zone.Store("")
			}
		}
	}
	r.touch()
	msg := r.settingsMsgLocked()
	clients := r.snapshotLocked()
	r.mu.Unlock()
	for _, c := range clients {
		c.sendCtrl(msg)
	}
	r.broadcastCounts()
	return ns, nil
}

func defaultZonePrograms() map[string]ZoneProgram {
	pal := []string{"#FF2D55", "#FFD60A", "#30D158", "#0A84FF", "#BF5AF2", "#FF9F0A"}
	m := map[string]ZoneProgram{}
	i := 0
	for _, p := range []string{"zones4", "zones6", "grid"} {
		for _, z := range ZonesFor(p) {
			m[z] = ZoneProgram{Effect: "solid", Color: pal[i%len(pal)], Color2: "#FFFFFF", BPM: 60, Hz: 2, Speed: 1}
			i++
		}
	}
	return m
}

func validateZoneProgram(z string, zp ZoneProgram) (ZoneProgram, error) {
	switch zp.Effect {
	case "solid", "pulse", "strobe", "twinkle", "blackout":
	default:
		return zp, verr("구역 " + z + ": 효과는 solid, pulse, strobe, twinkle, blackout만 가능합니다")
	}
	if zp.Effect == "blackout" {
		zp.Color = "#000000"
	} else if zp.Color == "" {
		zp.Color = "#FFFFFF"
	}
	if err := checkColor("구역 "+z, zp.Color); err != nil {
		return zp, err
	}
	zp.Color = strings.ToUpper(zp.Color)
	if zp.Color2 != "" {
		if err := checkColor("구역 "+z+" 보조", zp.Color2); err != nil {
			return zp, err
		}
		zp.Color2 = strings.ToUpper(zp.Color2)
	}
	if zp.BPM == 0 {
		zp.BPM = 60
	}
	if !finite(zp.BPM) || zp.BPM < 10 || zp.BPM > 240 {
		return zp, verr("구역 " + z + ": BPM은 10~240 범위여야 합니다")
	}
	if zp.Hz == 0 {
		zp.Hz = 2
	}
	if !finite(zp.Hz) || zp.Hz <= 0 || zp.Hz > MaxStrobeHz {
		return zp, verr("구역 " + z + ": 스트로브 주파수는 0 초과 3.0Hz 이하여야 합니다")
	}
	if zp.Speed == 0 {
		zp.Speed = 1
	}
	if !finite(zp.Speed) || zp.Speed < 0.1 || zp.Speed > 5 {
		return zp, verr("구역 " + z + ": 속도는 0.1~5 범위여야 합니다")
	}
	return zp, nil
}
