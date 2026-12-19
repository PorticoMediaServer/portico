package decoder

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
)

func TestVAAPICQPOnlyProbeAndConversion(t *testing.T) {
	if !backendSpecs[BackendVAAPI].supported() {
		t.Skip("VA-API requires Linux")
	}
	clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD128")
	t.Cleanup(func() { clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD128") })

	d := &HardwareDetector{Run: func(_ context.Context, cmd *exec.Cmd) error {
		args := confinedArguments(t, cmd)
		enc := argValue(args, "-c:v")
		if enc == "" {
			return nil
		}
		if enc == "av1_vaapi" {
			if cmd.Stderr != nil {
				_, _ = cmd.Stderr.Write([]byte("[av1_vaapi] No usable encoding entrypoint found.\n"))
			}
			return errors.New("exit status 218")
		}
		if argValue(args, "-b:v") == "200k" {
			if cmd.Stderr != nil {
				_, _ = cmd.Stderr.Write([]byte("[" + enc + " @ 0x1] Driver does not support any RC mode compatible with selected options (supported modes: CQP).\n"))
			}
			return errors.New("exit status 234")
		}
		if argValue(args, "-rc_mode") != "CQP" || argValue(args, "-qp") == "" {
			return errors.New("expected CQP mode args")
		}
		return nil
	}}

	probe := d.Probe(context.Background(), fakeFFmpeg(t), BackendVAAPI, "/dev/dri/renderD128")
	if !probe.Available || probe.Reason != ProbeAvailable {
		t.Fatalf("CQP-only VA-API probe failed: %+v", probe)
	}
	if !probe.ScaleFilters || !probe.ToneMapFilters || !probe.ToneMapWithoutMastering || !probe.DeinterlaceFilters {
		t.Fatalf("CQP-only VA-API filter probes did not use CQP args: %+v", probe)
	}
	if !probe.OutputEncoders["h264:8"] || !probe.OutputQuality["h264:8"] || !probe.CQPOnly("h264", 8) {
		t.Fatalf("h264:8 CQP-only capability not recorded: %+v", probe)
	}
	if !probe.OutputEncoders["hevc:8"] || !probe.OutputQuality["hevc:8"] || !probe.CQPOnly("hevc", 8) {
		t.Fatalf("hevc:8 CQP-only capability not recorded: %+v", probe)
	}
	if probe.OutputEncoders["av1:8"] {
		t.Fatalf("unsupported av1:8 should remain false: %+v", probe)
	}

	// Bitrate-targeted conversion must emit CQP args and never pass a non-zero -b:v or -maxrate.
	bitrateHigh := ConversionTarget{VideoCodec: "h264", BitDepth: 8, Width: 1920, Height: 1080, RateControl: "bitrate", VideoBitrateBPS: 8_000_000}
	graphHigh, err := BuildConversion(ConversionRequest{Target: &bitrateHigh, ConvertVideo: true, Probe: probe})
	if err != nil {
		t.Fatal(err)
	}
	if graphHigh.Backend != BackendVAAPI || argValue(graphHigh.Video, "-rc_mode") != "CQP" || argValue(graphHigh.Video, "-b:v") != "0" {
		t.Fatalf("bitrate conversion did not use CQP on CQP-only VA-API: %v", graphHigh.Video)
	}
	if argValue(graphHigh.Video, "-maxrate") != "" || argValue(graphHigh.Video, "-bufsize") != "" {
		t.Fatalf("CQP conversion should omit -maxrate/-bufsize: %v", graphHigh.Video)
	}
	qpHigh, err := strconv.Atoi(argValue(graphHigh.Video, "-qp"))
	if err != nil || qpHigh < 18 || qpHigh > 36 {
		t.Fatalf("unexpected CQP qp for 8Mbps: %v", graphHigh.Video)
	}

	// Lower bitrate ladder rung maps to a higher QP.
	bitrateLow := ConversionTarget{VideoCodec: "h264", BitDepth: 8, Width: 1920, Height: 1080, RateControl: "bitrate", VideoBitrateBPS: 2_000_000}
	graphLow, err := BuildConversion(ConversionRequest{Target: &bitrateLow, ConvertVideo: true, Probe: probe})
	if err != nil {
		t.Fatal(err)
	}
	qpLow, err := strconv.Atoi(argValue(graphLow.Video, "-qp"))
	if err != nil || qpLow <= qpHigh {
		t.Fatalf("expected lower bitrate rung to use higher QP: high=%d low=%d args=%v", qpHigh, qpLow, graphLow.Video)
	}

	// Capped quality mode must also stay in CQP rather than emitting -b:v <cap>.
	capped := ConversionTarget{VideoCodec: "h264", BitDepth: 8, Width: 1920, Height: 1080, RateControl: "quality", VideoBitrateBPS: 4_000_000}
	graphCapped, err := BuildConversion(ConversionRequest{Target: &capped, ConvertVideo: true, Probe: probe})
	if err != nil {
		t.Fatal(err)
	}
	if graphCapped.Backend != BackendVAAPI || argValue(graphCapped.Video, "-rc_mode") != "CQP" || argValue(graphCapped.Video, "-b:v") != "0" || argValue(graphCapped.Video, "-maxrate") != "" {
		t.Fatalf("capped quality conversion did not stay in CQP: %v", graphCapped.Video)
	}

	// A normal (non-CQP-only) VA-API probe keeps bitrate-based rate control.
	normalProbe := probe
	normalProbe.OutputCQPOnly = nil
	graphNormal, err := BuildConversion(ConversionRequest{Target: &bitrateHigh, ConvertVideo: true, Probe: normalProbe})
	if err != nil {
		t.Fatal(err)
	}
	if argValue(graphNormal.Video, "-b:v") != "8000000" || argValue(graphNormal.Video, "-rc_mode") != "" {
		t.Fatalf("normal VA-API probe lost bitrate control: %v", graphNormal.Video)
	}
}

func TestVAAPIPerCodecCQPOnlyFallback(t *testing.T) {
	if !backendSpecs[BackendVAAPI].supported() {
		t.Skip("VA-API requires Linux")
	}
	clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD129")
	t.Cleanup(func() { clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD129") })

	d := &HardwareDetector{Run: func(_ context.Context, cmd *exec.Cmd) error {
		args := confinedArguments(t, cmd)
		enc := argValue(args, "-c:v")
		if enc == "hevc_vaapi" && argValue(args, "-b:v") == "200k" {
			if cmd.Stderr != nil {
				_, _ = cmd.Stderr.Write([]byte("[hevc_vaapi @ 0x1] Driver does not support any RC mode compatible with selected options (supported modes: CQP).\n"))
			}
			return errors.New("exit status 234")
		}
		return nil
	}}

	probe := d.Probe(context.Background(), fakeFFmpeg(t), BackendVAAPI, "/dev/dri/renderD129")
	if !probe.Available || probe.CQPOnly("h264", 8) || !probe.CQPOnly("hevc", 8) || !probe.OutputEncoders["hevc:8"] || !probe.OutputQuality["hevc:8"] {
		t.Fatalf("per-codec CQP fallback not recorded accurately: %+v", probe)
	}
	hevcTarget := ConversionTarget{VideoCodec: "hevc", BitDepth: 8, Width: 1920, Height: 1080, RateControl: "bitrate", VideoBitrateBPS: 5_000_000}
	hevcGraph, err := BuildConversion(ConversionRequest{Target: &hevcTarget, ConvertVideo: true, Probe: probe, Toolchain: targetFacts()})
	if err != nil || argValue(hevcGraph.Video, "-c:v") != "hevc_vaapi" || argValue(hevcGraph.Video, "-rc_mode") != "CQP" {
		t.Fatalf("hevc_vaapi did not use CQP: %+v err=%v", hevcGraph, err)
	}
	h264Target := ConversionTarget{VideoCodec: "h264", BitDepth: 8, Width: 1920, Height: 1080, RateControl: "bitrate", VideoBitrateBPS: 5_000_000}
	h264Graph, err := BuildConversion(ConversionRequest{Target: &h264Target, ConvertVideo: true, Probe: probe, Toolchain: targetFacts()})
	if err != nil || argValue(h264Graph.Video, "-c:v") != "h264_vaapi" || argValue(h264Graph.Video, "-b:v") != "5000000" {
		t.Fatalf("h264_vaapi did not keep bitrate mode: %+v err=%v", h264Graph, err)
	}
}

func TestVAAPIGenericFailureDoesNotRetryCQP(t *testing.T) {
	if !backendSpecs[BackendVAAPI].supported() {
		t.Skip("VA-API requires Linux")
	}
	clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD130")
	t.Cleanup(func() { clearDeviceCircuit(BackendVAAPI, "/dev/dri/renderD130") })

	calls := 0
	d := &HardwareDetector{Run: func(_ context.Context, cmd *exec.Cmd) error {
		calls++
		if cmd.Stderr != nil {
			_, _ = cmd.Stderr.Write([]byte("Device creation failed: -542398533.\n"))
		}
		return errors.New("device creation failed")
	}}

	probe := d.Probe(context.Background(), fakeFFmpeg(t), BackendVAAPI, "/dev/dri/renderD130")
	if probe.Available || probe.Reason != ProbeEncodeFailed || calls != 1 {
		t.Fatalf("generic VA-API failure should fail in 1 call without CQP retry: calls=%d probe=%+v", calls, probe)
	}
}

func TestVAAPICQPEncodeOnRealRenderNode(t *testing.T) {
	if !backendSpecs[BackendVAAPI].supported() {
		t.Skip("VA-API requires Linux")
	}
	if _, err := os.Stat("/dev/dri/renderD128"); err != nil {
		t.Skip("no /dev/dri/renderD128 render node on this host")
	}
	ffmpeg := decodertest.QualifiedFFmpeg(t)
	d := &HardwareDetector{Timeout: 25 * time.Second}
	probe := d.Probe(context.Background(), ffmpeg, BackendVAAPI, "/dev/dri/renderD128")
	if !probe.Available {
		t.Skipf("VA-API unavailable on this host: reason=%s", probe.Reason)
	}
	target := ConversionTarget{VideoCodec: "h264", BitDepth: 8, Width: 320, Height: 180, FrameRate: 24, RateControl: "bitrate", VideoBitrateBPS: 1_500_000}
	graph, err := BuildConversion(ConversionRequest{Target: &target, ConvertVideo: true, Probe: probe})
	if err != nil {
		t.Fatal(err)
	}
	if graph.Backend != BackendVAAPI {
		t.Fatalf("expected VA-API graph, got %s", graph.Backend)
	}
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y"}
	args = append(args, graph.Input...)
	args = append(args, "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=0.5", "-frames:v", "12")
	args = append(args, graph.Video...)
	args = append(args, "-an", "-sn", "-dn", "-f", "null", "-")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	detail, err := d.runObserved(ctx, ffmpeg, args, nil)
	if err != nil {
		t.Fatalf("real VA-API conversion graph failed (cqpOnly=%v): %v\ndetail: %s\nargs: %v", probe.CQPOnly("h264", 8), err, detail, args)
	}
	if !strings.Contains(strings.Join(graph.Video, " "), "h264_vaapi") {
		t.Fatalf("expected h264_vaapi in video args: %v", graph.Video)
	}
}
