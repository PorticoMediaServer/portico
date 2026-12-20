package streaming

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestConversionBoxRespectsRotationAndNonSquareSAR(t *testing.T) {
	codec := &ClientVideoCodec{Codec: "h264", MaxWidth: 1920, MaxHeight: 1080}
	// 1920x1080 stored sideways with 90-degree rotation becomes 1080x1920 upright.
	rotated := &SourceVideo{
		Codec:        "h264",
		StreamDetail: mediafacts.StreamDetail{Width: 1920, Height: 1080, Rotation: 90, FrameRate: 30},
	}
	w, h := conversionBox(codec, 8, rotated, ClientDisplay{}, 0, 0)
	if h != 1080 {
		t.Fatalf("rotated conversionBox height = %d, want 1080 (box=%dx%d)", h, w, h)
	}
	outW, outH := producedSize(codec, 8, rotated, ClientDisplay{}, 0, 0)
	if outH > 1080 || outW > 1920 {
		t.Fatalf("rotated producedSize = %dx%d, exceeds 1920x1080 codec box", outW, outH)
	}

	// Non-square SAR on rotated video (1080x1080 stored with 2:1 SAR rotated 90 -> 1080x2160 upright).
	anamorphic := &SourceVideo{
		Codec:        "h264",
		StreamDetail: mediafacts.StreamDetail{Width: 1080, Height: 1080, Rotation: 90, SampleAspectRatio: "2:1", FrameRate: 24},
	}
	_, ah := conversionBox(codec, 8, anamorphic, ClientDisplay{}, 0, 0)
	if ah != 1080 {
		t.Fatalf("rotated anamorphic conversionBox height = %d, want 1080", ah)
	}
}

func TestServerConversionRejectionsHardwareHEVCAndToneMapping(t *testing.T) {
	// Hardware HEVC encoder present without libx265 must not emit "hevc encoder unavailable".
	facts := &decoder.ToolchainFacts{
		Decoders: map[string]bool{"hevc": true, "aac": true},
		Encoders: map[string]bool{"hevc_vaapi": true, "aac": true},
		Filters:  map[string]bool{"tonemap_vaapi": true},
	}
	hw := decoder.HardwareProbe{
		Backend:                 decoder.BackendVAAPI,
		Available:               true,
		NativeFilters:           true,
		ScaleFilters:            true,
		ToneMapWithoutMastering: false,
		OutputEncoders:          map[string]bool{"hevc:10": true, "hevc:8": true},
	}
	hdrVideo := &SourceVideo{
		Codec: "hevc",
		StreamDetail: mediafacts.StreamDetail{
			DynamicRange:  mediafacts.RangeHDR10,
			MasterDisplay: "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)",
		},
	}
	rejs := serverConversionRejections(facts, hw, hdrVideo, nil, "hevc", "aac", false)
	for _, r := range rejs {
		if r.Code == RejectServerOutput && r.Detail == "hevc encoder unavailable" {
			t.Fatalf("hardware-only hevc_vaapi falsely rejected: %+v", rejs)
		}
	}

	// Empty videoOutput must not emit a bogus " encoder unavailable" rejection.
	emptyRejs := serverConversionRejections(facts, hw, hdrVideo, nil, "", "aac", false)
	for _, r := range emptyRejs {
		if r.Code == RejectServerOutput && r.Detail == " encoder unavailable" {
			t.Fatalf("empty videoOutput emitted bogus rejection: %+v", emptyRejs)
		}
	}

	// HLG without MasterDisplay on VAAPI and without software zscale/tonemap must be rejected.
	hlgVideo := &SourceVideo{Codec: "hevc", StreamDetail: mediafacts.StreamDetail{DynamicRange: mediafacts.RangeHLG}}
	hlgRejs := serverConversionRejections(facts, hw, hlgVideo, nil, "hevc", "aac", true)
	foundToneRej := false
	for _, r := range hlgRejs {
		if r.Code == "hdr_tone_mapping_filter_unavailable" {
			foundToneRej = true
		}
	}
	if !foundToneRej {
		t.Fatalf("expected hdr_tone_mapping_filter_unavailable for HLG without mastering display or zscale/tonemap, got %+v", hlgRejs)
	}
}

