package mediaengine

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func loadDeviceProfile(tb testing.TB, name string) json.RawMessage {
	tb.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "streaming", "profiles", name+".json"))
	if err != nil {
		tb.Fatal(err)
	}
	var doc struct {
		Document json.RawMessage `json:"document"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Document) == 0 {
		tb.Fatalf("profile %s invalid: %v", name, err)
	}
	return doc.Document
}

func waitForPersistedPlaybackFacts(t *testing.T, d *db.DB, fileID int64, check func(mediafacts.Facts) bool) mediafacts.Facts {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(5 * time.Second)
	for {
		place, err := d.FileOnDisk(ctx, fileID)
		if err == nil && place.PlaybackFacts != "" {
			if decoded, ok := mediafacts.DecodePlaybackFacts(place.PlaybackFacts, place.Size, place.ModifiedNS); ok && (check == nil || check(decoded)) {
				return decoded
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for persisted playbackFacts on file %d (err=%v)", fileID, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestFactsLRUEvictionPreservesHotEntriesWithoutClearCliff(t *testing.T) {
	c := lruCache[mediafacts.Facts]{cap: defaultFactsCacheCap}
	for i := 0; i < defaultFactsCacheCap; i++ {
		c.Put(fmt.Sprintf("file-%d", i), mediafacts.Facts{Container: "mp4", Duration: float64(i + 1)})
	}
	if c.Len() != defaultFactsCacheCap {
		t.Fatalf("len=%d, want %d", c.Len(), defaultFactsCacheCap)
	}

	// Touch file-0 so it becomes most-recently-used; file-1 is now the oldest LRU entry.
	if got, ok := c.Get("file-0"); !ok || got.Duration != 1 {
		t.Fatalf("expected file-0 hit, got %+v ok=%v", got, ok)
	}

	// Adding one more entry must evict ONLY file-1, never wipe the cache via clear().
	c.Put("file-new", mediafacts.Facts{Container: "matroska", Duration: 9999})
	if c.Len() != defaultFactsCacheCap {
		t.Fatalf("after 1 eviction len=%d, want %d (must not clear whole cache)", c.Len(), defaultFactsCacheCap)
	}
	if _, ok := c.Peek("file-1"); ok {
		t.Fatal("expected oldest LRU entry file-1 to be evicted")
	}
	if _, ok := c.Peek("file-0"); !ok {
		t.Fatal("hot MRU entry file-0 was evicted")
	}
	if _, ok := c.Peek("file-2"); !ok {
		t.Fatal("non-LRU entry file-2 was unexpectedly wiped")
	}
	if _, ok := c.Peek("file-new"); !ok {
		t.Fatal("newly inserted entry file-new missing")
	}
}

func TestDBHydratedPlanSpawnsZeroFFprobeAndDirectPlaySkipsCadence(t *testing.T) {
	ffmpeg, realProbe := decodertest.QualifiedFFmpeg(t), decodertest.QualifiedFFprobe(t)
	missingProbe := filepath.Join(t.TempDir(), "must-not-run-ffprobe")
	ctx := context.Background()

	root := t.TempDir()
	film := filepath.Join(root, "Fast Film (2024)", "Fast Film (2024).mp4")
	if err := os.MkdirAll(filepath.Dir(film), 0o755); err != nil {
		t.Fatal(err)
	}
	// Make a small 360p H.264/AAC MP4 whose avg_frame_rate differs from r_frame_rate
	// so needsFrameCadenceInspection returns true on the raw header probe.
	if out, err := exec.Command(ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=60", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "2", "-vf", "select='lt(mod(t,1),0.5)+not(mod(n,3))'", "-fps_mode", "vfr", "-pix_fmt", "yuv420p",
		"-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", film).CombinedOutput(); err != nil {
		t.Fatalf("creating film fixture: %v\n%s", err, out)
	}

	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (&scan.Scanner{DB: d, Prober: scan.FileProber{}}).Scan(ctx, lib); err != nil {
		t.Fatal(err)
	}
	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Main", Now: time.Now(),
		Session: db.NewSession{RefreshHash: "r1", ExpiresAt: time.Now().Add(time.Hour), AtHome: true,
			Device: db.DeviceInfo{InstallationID: strings.Repeat("b", 32), Name: "Browser", Platform: "web"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v %v", profiles, err)
	}
	viewer := db.Viewer{UserID: owner.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("items: %+v %v", page.Items, err)
	}
	item, err := d.PlaybackItem(ctx, viewer, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}

	eng, err := New(ctx, d, Options{Folder: filepath.Join(t.TempDir(), "transcodes"), FFmpeg: ffmpeg, FFprobe: realProbe})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Shutdown(context.Background())

	chromium := loadDeviceProfile(t, "chromium")
	directReq := playback.PlanRequest{
		Item:         item,
		Version:      item.Versions[0],
		Capabilities: chromium,
		Choice:       playback.Choice{Quality: playback.Quality{Mode: playback.QualityOriginal}},
		Network:      playback.NetworkLocal,
	}

	// 1. Cold Direct Play: runs header probe once, skips 240-frame cadence decode completely.
	plan, err := eng.Plan(directReq)
	if err != nil {
		t.Fatalf("cold Direct Play Plan: %v", err)
	}
	if plan.Mode != "direct" || plan.Route != playback.RouteOriginal {
		t.Fatalf("expected Direct Play, got %+v", plan)
	}
	persisted := waitForPersistedPlaybackFacts(t, d, item.Versions[0].FileID, nil)
	if persisted.FrameCadenceChecked || persisted.FrameHDRChecked {
		t.Fatalf("Direct Play must skip cadence/HDR frame decode, got HDR=%v Cadence=%v", persisted.FrameHDRChecked, persisted.FrameCadenceChecked)
	}
	preVideo := streaming.SourceFromFacts(streaming.FileFacts{Streams: persisted.Streams}).Video
	if !needsFrameCadenceInspection(preVideo) {
		t.Fatalf("fixture did not satisfy needsFrameCadenceInspection: %+v", preVideo)
	}

	// 2. Simulate restart / LRU eviction by clearing e.facts and replacing ffprobe with a
	//    missing binary: DB-hydrated Direct Play must succeed with 0 ffprobe calls and 0 DB writes.
	eng.mu.Lock()
	eng.facts.Clear()
	eng.mu.Unlock()
	eng.probe.Binary = missingProbe
	committed := d.NextCommit()

	plan2, err := eng.Plan(directReq)
	if err != nil {
		t.Fatalf("DB-hydrated Direct Play Plan tried to spawn ffprobe: %v", err)
	}
	if plan2.Mode != "direct" || plan2.Route != playback.RouteOriginal {
		t.Fatalf("expected Direct Play from DB hydration, got %+v", plan2)
	}
	select {
	case <-committed:
		t.Fatal("DB-hydrated Plan acquired a SQLite write lock")
	default:
	}

	// 3. Preview (playback-options) for a transcode quality must ALSO skip 240-frame cadence probe.
	transcodeReq := directReq
	transcodeReq.Choice.Quality = playback.Quality{Mode: playback.QualityFixed, ID: "240p", MaxHeight: 240, MaxVideoBitrateKbps: 400}
	previewReq := transcodeReq
	previewReq.Preview = true
	if _, err := eng.Plan(previewReq); err != nil {
		t.Fatalf("preview transcode Plan failed: %v", err)
	}
	place, err := d.FileOnDisk(ctx, item.Versions[0].FileID)
	if err != nil {
		t.Fatal(err)
	}
	resolvedPath, err := filepath.EvalSymlinks(place.Path)
	if err != nil {
		t.Fatal(err)
	}
	cacheKey := sourceKey(0, resolvedPath, place)
	eng.mu.Lock()
	cached, ok := eng.facts.Peek(cacheKey)
	eng.mu.Unlock()
	if !ok || cached.FrameCadenceChecked {
		t.Fatalf("Preview must not run ProbeFrameCadence: ok=%v checked=%v", ok, cached.FrameCadenceChecked)
	}

	// 4. Actual transcode (non-preview) runs ProbeFrameCadence once, detects VFR, caches and
	//    persists FrameCadenceChecked to SQLite.
	eng.probe.Binary = realProbe
	tp, err := eng.Plan(transcodeReq)
	if err != nil {
		t.Fatalf("transcode Plan: %v", err)
	}
	if tp.Route != playback.RouteConverted {
		t.Fatalf("expected converted route, got %+v", tp)
	}
	persistedCadence := waitForPersistedPlaybackFacts(t, d, item.Versions[0].FileID, func(f mediafacts.Facts) bool {
		return f.FrameCadenceChecked
	})
	if len(persistedCadence.Streams) == 0 || persistedCadence.Streams[0].Detail.FrameRateMode != "variable" {
		t.Fatalf("expected persisted VFR cadence from transcode probe, got %+v", persistedCadence.Streams)
	}

	// 5. Clear e.facts and point ffprobe at missingProbe again: DB-hydrated transcode must
	//    preserve FrameCadenceChecked & FrameRateMode with 0 ffprobe calls and 0 DB writes.
	eng.mu.Lock()
	eng.facts.Clear()
	eng.mu.Unlock()
	eng.probe.Binary = missingProbe
	committed = d.NextCommit()
	if _, err := eng.Plan(transcodeReq); err != nil {
		t.Fatalf("DB-hydrated transcode Plan spawned ffprobe: %v", err)
	}
	select {
	case <-committed:
		t.Fatal("DB-hydrated transcode Plan acquired a SQLite write lock")
	default:
	}

	// 6. Modify the file on disk: DB hydration must reject stale size/mtime and fall back to live probe.
	f, err := os.OpenFile(film, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.Write([]byte("0"))
	_ = f.Close()
	eng.mu.Lock()
	eng.facts.Clear()
	eng.mu.Unlock()
	if _, _, _, _, err := eng.source(ctx, item.Versions[0]); err == nil {
		t.Fatal("stale DB hydration succeeded after file size changed on disk (expected live ffprobe fallback)")
	}
	eng.probe.Binary = realProbe
	if _, _, _, _, err := eng.source(ctx, item.Versions[0]); err != nil {
		t.Fatalf("live ffprobe fallback failed after file change: %v", err)
	}
}

func TestScannedAudioHydratesWithZeroFFprobeOnFirstPlay(t *testing.T) {
	ffmpeg := decodertest.QualifiedFFmpeg(t)
	missingProbe := filepath.Join(t.TempDir(), "must-not-run-ffprobe")
	ctx := context.Background()

	root := t.TempDir()
	album := filepath.Join(root, "Artist", "Album")
	if err := os.MkdirAll(album, 0o755); err != nil {
		t.Fatal(err)
	}
	track := filepath.Join(album, "01 Song.mp3")
	if out, err := exec.Command(ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "2", "-ac", "2",
		"-c:a", "libmp3lame", "-b:a", "128k", track).CombinedOutput(); err != nil {
		t.Fatalf("creating track fixture: %v\n%s", err, out)
	}

	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	lib, err := d.CreateLibrary(ctx, "Music", db.LibraryMusic, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (&scan.Scanner{DB: d, Prober: scan.FileProber{}}).Scan(ctx, lib); err != nil {
		t.Fatal(err)
	}
	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Main", Now: time.Now(),
		Session: db.NewSession{RefreshHash: "r1", ExpiresAt: time.Now().Add(time.Hour), AtHome: true,
			Device: db.DeviceInfo{InstallationID: strings.Repeat("c", 32), Name: "Web", Platform: "web"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v %v", profiles, err)
	}
	viewer := db.Viewer{UserID: owner.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindTrack}})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("tracks: %+v %v", page.Items, err)
	}
	item, err := d.PlaybackItem(ctx, viewer, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}

	eng, err := New(ctx, d, Options{Folder: filepath.Join(t.TempDir(), "transcodes"), FFmpeg: ffmpeg, FFprobe: missingProbe})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Shutdown(context.Background())

	committed := d.NextCommit()
	plan, err := eng.Plan(playback.PlanRequest{
		Item:         item,
		Version:      item.Versions[0],
		Capabilities: loadDeviceProfile(t, "chromium"),
		Choice:       playback.Choice{Quality: playback.Quality{Mode: playback.QualityOriginal}},
		Network:      playback.NetworkLocal,
	})
	if err != nil {
		t.Fatalf("first-play scanned audio Plan tried to spawn ffprobe: %v", err)
	}
	if plan.Mode != "direct" || plan.Route != playback.RouteOriginal {
		t.Fatalf("expected direct audio play, got %+v", plan)
	}
	select {
	case <-committed:
		t.Fatal("first-play scanned audio acquired a SQLite write lock")
	default:
	}
}

func TestUnmeasuredMusicTrackPreviewAndColdStartDoNotBlock(t *testing.T) {
	ctx := context.Background()
	place := db.FileOnDisk{Path: "/music/slow.flac", Size: 10 << 20, ModifiedNS: 77}
	dev := streaming.CapabilityDocument{
		AudioDecode: []streaming.ClientAudioDecode{{Codec: "flac", Containers: []string{"flac"}, MaxSampleRate: 96000, MaxBitDepth: 24}},
	}
	r := playback.PlanRequest{
		Item:    db.PlaybackItem{Kind: db.KindTrack},
		Version: db.PlaybackVersion{Version: db.Version{PublicID: "v1"}, FileID: 1},
	}
	req := streaming.PlanRequest{Device: &dev, Settings: streaming.DefaultDeliveryConfiguration()}
	facts := mediafacts.Facts{Duration: 240}

	// Preview on an unmeasured track must not even enqueue a background measurement.
	var previewEngine Engine
	rPreview := r
	rPreview.Preview = true
	if plan := previewEngine.musicPlan(ctx, rPreview, req, place.Path, place, 0, facts, true); plan != nil {
		t.Fatalf("expected nil preview musicPlan for unmeasured track, got %+v", plan)
	}
	if previewEngine.music.Len() != 0 {
		t.Fatalf("Preview enqueued %d background music measurements, want 0", previewEngine.music.Len())
	}

	// Cold start on an in-flight unmeasured track must return immediately (<50ms), never stall 3s.
	var coldEngine Engine
	key := fmt.Sprint(place.Path, "\x00", place.Size, "\x00", place.ModifiedNS)
	coldEngine.music.Put(key, &measuredMusic{done: make(chan struct{})})
	started := time.Now()
	if plan := coldEngine.musicPlan(ctx, r, req, place.Path, place, 0, facts, true); plan != nil {
		t.Fatalf("expected nil cold musicPlan while measuring, got %+v", plan)
	}
	if elapsed := time.Since(started); elapsed > 50*time.Millisecond {
		t.Fatalf("unmeasured musicPlan took %v, want <50ms", elapsed)
	}
}

func BenchmarkFactsLRUCacheSteadyState(b *testing.B) {
	c := lruCache[mediafacts.Facts]{cap: defaultFactsCacheCap}
	keys := make([]string, defaultFactsCacheCap+64)
	for i := range keys {
		keys[i] = fmt.Sprintf("0\x00/media/movie-%d.mkv\x001048576\x00123456", i)
	}
	for i := 0; i < defaultFactsCacheCap; i++ {
		c.Put(keys[i], mediafacts.Facts{Container: "matroska", Duration: 3600})
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		k := keys[i%len(keys)]
		if _, ok := c.Get(k); !ok {
			c.Put(k, mediafacts.Facts{Container: "matroska", Duration: 3600})
		}
	}
}

func BenchmarkDBHydratedSource(b *testing.B) {
	ctx := context.Background()
	root := b.TempDir()
	file := filepath.Join(root, "bench.mp4")
	if err := os.WriteFile(file, []byte("0123456789abcdef"), 0o644); err != nil {
		b.Fatal(err)
	}
	info, err := os.Stat(file)
	if err != nil {
		b.Fatal(err)
	}
	d, err := db.Open(ctx, filepath.Join(b.TempDir(), "main.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer d.Close()
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{root})
	if err != nil {
		b.Fatal(err)
	}
	age := 12
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef: db.FileRef{Name: "bench.mp4"}, Role: db.FileMedia,
			Size: info.Size(), ModifiedNS: info.ModTime().UnixNano(),
			Container: "mov", DurationMS: 7_200_000, Bitrate: 12_000_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Default: true},
			},
		}},
		Items: []db.ImportItem{{
			Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "bench"}}, Title: "Bench", RatingAge: &age,
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "bench.mp4"}}}}},
		}},
	})
	if err != nil {
		b.Fatal(err)
	}
	place, err := d.FileOnDisk(ctx, 1)
	if err != nil {
		b.Fatal(err)
	}
	facts := mediafacts.Facts{
		Container: "mov", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 7200,
		Streams: []mediafacts.Stream{
			{Index: 0, Type: "video", Codec: "h264", Detail: mediafacts.StreamDetail{Width: 1920, Height: 1080, BitDepth: 8}},
			{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Default: true},
		},
	}
	encoded, ok := mediafacts.EncodePlaybackFacts(facts, place.Size, place.ModifiedNS)
	if !ok {
		b.Fatal("EncodePlaybackFacts failed")
	}
	if err := d.KeepPlaybackFacts(ctx, 1, place, encoded); err != nil {
		b.Fatal(err)
	}
	eng := &Engine{db: d, probe: mediafacts.Probe{Binary: "/nonexistent/ffprobe"}}
	version := db.PlaybackVersion{FileID: 1}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		eng.mu.Lock()
		eng.facts.Clear()
		eng.mu.Unlock()
		if _, _, _, _, err := eng.source(ctx, version); err != nil {
			b.Fatalf("DB-hydrated source failed: %v", err)
		}
	}
}
