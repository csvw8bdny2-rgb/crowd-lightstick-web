package app

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"time"
)

// Optional room persistence (ROOM_STATE_FILE). Used by the desktop app so that an
// embedded-server restart during a live show keeps the same room code, operator
// token, settings, cues and current lighting state. Audience phones reconnect to
// the same QR / room code.

type persistedRoom struct {
	Code       string    `json:"code"`
	Token      string    `json:"token"`
	State      State     `json:"state"`
	Cues       []Cue     `json:"cues"`
	Settings   Settings  `json:"settings"`
	LastActive time.Time `json:"lastActive"`
}

type persistedFile struct {
	Version int             `json:"version"`
	SavedAt time.Time       `json:"savedAt"`
	Rooms   []persistedRoom `json:"rooms"`
}

func (s *Server) stateFile() string { return os.Getenv("ROOM_STATE_FILE") }

func (s *Server) snapshotRooms() persistedFile {
	out := persistedFile{Version: 1, SavedAt: time.Now()}
	s.hub.mu.Lock()
	rooms := make([]*room, 0, len(s.hub.rooms))
	for _, r := range s.hub.rooms {
		rooms = append(rooms, r)
	}
	s.hub.mu.Unlock()
	for _, r := range rooms {
		r.mu.Lock()
		if !r.closed {
			out.Rooms = append(out.Rooms, persistedRoom{Code: r.code, Token: r.token, State: r.state.clone(), Cues: append([]Cue(nil), r.cues...), Settings: r.settings, LastActive: r.lastActive})
		}
		r.mu.Unlock()
	}
	return out
}

func (s *Server) saveRooms() {
	path := s.stateFile()
	if path == "" {
		return
	}
	data, err := json.Marshal(s.snapshotRooms())
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		log.Printf("room state save failed: %v", err)
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		log.Printf("room state rename failed: %v", err)
	}
}

func (s *Server) loadRooms() {
	path := s.stateFile()
	if path == "" {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var pf persistedFile
	if err := json.Unmarshal(data, &pf); err != nil {
		log.Printf("room state unreadable, ignoring: %v", err)
		return
	}
	now := time.Now()
	n := 0
	s.hub.mu.Lock()
	for _, pr := range pf.Rooms {
		if !ValidRoomCode(pr.Code) || pr.Token == "" {
			continue
		}
		if now.Sub(pr.LastActive) > s.hub.idleTTL {
			continue
		}
		if _, exists := s.hub.rooms[pr.Code]; exists {
			continue
		}
		st := pr.Settings
		if len(st.FloorPlan.Zones) == 0 {
			st = defaultSettings()
		}
		r := &room{code: pr.Code, token: pr.Token, state: pr.State, cues: pr.Cues, clients: map[*client]struct{}{}, lastActive: now, settings: st}
		if r.cues == nil {
			r.cues = defaultCues()
		}
		if r.state.Effect == "" {
			r.state = defaultState(now.UnixMilli())
		}
		r.stateMsg = r.buildStateMsgLocked(now.UnixMilli())
		s.hub.rooms[pr.Code] = r
		n++
	}
	s.hub.mu.Unlock()
	if n > 0 {
		log.Printf("restored %d room(s) from %s", n, path)
	}
}