func TestRoute4AudioCopyChecksMaxBitRate(t *testing.T) {
	in := DeliveryInput{
		Client: ClientProfile{
			Video: []ClientVideoCodec{{Codec: "h264", BitDepths: []int{8}, MaxWidth: 1920, MaxHeight: 1080}},
			Audio: []ClientAudioCodec{{Codec: "aac", MaxChannels: 2, SampleRates: []int{48000}}},
			Transports: []ClientTransport{
				{Transport: "fmp4_hls", Video: []string{"h264"}, Audio: []string{"aac"}},
			},
		},
		Server: &decoder.ToolchainFacts{
			Decoders: map[string]bool{"hevc": true, "aac": true},
			Encoders: map[string]bool{"libx264": true, "aac": true},
		},
		Source: &DeliverySource{
			Container: "mkv",
			Duration:  120,
			Video: &SourceVideo{
				Codec:        "hevc",
				StreamDetail: mediafacts.StreamDetail{Width: 1920, Height: 1080, BitDepth: 8, DynamicRange: mediafacts.RangeSDR},
			},
			Audio: []SourceAudio{
				{
					Index:        1,
					Codec:        "aac",
					Channels:     2,
					Default:      true,
					StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 128_000, MaxBitRate: 640_000},
				},
			},
			DetailKnown: true,
		},
		FMP4Output:         true,
		Target:             QualityTarget{MaxAudioBitrateBPS: 320_000},
		TranscodingEnabled: true,
	}
	plan, err := planDelivery(in)
	if err != nil {
		t.Fatalf("planDelivery: %v", err)
	}
	if plan.VideoAction != "convert" {
		t.Fatalf("expected video conversion route, got %+v", plan)
	}
	if plan.AudioAction != "convert" {
		t.Fatalf("audio MaxBitRate 640kbps > ceiling 320kbps should convert audio, got AudioAction=%q", plan.AudioAction)
	}
}

func TestHLSStartAfterRelocationWaitDoesNotSpawnForStoppedStream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := &HLS{
		ctx:     ctx,
		root:    t.TempDir(),
		streams: map[string]*stream{},
		active:  map[string]context.CancelFunc{},
		windows: map[string]*hlsWindow{},
		freed:   map[string]int{},
		usage:   map[string]*hlsUsage{},
	}
	done := make(chan struct{})
	win := &hlsWindow{
		start:    0,
		produced: 0,
		served:   0,
		done:     done,
		cancel: func() {
			// Simulate Stop() retiring the stream while start() is waiting on <-window.done.
			go func() {
				h.mu.Lock()
				delete(h.active, "s1")
				delete(h.windows, "s1")
				h.streams["s1"].state = "stopped"
				h.mu.Unlock()
				close(done)
			}()
		},
	}
	h.streams["s1"] = &stream{id: "s1", mode: "hls", state: "playing", changed: make(chan struct{})}
	h.active["s1"] = win.cancel
	h.windows["s1"] = win

	// Request far-ahead slot 20 to trigger relocation of win.
	err := h.start(context.Background(), "s1", 20)
	if err == nil {
		t.Fatal("expected error when stream stopped during relocation wait")
	}
	h.mu.Lock()
	activeCount := len(h.active)
	h.mu.Unlock()
	if activeCount != 0 {
		t.Fatalf("start() spawned zombie producer for stopped stream: active=%d", activeCount)
	}
}

