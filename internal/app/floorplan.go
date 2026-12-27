package app

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Rect is a normalized rectangle in percentage coordinates (0..100).
type Rect struct {
	Label string  `json:"label"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	W     float64 `json:"w"`
	H     float64 `json:"h"`
}

// ZoneRect is one zone block of a floor plan.
type ZoneRect struct {
	ID    string  `json:"id"`
	Label string  `json:"label"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	W     float64 `json:"w"`
	H     float64 `json:"h"`
}

// FloorPlan is the unified coordinate description of stage + zones.
type FloorPlan struct {
	Stage Rect       `json:"stage"`
	Zones []ZoneRect `json:"zones"`
}

const maxZones = 32

var zoneIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,12}$`)

func topStage() Rect { return Rect{Label: "무대 / STAGE", X: 10, Y: 2, W: 80, H: 12} }

func gridPlan(rows, cols int, top, bottom float64, id func(r, c int) string, label func(r, c int) string) FloorPlan {
	fp := FloorPlan{Stage: topStage()}
	gap := 2.0
	cw := (100 - gap*float64(cols+1)) / float64(cols)
	ch := (bottom - top - gap*float64(rows-1)) / float64(rows)
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			fp.Zones = append(fp.Zones, ZoneRect{
				ID: id(r, c), Label: label(r, c),
				X: gap + float64(c)*(cw+gap), Y: top + float64(r)*(ch+gap), W: cw, H: ch,
			})
		}
	}
	return fp
}

// PresetFloorPlan returns the coordinate floor plan for a built-in preset.
func PresetFloorPlan(preset string) FloorPlan {
	switch canonicalPreset(preset) {
	case "zones6":
		rows := []string{"A", "B"}
		return gridPlan(2, 3, 18, 98, func(r, c int) string { return fmt.Sprintf("%s%d", rows[r], c+1) }, func(r, c int) string { return fmt.Sprintf("%s%d", rows[r], c+1) })
	case "grid":
		return gridPlan(4, 4, 18, 98, func(r, c int) string { return fmt.Sprintf("R%dC%d", r+1, c+1) }, func(r, c int) string { return fmt.Sprintf("%d-%d", r+1, c+1) })
	case "thrust":
		// 돌출 T형 무대: vertical runway in the middle, audience blocks around it.
		return FloorPlan{
			Stage: Rect{Label: "돌출 무대", X: 40, Y: 2, W: 20, H: 70},
			Zones: []ZoneRect{
				{ID: "L1", Label: "좌측 앞", X: 2, Y: 18, W: 36, H: 26},
				{ID: "R1", Label: "우측 앞", X: 62, Y: 18, W: 36, H: 26},
				{ID: "L2", Label: "좌측 뒤", X: 2, Y: 46, W: 36, H: 26},
				{ID: "R2", Label: "우측 뒤", X: 62, Y: 46, W: 36, H: 26},
				{ID: "BACK", Label: "중앙 뒤", X: 2, Y: 74, W: 96, H: 24},
			},
		}
	default:
		subs := [][]string{{"A", "앞좌"}, {"B", "앞우"}, {"C", "뒤좌"}, {"D", "뒤우"}}
		fp := gridPlan(2, 2, 18, 98, func(r, c int) string { return subs[r*2+c][0] }, func(r, c int) string { return subs[r*2+c][0] + " " + subs[r*2+c][1] })
		return fp
	}
}

func canonicalPreset(p string) string {
	switch p {
	case "4zone":
		return "zones4"
	case "6zone":
		return "zones6"
	case "grid4x4":
		return "grid"
	}
	return p
}

func (fp FloorPlan) clone() FloorPlan {
	c := fp
	c.Zones = append([]ZoneRect(nil), fp.Zones...)
	return c
}

func (fp FloorPlan) ids() []string {
	out := make([]string, 0, len(fp.Zones))
	for _, z := range fp.Zones {
		out = append(out, z.ID)
	}
	return out
}

func finiteN(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func checkRect(name string, x, y, w, h float64) error {
	for _, v := range []float64{x, y, w, h} {
		if !finiteN(v) {
			return verr(name + ": 좌표가 올바르지 않습니다")
		}
	}
	if x < 0 || x >= 100 || y < 0 || y >= 100 {
		return verr(name + ": 위치는 0 이상 100 미만이어야 합니다")
	}
	if w < 5 || w > 100 || h < 5 || h > 100 {
		return verr(name + ": 크기는 5~100 범위여야 합니다")
	}
	if x+w > 100.0001 || y+h > 100.0001 {
		return verr(name + ": 영역을 벗어났습니다")
	}
	return nil
}

func validLabel(name, l string, max int) (string, error) {
	l = strings.TrimSpace(l)
	if l == "" || utf8.RuneCountInString(l) > max {
		return "", verr(fmt.Sprintf("%s 이름은 1~%d자여야 합니다", name, max))
	}
	for _, r := range l {
		if unicode.IsControl(r) {
			return "", verr(name + " 이름에 제어 문자를 쓸 수 없습니다")
		}
	}
	return l, nil
}

// validateFloorPlan strictly validates a custom floor plan.
func validateFloorPlan(fp FloorPlan) (FloorPlan, error) {
	out := fp.clone()
	if out.Stage.Label == "" {
		out.Stage.Label = "무대"
	}
	l, err := validLabel("무대", out.Stage.Label, 20)
	if err != nil {
		return fp, err
	}
	out.Stage.Label = l
	if err := checkRect("무대", out.Stage.X, out.Stage.Y, out.Stage.W, out.Stage.H); err != nil {
		return fp, err
	}
	if len(out.Zones) < 1 || len(out.Zones) > maxZones {
		return fp, verr("구역은 1~32개여야 합니다")
	}
	seen := map[string]bool{}
	for i := range out.Zones {
		z := &out.Zones[i]
		if !zoneIDRe.MatchString(z.ID) {
			return fp, verr("구역 코드는 영문·숫자·_- 1~12자여야 합니다")
		}
		if seen[z.ID] {
			return fp, verr("구역 코드가 중복되었습니다: " + z.ID)
		}
		seen[z.ID] = true
		lb, err := validLabel("구역 "+z.ID, z.Label, 20)
		if err != nil {
			return fp, err
		}
		z.Label = lb
		if err := checkRect("구역 "+z.ID, z.X, z.Y, z.W, z.H); err != nil {
			return fp, err
		}
	}
	return out, nil
}

// canonicalZone maps a user-supplied zone to the room's zone id: exact match
// first, then unique case-insensitive match. Returns ok=false if unknown.
func canonicalZone(st Settings, z string) (string, bool) {
	z = strings.TrimSpace(z)
	if z == "" {
		return "", true
	}
	ids := st.FloorPlan.ids()
	if len(ids) == 0 {
		ids = ZonesFor(st.LayoutPreset)
	}
	for _, id := range ids {
		if id == z {
			return id, true
		}
	}
	found := ""
	n := 0
	for _, id := range ids {
		if strings.EqualFold(id, z) {
			found = id
			n++
		}
	}
	if n == 1 {
		return found, true
	}
	return "", false
}
