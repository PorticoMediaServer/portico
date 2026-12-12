package streaming

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestPrunePlayedSegmentsRemovesAudioRenditionSegments(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 20; i++ {
		for _, name := range []string{
			hlsSegmentFile(i),
			"segment-" + pad6(i) + ".m4s",
			"audio-0-" + pad6(i) + ".m4s",
			"audio-1-" + pad6(i) + ".ts",
		} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("data"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	removed, freed := prunePlayedSegments(dir, 0, 15, 60) // keep 10 slots -> prune 0..4
	if removed != 5 || freed != 5 {
		t.Fatalf("removed=%d freed=%d, want 5, 5", removed, freed)
	}
	for i := 0; i < 5; i++ {
		for _, name := range []string{"audio-0-" + pad6(i) + ".m4s", "audio-1-" + pad6(i) + ".ts"} {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				t.Fatalf("played audio rendition segment %s was not pruned", name)
			}
		}
	}
	for i := 5; i < 20; i++ {
		if _, err := os.Stat(filepath.Join(dir, "audio-0-"+pad6(i)+".m4s")); err != nil {
			t.Fatalf("retained audio rendition segment %d was pruned", i)
		}
	}
}

func pad6(i int) string {
	s := "000000" + itoa(i)
	return s[len(s)-6:]
}

func TestAudioRenditionRestartBudgetIsIndependentFromVideo(t *testing.T) {
	h := &HLS{restarts: map[string]*restartBudget{}}
	// Exhaust video restart budget for session "s1".
	for i := 0; i < hlsRestartBudget; i++ {
		if !h.restartAllowedLocked("s1") {
			t.Fatalf("video restart %d unexpectedly denied", i)
		}
	}
	if h.restartAllowedLocked("s1") {
		t.Fatal("expected video budget to be exhausted")
	}
	// Audio rendition 0 has its own independent budget under renditionKey("s1", 0).
	if !h.restartAllowedLocked(renditionKey("s1", 0)) {
		t.Fatal("expected audio rendition to have an independent restart budget from video")
	}
}

func TestRenditionInitAwaitsSegmentCreation(t *testing.T) {
	dir := t.TempDir()
	sessionDir := filepath.Join(dir, "s1")
	if err := os.MkdirAll(sessionDir, 0700); err != nil {
		t.Fatal(err)
	}
	plan := &DeliveryPlan{
		OutputContainer: "fmp4_hls",
		Renditions:      []AudioRenditionPlan{{Ordinal: 0, StreamIndex: 1, Codec: "aac", Action: "copy", Packaging: "fmp4_hls"}},
	}
	st := &stream{id: "s1", plan: plan, changed: make(chan struct{})}
	h := &HLS{
		root:    dir,
		ctx:     context.Background(),
		streams: map[string]*stream{"s1": st},
		windows: map[string]*hlsWindow{
			renditionKey("s1", 0): {start: 0, produced: -1},
		},
		active: map[string]context.CancelFunc{},
	}
	initPath := filepath.Join(sessionDir, "audio-0-init.mp4")
	go func() {
		time.Sleep(50 * time.Millisecond)
		_ = os.WriteFile(initPath, []byte("ftypmoov"), 0600)
		h.mu.Lock()
		h.signalLocked(st)
		h.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	got, err := h.renditionFile(ctx, "s1", "audio-0-init.mp4", plan)
	if err != nil || got != initPath {
		t.Fatalf("expected audio-0-init.mp4 to await readiness, got path=%q err=%v", got, err)
	}
}

func TestPauseAndResumeProcessUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix pause/resume test")
	}
	cmd := exec.Command("sleep", "5")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	if !pauseProcess(cmd) {
		t.Fatal("expected pauseProcess to succeed on unix")
	}
	resumeProcess(cmd)
}

