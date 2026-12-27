package app

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Settings is the admin-controlled room configuration, broadcast to all clients.
type Settings struct {
	Title            string    `json:"title"`
	LayoutMode       string    `json:"layoutMode"`   // unified | floorplan
	LayoutPreset     string    `json:"layoutPreset"` // zones4 | zones6 | grid
	QRStrategy       string    `json:"qrStrategy"`   // single | per_zone
	AllowZoneSwitch  bool      `json:"allowZoneSwitch"`
	AutoHideHud      bool      `json:"autoHideHud"`
	ShowStandbyGuide bool      `json:"showStandbyGuide"`
	Revision         uint64    `json:"revision"`
	FloorPlan        FloorPlan `json:"floorPlan"`
}

// SettingsPatch carries partial updates (nil = unchanged).
type SettingsPatch struct {
	Title            *string    `json:"title,omitempty"`
	LayoutMode       *string    `json:"layoutMode,omitempty"`
	LayoutPreset     *string    `json:"layoutPreset,omitempty"`
	QRStrategy       *string    `json:"qrStrategy,omitempty"`
	AllowZoneSwitch  *bool      `json:"allowZoneSwitch,omitempty"`
	AutoHideHud      *bool      `json:"autoHideHud,omitempty"`
	ShowStandbyGuide *bool      `json:"showStandbyGuide,omitempty"`
	FloorPlan        *FloorPlan `json:"floorPlan,omitempty"`
	CustomLayout     *FloorPlan `json:"customLayout,omitempty"`
}

func defaultSettings() Settings {
	return Settings{
		Title: "라이트쇼 테스트 행사", LayoutMode: "floorplan", LayoutPreset: "zones4", QRStrategy: "single",
		AllowZoneSwitch: true, AutoHideHud: true, ShowStandbyGuide: true,
		FloorPlan: PresetFloorPlan("zones4"),
	}
}

// ZonesFor returns the zone ids of a layout preset.
func ZonesFor(preset string) []string {
	switch preset {
	case "zones6":
		return []string{"A1", "A2", "A3", "B1", "B2", "B3"}
	case "grid":
		var out []string
		for r := 1; r <= 4; r++ {
			for c := 1; c <= 4; c++ {
				out = append(out, fmt.Sprintf("R%dC%d", r, c))
			}
		}
		return out
	default:
		return []string{"A", "B", "C", "D"}
	}
}

var allZoneIDs = func() map[string]bool {
	m := map[string]bool{}
	for _, p := range []string{"zones4", "zones6", "grid"} {
		for _, z := range ZonesFor(p) {
			m[z] = true
		}
	}
	return m
}()

// zoneInLayout reports whether z is a valid zone for the settings ("" = 미지정 always ok).
func zoneInLayout(st Settings, z string) bool {
	_, ok := canonicalZone(st, z)
	return ok
}

// knownZoneID accepts ids of any built-in preset or any syntactically valid custom id.
func knownZoneID(z string) bool { return allZoneIDs[z] || zoneIDRe.MatchString(z) }

func validTitle(t string) (string, error) {
	t = strings.TrimSpace(t)
	if t == "" || utf8.RuneCountInString(t) > 40 {
		return "", verr("행사명은 1~40자여야 합니다")
	}
	for _, r := range t {
		if unicode.IsControl(r) {
			return "", verr("행사명에 제어 문자를 쓸 수 없습니다")
		}
	}
	return t, nil
}

func applySettings(prev Settings, p SettingsPatch) (Settings, error) {
	s := prev
	if p.Title != nil {
		t, err := validTitle(*p.Title)
		if err != nil {
			return prev, err
		}
		s.Title = t
	}
	if p.LayoutMode != nil {
		if *p.LayoutMode != "unified" && *p.LayoutMode != "floorplan" {
			return prev, verr("입장 방식은 unified 또는 floorplan 이어야 합니다")
		}
		s.LayoutMode = *p.LayoutMode
	}
	if p.LayoutPreset != nil {
		cp := canonicalPreset(*p.LayoutPreset)
		switch cp {
		case "zones4", "zones6", "grid", "thrust":
			s.FloorPlan = PresetFloorPlan(cp)
		case "custom":
			if p.FloorPlan == nil && p.CustomLayout == nil && prev.LayoutPreset != "custom" {
				// start custom editing from the current plan
				s.FloorPlan = prev.FloorPlan.clone()
			}
		default:
			return prev, verr("배치도 유형이 올바르지 않습니다")
		}
		s.LayoutPreset = cp
	}
	if p.QRStrategy != nil {
		if *p.QRStrategy != "single" && *p.QRStrategy != "per_zone" {
			return prev, verr("QR 방식은 single 또는 per_zone 이어야 합니다")
		}
		s.QRStrategy = *p.QRStrategy
	}
	if p.AllowZoneSwitch != nil {
		s.AllowZoneSwitch = *p.AllowZoneSwitch
	}
	if p.AutoHideHud != nil {
		s.AutoHideHud = *p.AutoHideHud
	}
	if p.ShowStandbyGuide != nil {
		s.ShowStandbyGuide = *p.ShowStandbyGuide
	}
	fp := p.FloorPlan
	if fp == nil {
		fp = p.CustomLayout
	}
	if fp != nil {
		v, err := validateFloorPlan(*fp)
		if err != nil {
			return prev, err
		}
		s.FloorPlan = v
		s.LayoutPreset = "custom"
	}
	if len(s.FloorPlan.Zones) == 0 {
		s.FloorPlan = PresetFloorPlan(s.LayoutPreset)
	}
	s.Revision = prev.Revision + 1
	return s, nil
}
