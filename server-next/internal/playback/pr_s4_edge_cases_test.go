package playback

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestAskedQualityStepDownWhenCurrentIDMissingFromMenu(t *testing.T) {
	menu := []QualityOption{
		{Mode: QualityOriginal},
		{Mode: QualityAutomatic},
		{Mode: QualityFixed, ID: "1080p-high", MaxHeight: 1080, MaxVideoBitrateKbps: 20000, SameAsOriginal: true},
		{Mode: QualityFixed, ID: "1080p-low", MaxHeight: 1080, MaxVideoBitrateKbps: 8000},
		{Mode: QualityFixed, ID: "720p-high", MaxHeight: 720, MaxVideoBitrateKbps: 4000},
		{Mode: QualityFixed, ID: "720p-low", MaxHeight: 720, MaxVideoBitrateKbps: 2000},
		{Mode: QualityFixed, ID: "480p", MaxHeight: 480, MaxVideoBitrateKbps: 1500},
		{Mode: QualityFixed, ID: "240p", MaxHeight: 240, MaxVideoBitrateKbps: 500},
	}

	cases := []struct {
		name    string
		current Quality
		step    string
		wantID  string
	}{
		{"original steps down to widest non-same rung", Quality{Mode: QualityOriginal}, "down", "1080p-low"},
		{"custom limit 6000kbps steps down to 720p-high (4000)", Quality{Mode: QualityLimit, MaxVideoBitrateKbps: 6000}, "down", "720p-high"},
		{"non-menu ID matching 4000kbps steps down to 720p-low (2000)", Quality{Mode: QualityFixed, ID: "legacy-4m", MaxVideoBitrateKbps: 4000}, "down", "720p-low"},
		{"same-as-original ID 1080p-high steps down to 1080p-low", Quality{Mode: QualityAutomatic, ID: "1080p-high", MaxVideoBitrateKbps: 20000}, "down", "1080p-low"},
		{"limit below bottom rung stays at lowest rung 240p", Quality{Mode: QualityLimit, MaxVideoBitrateKbps: 300}, "down", "240p"},
		{"height-only limit 720p steps down to 480p", Quality{Mode: QualityLimit, MaxHeight: 720}, "down", "480p"},
		{"custom limit 6000kbps steps up to 1080p-low (8000)", Quality{Mode: QualityLimit, MaxVideoBitrateKbps: 6000}, "up", "1080p-low"},
		{"custom limit 10000kbps steps up to original", Quality{Mode: QualityLimit, MaxVideoBitrateKbps: 10000}, "up", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := askedQuality(Quality{Mode: QualityAutomatic, Step: tc.step}, tc.current, menu)
			if err != nil {
				t.Fatalf("askedQuality err: %v", err)
			}
			if got.ID != tc.wantID {
				t.Fatalf("step %s from %+v: got ID %q (%+v), want %q", tc.step, tc.current, got.ID, got, tc.wantID)
			}
		})
	}
}

type pinningSpyEngine struct {
	mu         sync.Mutex
	planReqs   []PlanRequest
	nextPlayer string
	audioErr   error
	started    int
}

func (e *pinningSpyEngine) CheckCapabilities(json.RawMessage) error { return nil }

func (e *pinningSpyEngine) Qualities(db.PlaybackVersion, db.ItemKind, string) []QualityOption {
	return []QualityOption{
		{Mode: QualityOriginal},
		{Mode: QualityAutomatic},
		{Mode: QualityFixed, ID: "720p-high", MaxHeight: 720, MaxVideoBitrateKbps: 4000, MaxAudioBitrateKbps: 128},
	}
}

func (e *pinningSpyEngine) Plan(r PlanRequest) (Plan, error) {
	e.mu.Lock()
	e.planReqs = append(e.planReqs, r)
	player := e.nextPlayer
	if r.Engine != "" {
		player = r.Engine
	}
	if player == "" {
		player = "mpv"
	}
	audioErr := e.audioErr
	e.mu.Unlock()
	if audioErr != nil && r.Choice.AudioTrackID != "" {
		return Plan{}, audioErr
	}
	strategy := StrategyOriginal
	mode := "direct"
	if r.Choice.Quality.Mode == QualityFixed || len(r.Failures) > 0 {
		strategy = StrategyVideoConverted
		mode = "stream"
	}
	return Plan{
		Key:          fmt.Sprintf("%s-%s-%s-%s-%s", player, strategy, r.Choice.Quality.ID, r.Choice.AudioTrackID, r.Choice.SubtitleTrackID),
		Mode:         mode,
		Player:       player,
		Route:        RouteOriginal,
		Strategy:     strategy,
		VideoCodec:   "h264",
		AudioCodec:   "aac",
		Container:    "mkv",
		Quality:      r.Choice.Quality,
		AudioTrackID: r.Choice.AudioTrackID,
		Video:        &Decision{Action: "direct"},
		Audio:        &Decision{Action: "direct"},
	}, nil
}