func TestLiveArgsPreservesUsableSubtitles(t *testing.T) {
	base := &DeliveryPlan{
		Profile:          DeliveryProfileLegacy,
		Mode:             "hls",
		VideoAction:      "convert",
		AudioAction:      "convert",
		OutputVideoCodec: "h264",
		OutputBitDepth:   8,
		OutputRange:      "sdr",
		OutputAudioCodec: "aac",
		AudioChannels:    2,
		OutputContainer:  "mpegts_hls",
	}
	// No subtitles -> keeps -sn.
	args, _, err := liveArgs(base, 1, t.TempDir(), 2, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(args, " "), " -sn ") {
		t.Fatalf("expected -sn when no subtitles are present: %v", args)
	}

	// MPEG-TS with CEA-608 + DVB subtitle -> preserves both via copy, no -sn.
	withSubs := *base
	withSubs.LiveSubtitles = []LiveSubtitleStream{
		{Index: 2, Codec: "eia_608", Language: "eng"},
		{Index: 3, Codec: "dvb_subtitle", Language: "fra"},
	}
	args, _, err = liveArgs(&withSubs, 1, t.TempDir(), 2, 10)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(args, " ")
	if strings.Contains(joined, " -sn ") || !strings.Contains(joined, "-map 0:2?") || !strings.Contains(joined, "-c:s:0 copy") || !strings.Contains(joined, "-map 0:3?") {
		t.Fatalf("expected MPEG-TS live subs to be preserved: %s", joined)
	}

	// fMP4 with CEA-608 + DVB subtitle -> converts CEA-608 to webvtt, skips DVB.
	fmp4 := withSubs
	fmp4.OutputContainer = "fmp4_hls"
	args, _, err = liveArgs(&fmp4, 1, t.TempDir(), 2, 10)
	if err != nil {
		t.Fatal(err)
	}
	joined = strings.Join(args, " ")
	if strings.Contains(joined, " -sn ") || !strings.Contains(joined, "-map 0:2?") || !strings.Contains(joined, "-c:s:0 webvtt") || strings.Contains(joined, "-map 0:3?") {
		t.Fatalf("expected fMP4 live subs to convert CEA-608 to webvtt and skip DVB: %s", joined)
	}
}

func TestASSFontCapsRaisedForFansubs(t *testing.T) {
	if maxBurnFonts < 128 || maxBurnFontBytes < 32<<20 {
		t.Fatalf("expected raised ASS font caps, got maxBurnFonts=%d maxBurnFontBytes=%d", maxBurnFonts, maxBurnFontBytes)
	}
}

func TestConversionGraphWiresHDR10PlusPreserve(t *testing.T) {
	interlaced := false
	facts := &decoder.ToolchainFacts{
		Identity:               "unit",
		HDR10PlusLibX265Encode: true,
		Encoders:               map[string]bool{"libx265": true},
		Filters:                map[string]bool{"scale": true},
	}
	target := decoder.ConversionTarget{
		VideoCodec: "hevc", BitDepth: 10, DynamicRange: "hdr10", SourceRange: "hdr10",
		Width: 3840, Height: 2160, Packaging: "fmp4_hls",
	}
	plan := DeliveryPlan{
		Profile:             DeliveryProfileLegacy,
		Mode:                "hls",
		VideoAction:         "convert",
		AudioAction:         "copy",
		OutputVideoCodec:    "hevc",
		OutputBitDepth:      10,
		OutputRange:         mediafacts.RangeHDR10,
		OutputContainer:     "fmp4_hls",
		HardwareBackend:     string(decoder.BackendSoftware),
		SourceVideoCodec:    "hevc",
		ConversionTarget:    &target,
		ConversionToolchain: facts,
		Trace: &DecisionTrace{Video: &TraceVideo{
			Codec: "hevc", BitDepth: 10, Width: 3840, Height: 2160,
			DynamicRange: mediafacts.RangeHDR10, HDR10Plus: true,
			ChromaSubsampling: "4:2:0", FrameRate: 23.976, FrameRateMode: "constant",
			Interlaced: &interlaced, Rotation: 0, SampleAspectRatio: "1:1",
		}},
	}
	graph, err := plan.conversionGraph(nil, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(graph.Video, " "), "-hdr10plus 1") {
		t.Fatalf("expected wired HDR10+ preserve flag (-hdr10plus 1), got %v", graph.Video)
	}
}
