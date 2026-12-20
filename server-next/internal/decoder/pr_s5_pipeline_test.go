package decoder

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
)

func TestDolbyVisionProfiles4Through20BaseRangesAndValidation(t *testing.T) {
	cases := []struct {
		profile, compat int
		wantBase        string
		valid           bool
	}{
		{0, 0, "", true},
		{4, 2, "sdr", true},
		{5, 0, "", true},
		{7, 6, "hdr10", true},
		{8, 1, "hdr10", true},
		{8, 2, "sdr", true},
		{8, 4, "hlg", true},
		{8, 0, "", true},
		{9, 2, "sdr", true},
		{10, 0, "", true},
		{10, 1, "hdr10", true},
		{10, 2, "sdr", true},
		{10, 4, "hlg", true},
		{20, 0, "", true},
		{21, 0, "", false},
		{-1, 0, "", false},
	}
	for _, tc := range cases {
		if got := DolbyVisionBaseRange(tc.profile, tc.compat); got != tc.wantBase {
			t.Errorf("DolbyVisionBaseRange(%d,%d) = %q, want %q", tc.profile, tc.compat, got, tc.wantBase)
		}
		target := ConversionTarget{
			VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr",
			SourceRange: "dolby_vision", ToneMap: true,
			DolbyVisionProfile: tc.profile, DolbyVisionCompatibility: tc.compat,
		}
		_, err := target.Normalized()
		if tc.valid && err != nil {
			t.Errorf("profile %d compat %d unexpectedly rejected: %v", tc.profile, tc.compat, err)
		}
		if !tc.valid && err == nil {
			t.Errorf("profile %d compat %d unexpectedly accepted", tc.profile, tc.compat)
		}
	}
}