func (e *pinningSpyEngine) Start(_ context.Context, r StartRequest) (Stream, error) {
	e.mu.Lock()
	e.started++
	grant := fmt.Sprintf("grant-%d", e.started)
	e.mu.Unlock()
	return Stream{Grant: grant, URL: "/v1/media/" + grant + "/file", Mode: r.Plan.Mode}, nil
}

func (e *pinningSpyEngine) Stop(string)                         {}
func (e *pinningSpyEngine) Ready(context.Context, string) error { return nil }

func TestMidSessionReplanPinsEngineExceptOnFailureOrExplicitReplan(t *testing.T) {
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "pin.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })

	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	state, err := d.CreateOwner(ctx, db.NewOwner{
		Username:     "owner",
		PasswordHash: "hash",
		ProfileName:  "Main",
		Now:          now,
		Session: db.NewSession{
			RefreshHash: "refresh-pin",
			ExpiresAt:   now.Add(24 * time.Hour),
			AtHome:      true,
			Device:      db.DeviceInfo{InstallationID: strings.Repeat("b", 32), Name: "TV", Platform: "androidtv"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{"/movies"})
	if err != nil {
		t.Fatal(err)
	}
	age := 12
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef:    db.FileRef{Name: "pin.mkv"},
			Role:       db.FileMedia,
			Size:       10 << 20,
			Container:  "mkv",
			DurationMS: 3_600_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Language: "ja"},
				{Kind: db.StreamSubtitle, Codec: "subrip", Language: "en"},
			},
		}},
		Items: []db.ImportItem{{
			Kind:      db.KindMovie,
			Keys:      []db.ItemKey{{Kind: db.KeyFile, Key: "pin"}},
			Title:     "Pin Film",
			RatingAge: &age,
			Versions:  []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "pin.mkv"}}}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, state.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v %v", profiles, err)
	}
	viewer := db.Viewer{UserID: state.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("items: %+v %v", page.Items, err)
	}
	itemID := page.Items[0].PublicID

	eng := &pinningSpyEngine{nextPlayer: "mpv"}
	svc := New(d, eng, eng, slog.Default(), func() time.Time { return now })
	caller := Caller{Viewer: viewer, SignInID: state.ID, AtHome: true}

	sess, _, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "start-pin", Hash: "h1", ItemID: itemID})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "mpv" {
		t.Fatalf("initial player = %q, want mpv", sess.Plan.Player)
	}

	// Non-failure mid-session track, quality, and subtitle changes pin engine to "mpv".
	eng.mu.Lock()
	eng.nextPlayer = "native" // would flip to native if not pinned
	eng.mu.Unlock()

	audio2 := "2"
	sess, err = svc.Change(ctx, sess.ID, caller, Change{Ask: Ask{Audio: &audio2}})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "mpv" {
		t.Fatalf("mid-session audio change flipped player to %q, want pinned mpv", sess.Plan.Player)
	}

	q720 := Quality{Mode: QualityFixed, ID: "720p-high"}
	sess, err = svc.Change(ctx, sess.ID, caller, Change{Ask: Ask{Quality: &q720}})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "mpv" {
		t.Fatalf("mid-session quality change flipped player to %q, want pinned mpv", sess.Plan.Player)
	}

	sub3 := "3"
	sess, err = svc.Change(ctx, sess.ID, caller, Change{Ask: Ask{Subtitle: &sub3}})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "mpv" {
		t.Fatalf("mid-session subtitle change flipped player to %q, want pinned mpv", sess.Plan.Player)
	}

	// Explicit Replan leaves engine unconstrained (can switch to native).
	sess, err = svc.Change(ctx, sess.ID, caller, Change{Replan: true})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "native" {
		t.Fatalf("explicit Replan stayed pinned to %q, want unconstrained native", sess.Plan.Player)
	}

	// Failure recovery leaves engine unconstrained (can switch back to mpv).
	eng.mu.Lock()
	eng.nextPlayer = "mpv"
	eng.mu.Unlock()
	sess, err = svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: sess.Generation}})
	if err != nil {
		t.Fatal(err)
	}
	if sess.Plan.Player != "mpv" {
		t.Fatalf("failure recovery stayed pinned to %q, want unconstrained mpv", sess.Plan.Player)
	}

	// Explicit audio track error from planner is preserved rather than ignored.
	eng.mu.Lock()
	eng.audioErr = &Invalid{Field: "audio.trackId", Message: "This version has no such audio track."}
	eng.mu.Unlock()
	audio1 := "1"
	_, err = svc.Change(ctx, sess.ID, caller, Change{Ask: Ask{Audio: &audio1}})
	var inv *Invalid
	if !errors.As(err, &inv) || inv.Field != "audio.trackId" {
		t.Fatalf("expected audio.trackId Invalid error to be preserved, got %v", err)
	}
}