func TestHLSInitMP4WaitExitsPromptlyOnStreamFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	root := t.TempDir()
	id := "stream-init-fail"
	streamDir := filepath.Join(root, id)
	if err := os.MkdirAll(streamDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(streamDir, "generation"), []byte(outputStamp), 0o600); err != nil {
		t.Fatal(err)
	}
	ch := make(chan struct{})
	h := &HLS{
		ctx:  ctx,
		root: root,
		streams: map[string]*stream{
			id: {
				id:       id,
				mode:     "hls",
				state:    "playing",
				output:   "building",
				duration: 60,
				plan:     &DeliveryPlan{OutputContainer: "fmp4_hls", Duration: 60},
				changed:  ch,
			},
		},
		active:  map[string]context.CancelFunc{},
		windows: map[string]*hlsWindow{},
		freed:   map[string]int{},
		usage:   map[string]*hlsUsage{},
	}

	go func() {
		time.Sleep(50 * time.Millisecond)
		h.mu.Lock()
		h.streams[id].output = "failed"
		h.signalLocked(h.streams[id])
		h.mu.Unlock()
	}()

	started := time.Now()
	_, err := h.FileContext(context.Background(), id, "init.mp4")
	if !errors.Is(err, errMediaConversionFailed) {
		t.Fatalf("FileContext(init.mp4) err = %v, want errMediaConversionFailed", err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("init.mp4 wait took %v instead of failing promptly", elapsed)
	}
}

func TestConvertedFragmentClockClampsNegativeSIDXAtPositionZero(t *testing.T) {
	makeBox := func(kind string, body []byte) []byte {
		out := make([]byte, 8+len(body))
		binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
		copy(out[4:8], kind)
		copy(out[8:], body)
		return out
	}
	// Minimal init segment: moov -> trak -> tkhd (track 1) + mdia -> mdhd (timescale 90000).
	tkhdBody := make([]byte, 20)
	binary.BigEndian.PutUint32(tkhdBody[12:16], 1) // track ID = 1
	mdhdBody := make([]byte, 20)
	binary.BigEndian.PutUint32(mdhdBody[12:16], 90000) // timescale = 90000
	initSeg := makeBox("moov", makeBox("trak", append(makeBox("tkhd", tkhdBody), makeBox("mdia", makeBox("mdhd", mdhdBody))...)))

	// Media segment: sidx (version 0, timescale 90000, earliest_presentation_time = 0)
	// + moof -> traf -> tfhd (track 1) + tfdt (version 0, baseMediaDecodeTime = 900 = 10ms).
	sidxBody := make([]byte, 20)
	binary.BigEndian.PutUint32(sidxBody[8:12], 90000)
	binary.BigEndian.PutUint32(sidxBody[12:16], 0)
	tfhdBody := make([]byte, 8)
	binary.BigEndian.PutUint32(tfhdBody[4:8], 1)
	tfdtBody := make([]byte, 8)
	binary.BigEndian.PutUint32(tfdtBody[4:8], 900)
	mediaSeg := append(
		makeBox("sidx", sidxBody),
		makeBox("moof", makeBox("traf", append(makeBox("tfhd", tfhdBody), makeBox("tfdt", tfdtBody)...)))...,
	)

	clock := &convertedFragmentClock{}
	if err := clock.restore(initSeg, mediaSeg, 0); err != nil {
		t.Fatalf("restore at position 0 with sidx=0 and tfdt>0 failed: %v", err)
	}
	if got := binary.BigEndian.Uint32(mediaSeg[8+12 : 8+16]); got != 0 {
		t.Fatalf("clamped sidx earliest_presentation_time = %d, want 0", got)
	}
}