func TestVulkanFallbackAllowedWithHardwareUpload(t *testing.T) {
	facts := &ToolchainFacts{
		Identity: "unit", VulkanAvailable: true,
		Filters:  map[string]bool{"libplacebo": true},
		Encoders: map[string]bool{"libx264": true},
	}
	probe := HardwareProbe{Backend: BackendVAAPI, Available: true, Device: "/dev/dri/renderD128", Identity: "unit"}
	target := ConversionTarget{VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr", SourceRange: "hdr10", ToneMap: true, Packaging: "mpegts_hls"}
	graph, err := BuildConversion(ConversionRequest{ConvertVideo: true, ToneMap: true, Target: &target, Probe: probe, Toolchain: facts})
	if err != nil {
		t.Fatalf("Vulkan fallback with VAAPI upload failed: %v", err)
	}
	joined := strings.Join(graph.Video, " ")
	if !strings.Contains(joined, "libplacebo=") {
		t.Fatalf("expected libplacebo fallback, got %s", joined)
	}
}

func TestCostOrderedSoftwareToneMapAndExplicitZscaleInputs(t *testing.T) {
	facts := &ToolchainFacts{
		Identity: "unit",
		Filters:  map[string]bool{"zscale": true, "tonemap": true, "ass": true, "overlay": true},
		Encoders: map[string]bool{"libx264": true},
	}
	for _, tc := range []struct {
		sourceRange, wantTin string
	}{
		{"hdr10", "tin=smpte2084"},
		{"hlg", "tin=arib-std-b67"},
	} {
		target := ConversionTarget{VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr", SourceRange: tc.sourceRange, ToneMap: true, Width: 1280, Height: 720}
		graph, err := BuildConversion(ConversionRequest{ConvertVideo: true, ToneMap: true, Target: &target, Toolchain: facts})
		if err != nil {
			t.Fatalf("%s: %v", tc.sourceRange, err)
		}
		vf := argValue(graph.Video, "-vf")
		preScaleIdx := strings.Index(vf, "zscale=w=")
		linearIdx := strings.Index(vf, "zscale=t=linear:npl=100")
		if preScaleIdx < 0 || linearIdx < 0 || preScaleIdx > linearIdx {
			t.Fatalf("%s: expected 10-bit zscale downscale before linear tonemap, got %q", tc.sourceRange, vf)
		}
		if !strings.Contains(vf, tc.wantTin) || !strings.Contains(vf, "pin=bt2020") || !strings.Contains(vf, "min=bt2020nc") {
			t.Fatalf("%s: missing explicit zscale input tags in %q", tc.sourceRange, vf)
		}
		if strings.Contains(vf, ",scale=") {
			t.Fatalf("%s: redundant CPU scale after pre-scaled tonemap: %q", tc.sourceRange, vf)
		}
	}

	// Verify real FFmpeg executes our explicit-tag zscale graph on an untagged 10-bit source.
	ffmpeg := decodertest.QualifiedFFmpeg(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	vf := "format=yuv420p10le," + zscaleBoundedScaleFilter(320, 180) + "," + SoftwareToneMapFor("hable", "hdr10")
	if out, err := exec.CommandContext(ctx, ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=0.2", "-vf", vf, "-f", "null", "-").CombinedOutput(); err != nil {
		t.Fatalf("real ffmpeg zscale tonemap failed: %v %s", err, out)
	}
}

func TestLibplaceboDownscalesInSinglePassAndASSBurnsAfterScale(t *testing.T) {
	facts := &ToolchainFacts{
		Identity: "unit", VulkanAvailable: true,
		Filters:  map[string]bool{"zscale": true, "tonemap": true, "libplacebo": true, "ass": true, "overlay": true},
		Encoders: map[string]bool{"libx264": true},
	}
	subPath := filepath.Join(t.TempDir(), "sub.ass")
	target := ConversionTarget{
		VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr",
		SourceRange: "dolby_vision", DolbyVisionProfile: 5, ToneMap: true,
		Width: 1280, Height: 720,
	}
	graph, err := BuildConversion(ConversionRequest{
		ConvertVideo: true, ToneMap: true, Target: &target, Toolchain: facts,
		BurnIn: &BurnIn{File: subPath, Format: "ass", Width: 3840, Height: 2160},
	})
	if err != nil {
		t.Fatal(err)
	}
	vf := argValue(graph.Video, "-vf")
	lpIdx := strings.Index(vf, "libplacebo=w=")
	assIdx := strings.Index(vf, "ass=filename=")
	if lpIdx < 0 || assIdx < 0 || lpIdx > assIdx {
		t.Fatalf("expected libplacebo w/h single pass before ASS burn-in, got %q", vf)
	}
	if !strings.Contains(vf, "original_size=3840x2160") {
		t.Fatalf("missing original_size on ASS filter: %q", vf)
	}
	if strings.Contains(vf, ",scale=") {
		t.Fatalf("unexpected trailing CPU scale after libplacebo scaling: %q", vf)
	}

	// SDR text/ASS burn-in must also run AFTER square-pixel scaling.
	sdrTarget := ConversionTarget{VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr", Width: 1280, Height: 720}
	sdrGraph, err := BuildConversion(ConversionRequest{
		ConvertVideo: true, Target: &sdrTarget, Toolchain: facts,
		BurnIn: &BurnIn{File: subPath, Format: "ass", Width: 1920, Height: 1080},
	})
	if err != nil {
		t.Fatal(err)
	}
	sdrVF := argValue(sdrGraph.Video, "-vf")
	if strings.Index(sdrVF, "scale=w=") > strings.Index(sdrVF, "ass=filename=") {
		t.Fatalf("expected ASS burn-in after scale, got %q", sdrVF)
	}

	// Filter complex must use [0:<idx>] or [0:V:0], never [0:v:0].
	pgsPath := filepath.Join(t.TempDir(), "sub.sup")
	idx := 2
	pgsGraph, err := BuildConversion(ConversionRequest{
		ConvertVideo: true, Target: &sdrTarget, Toolchain: facts, SourceVideoStream: &idx,
		BurnIn: &BurnIn{File: pgsPath, Format: "pgs", Width: 1920, Height: 1080},
	})
	if err != nil {
		t.Fatal(err)
	}
	fc := argValue(pgsGraph.Video, "-filter_complex")
	if !strings.HasPrefix(fc, "[0:2]") {
		t.Fatalf("expected planned stream pad [0:2], got %q", fc)
	}
	pgsDefault, err := BuildConversion(ConversionRequest{
		ConvertVideo: true, Target: &sdrTarget, Toolchain: facts,
		BurnIn: &BurnIn{File: pgsPath, Format: "pgs", Width: 1920, Height: 1080},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(argValue(pgsDefault.Video, "-filter_complex"), "[0:V:0]") {
		t.Fatalf("expected fallback pad [0:V:0], got %q", argValue(pgsDefault.Video, "-filter_complex"))
	}
}

func TestUnmappedSDRTagsBT709AndDV5UnmappedReshape(t *testing.T) {
	// L2-10: HDR -> 8-bit SDR with tone-mapping off explicitly tags bt709.
	unmappedHDR := ConversionTarget{VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr", SourceRange: "hdr10", ToneMap: false, Unmapped: true}
	graph, err := BuildConversion(ConversionRequest{ConvertVideo: true, Target: &unmappedHDR})
	if err != nil {
		t.Fatal(err)
	}
	if argValue(graph.Video, "-color_primaries") != "bt709" || argValue(graph.Video, "-color_trc") != "bt709" || argValue(graph.Video, "-colorspace") != "bt709" {
		t.Fatalf("expected explicit bt709 tags on unmapped SDR, got %v", graph.Video)
	}

	// DV5 unmapped SDR requires libplacebo+Vulkan and reshapes with clip when available.
	dv5Unmapped := ConversionTarget{
		VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr",
		SourceRange: "dolby_vision", DolbyVisionProfile: 5, ToneMap: false, Unmapped: true,
	}
	noVulkan := &ToolchainFacts{Identity: "unit", Filters: map[string]bool{"zscale": true, "tonemap": true}, Encoders: map[string]bool{"libx264": true}}
	if _, err := BuildConversion(ConversionRequest{ConvertVideo: true, Target: &dv5Unmapped, Toolchain: noVulkan}); err == nil || !strings.Contains(err.Error(), "dolby_vision_reshaping_unavailable") {
		t.Fatalf("expected dolby_vision_reshaping_unavailable without Vulkan, got %v", err)
	}
	withVulkan := &ToolchainFacts{Identity: "unit", VulkanAvailable: true, Filters: map[string]bool{"libplacebo": true}, Encoders: map[string]bool{"libx264": true}}
	dvGraph, err := BuildConversion(ConversionRequest{ConvertVideo: true, Target: &dv5Unmapped, Toolchain: withVulkan})
	if err != nil {
		t.Fatalf("expected DV5 unmapped SDR reshape with Vulkan+libplacebo, got %v", err)
	}
	if !strings.Contains(argValue(dvGraph.Video, "-vf"), "libplacebo=") {
		t.Fatalf("expected libplacebo in DV5 unmapped SDR graph, got %v", dvGraph.Video)
	}
}

func TestHardwareDecodeCellKeyRejects422AndOversized(t *testing.T) {
	cells := map[string]bool{
		hardwareDecodeCellKey("h264", 8, "4:2:0", 4096, 2304): true,
		"h264:8": true,
	}
	if !hardwareDecodeQualified(cells, "h264", 8, "4:2:0", 1920, 1080) {
		t.Fatal("expected 1080p 4:2:0 H.264 qualified")
	}
	if hardwareDecodeQualified(cells, "h264", 8, "4:2:2", 1920, 1080) {
		t.Fatal("4:2:2 H.264 must fall back to software decode")
	}
	if hardwareDecodeQualified(cells, "h264", 8, "4:2:0", 7680, 4320) {
		t.Fatal("8K H.264 exceeds 4096x2304 cell max and must fall back to software decode")
	}
	if got := cadenceReadIntervals(600); got != "0%+#80,60.000%+#80,300.000%+#80" {
		t.Fatalf("unexpected 3-window cadence intervals: %q", got)
	}
	if got := cadenceReadIntervals(20); got != "0%+#120,10.000%+#120" {
		t.Fatalf("unexpected 2-window cadence intervals: %q", got)
	}
}

func TestMergeVideoBSFAndFragmentedCopyMovflags(t *testing.T) {
	args := []string{"-bsf:v", "dovi_rpu=strip=1,filter_units=remove_types=63", "-c:v", "copy"}
	merged := MergeVideoBSF(args, "hevc_mp4toannexb")
	if got := argValue(merged, "-bsf:v"); got != "dovi_rpu=strip=1,filter_units=remove_types=63,hevc_mp4toannexb" {
		t.Fatalf("merged bsf = %q", got)
	}
	dedup := MergeVideoBSF(merged, "hevc_mp4toannexb")
	if got := argValue(dedup, "-bsf:v"); got != "dovi_rpu=strip=1,filter_units=remove_types=63,hevc_mp4toannexb" {
		t.Fatalf("dedup bsf = %q", got)
	}
	opts := FragmentedCopyMovflags("movflags=+frag_keyframe+empty_moov+default_base_moof:avoid_negative_ts=disabled")
	if !strings.Contains(opts, "+empty_moov+delay_moov+default_base_moof") {
		t.Fatalf("delay_moov not added: %q", opts)
	}
}
