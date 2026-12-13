package mediaengine

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/audiofacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// A cold start never waits for measurement. A later ready plan can use the result.
func TestColdMusicStartsWhileMeasurementRuns(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	m := &measuredMusic{done: make(chan struct{})}
	var e Engine
	e.music.Put("track\x000\x000", m)
	got, ok := e.measured(ctx, 1, "track", db.FileOnDisk{})
	if got != m || ok {
		t.Fatal("a pending measurement must be returned without waiting")
	}
	close(m.done)
	got, ok = e.measured(ctx, 1, "track", db.FileOnDisk{})
	if got != m || !ok {
		t.Fatal("the completed result was not available to the next plan")
	}
}

func TestMusicPlanCUESliceGainEnvelopeAndFirstPlayWait(t *testing.T) {
	ctx := context.Background()
	startMS, endMS := int64(10_000), int64(40_000)
	place := db.FileOnDisk{Path: "/music/album.flac", Size: 20 << 20, ModifiedNS: 100}
	musicKey := "/music/album.flac\x0020971520\x00100"
	loudKey := "/music/album.flac\x0020971520\x00100\x0010000\x0040000"

	m := &measuredMusic{
		done: make(chan struct{}),
		facts: audiofacts.Facts{
			Container: "flac", Codec: "flac", SampleRate: 44100, Channels: 2, BitDepth: 16,
			RawFrames: 44100 * 120, DurationFrames: 44100 * 120, TrimSource: "flac",
		},
	}

	l := &measuredLoudness{
		done:    make(chan struct{}),
		summary: `{"integratedLUFS":-14,"truePeakLinear":0.8,"envelopeIntervalMs":100,"startEnvelopeLUFS":[-30,-18],"endEnvelopeLUFS":[-18,-35]}`,
	}
	close(l.done)

	var e Engine
	e.music.Put(musicKey, m)
	e.loudness.Put(loudKey, l)
	dev := streaming.CapabilityDocument{
		AudioDecode: []streaming.ClientAudioDecode{{Codec: "flac", Containers: []string{"flac"}, MaxSampleRate: 96000, MaxBitDepth: 24}},
	}
	r := playback.PlanRequest{
		Item: db.PlaybackItem{Kind: db.KindTrack},
		Version: db.PlaybackVersion{
			Version: db.Version{
				PublicID: "v1",
				Parts:    []db.Part{{FileID: 1, StartMS: &startMS, EndMS: &endMS}},
			},
			FileID: 1,
		},
	}
	req := streaming.PlanRequest{Device: &dev, Settings: streaming.DefaultDeliveryConfiguration()}
	facts := mediafacts.Facts{
		Duration: 120,
		Tags:     map[string]string{"replaygain_track_gain": "-5.5 dB"},
	}

	// Normal play start must never block waiting for an unmeasured track.
	started := time.Now()
	if plan := e.musicPlan(ctx, r, req, place.Path, place, 0, facts, true); plan != nil {
		t.Fatalf("expected unmeasured cold start to return nil immediately, got %+v", plan)
	}
	if elapsed := time.Since(started); elapsed > 50*time.Millisecond {
		t.Fatalf("unmeasured musicPlan blocked for %v (want <50ms)", elapsed)
	}

	// Preparing a future track may wait for the measurement, and once done
	// subsequent plays receive the gapless plan with CUE slice, ReplayGain, and envelope.
	go func() {
		time.Sleep(10 * time.Millisecond)
		close(m.done)
	}()
	r.PrepareAudio = true
	plan := e.musicPlan(ctx, r, req, place.Path, place, 0, facts, true)
	if plan == nil {
		t.Fatal("expected gapless musicPlan when PrepareAudio waits for measurement")
	}
	var render streaming.AudioPlan
	if err := json.Unmarshal(plan.AudioRender, &render); err != nil {
		t.Fatal(err)
	}
	// Verify CUE slice: 10s..40s -> StartFrames = 441000, DurationFrames = 30*44100 = 1323000.
	if render.Trim == nil || render.Trim.StartFrames != 441000 || render.DurationFrames != 30*44100 {
		t.Fatalf("CUE slice not applied: trim=%+v durationFrames=%d", render.Trim, render.DurationFrames)
	}
	// Verify ReplayGain tag applied immediately.
	if render.Gain == nil || render.Gain.Source != "tags" || render.Gain.TrackDB == nil || *render.Gain.TrackDB != -5.5 {
		t.Fatalf("expected ReplayGain tag in AudioPlan: %+v", render.Gain)
	}
	// Verify Sweet Fade loudness envelope passed through.
	if render.LoudnessEnvelope == nil || render.LoudnessEnvelope.IntervalMs != 100 || len(render.LoudnessEnvelope.StartLUFS) != 2 {
		t.Fatalf("expected Sweet Fade envelope in AudioPlan: %+v", render.LoudnessEnvelope)
	}
}