func TestHLSInitMP4WaitDoesNotRelocateSeekWindow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	root := t.TempDir()
	id := "stream-init-seek"
	streamDir := filepath.Join(root, id)
	if err := os.MkdirAll(streamDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(streamDir, "generation"), []byte(outputStamp), 0o600); err != nil {
		t.Fatal(err)
	}
	var cancelled atomic.Bool
	done := make(chan struct{})
	win := &hlsWindow{
		start:    2,
		produced: 1,
		served:   -1,
		done:     done,
		cancel: func() {
			cancelled.Store(true)
			select {
			case <-done:
			default:
				close(done)
			}
		},
	}
	h := &HLS{
		ctx:  ctx,
		root: root,
		streams: map[string]*stream{
			id: {
				id:              id,
				mode:            "hls",
				state:           streamLive,
				output:          "building",
				initialPosition: 12,
				duration:        60,
				plan:            &DeliveryPlan{OutputContainer: "fmp4_hls", Duration: 60},
				changed:         make(chan struct{}),
			},
		},
		active:  map[string]context.CancelFunc{id: win.cancel},
		windows: map[string]*hlsWindow{id: win},
		freed:   map[string]int{},
		usage:   map[string]*hlsUsage{},
	}

	initPath := filepath.Join(streamDir, "init.mp4")
	go func() {
		// Wait past multiple 100ms poll ticks before publishing init.mp4.
		time.Sleep(260 * time.Millisecond)
		_ = os.WriteFile(initPath, []byte("ftypisom"), 0o600)
		h.mu.Lock()
		h.signalLocked(h.streams[id])
		h.mu.Unlock()
	}()

	got, err := h.FileContext(context.Background(), id, "init.mp4")
	if err != nil {
		t.Fatalf("FileContext(init.mp4) err = %v", err)
	}
	if got != initPath {
		t.Fatalf("FileContext(init.mp4) = %q, want %q", got, initPath)
	}
	if cancelled.Load() || win.retired || win.relocating {
		t.Fatalf("init.mp4 wait relocated seek window: cancelled=%v retired=%v relocating=%v",
			cancelled.Load(), win.retired, win.relocating)
	}
	h.mu.Lock()
	activeWin := h.windows[id]
	h.mu.Unlock()
	if activeWin != win || activeWin.start != 2 {
		t.Fatalf("active window changed: got %+v, want original start=2 window", activeWin)
	}
}

func TestHLSEnsureProducerSkipsRelocatingAndStartsAtInitialPosition(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	root := t.TempDir()
	outputRoot, err := os.OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer outputRoot.Close()

	id := "stream-ensure"
	var startedFrom atomic.Int64
	startedFrom.Store(-1)
	h := &HLS{
		ctx:        ctx,
		root:       root,
		outputRoot: outputRoot,
		streams: map[string]*stream{
			id: {
				id:              id,
				mode:            "hls",
				state:           streamLive,
				output:          "building",
				initialPosition: 12,
				duration:        60,
				plan:            &DeliveryPlan{OutputContainer: "fmp4_hls", Duration: 60},
				changed:         make(chan struct{}),
			},
		},
		active:  map[string]context.CancelFunc{},
		windows: map[string]*hlsWindow{},
		freed:   map[string]int{},
		usage:   map[string]*hlsUsage{},
		windowTeardown: func(_ string, window *hlsWindow) {
			startedFrom.Store(int64(window.start))
		},
	}

	// While a relocation is already in flight, ensureProducer must not block or cancel it.
	relocating := &hlsWindow{
		start:      2,
		produced:   1,
		served:     -1,
		relocating: true,
		done:       make(chan struct{}),
		cancel:     func() { t.Error("ensureProducer cancelled relocating window") },
	}
	h.active[id] = relocating.cancel
	h.windows[id] = relocating
	if err := h.ensureProducer(context.Background(), id); err != nil {
		t.Fatalf("ensureProducer during relocation err = %v", err)
	}
	delete(h.active, id)
	delete(h.windows, id)

	// When idle, ensureProducer must start at initialPosition's slot (12s -> slot 2), not 0.
	if err := h.ensureProducer(context.Background(), id); err != nil {
		t.Fatalf("ensureProducer when idle err = %v", err)
	}
	h.producers.Wait()
	if got := startedFrom.Load(); got != 2 {
		t.Fatalf("ensureProducer started idle stream at slot %d, want 2", got)
	}
}
