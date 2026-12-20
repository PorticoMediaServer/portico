package decoder

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestHardwareDeinterlaceRequiresItsOwnProbeAndPreservesFilterOrder(t *testing.T) {
	backend := BackendVAAPI
	if !backendSpecs[backend].supported() {
		t.Skip("VAAPI graph requires Linux")
	}
	request := ConversionRequest{ConvertVideo: true, Deinterlace: true, SourceVideoCodec: "h264", SourceBitDepth: 8,
		Probe: HardwareProbe{Backend: backend, Available: true, ScaleFilters: true, DecodeCodecs: map[string]bool{"h264:8": true}}}
	graph, err := BuildConversion(request)
	filter := argValue(graph.Video, "-vf")
	if err != nil || !strings.HasPrefix(filter, "hwdownload,format=nv12,yadif=") || strings.Contains(filter, "deinterlace_vaapi") {
		t.Fatal("unprobed deinterlacer bypassed the software fallback", graph, err)
	}
	request.Probe.DeinterlaceFilters = true
	graph, err = BuildConversion(request)
	filter = argValue(graph.Video, "-vf")
	if err != nil || !strings.HasPrefix(filter, nativeDeinterlace(backend)+",") || strings.Contains(filter, "hwdownload") {
		t.Fatal("qualified hardware deinterlace did not stay on device surfaces", graph, err)
	}
	found := false
	for _, stage := range graph.Stages {
		if stage.Operation == StageDeinterlace {
			found = stage.Execution == ExecutionHardware
		}
	}
	if !found {
		t.Fatal("hardware deinterlacing not reported by the actual graph", graph.Stages)
	}
	request.SoftwareDecode = true
	graph, err = BuildConversion(request)
	filter = argValue(graph.Video, "-vf")
	if err != nil || !strings.Contains(filter, "hwupload") || !strings.Contains(filter, "deinterlace_vaapi") || strings.Index(filter, "hwupload") > strings.Index(filter, "deinterlace_vaapi") ||
		argValue(graph.Input, "-hwaccel") != "" {
		t.Fatal("software-decode frames did not upload before hardware deinterlace", graph, err)
	}
}

func TestHardwareDeinterlaceProbeUsesInterlacedInputAndCannotBypassFilter(t *testing.T) {
	backend := supportedTestBackend(t)
	spec := backendSpecs[backend]
	if spec.upload == "" {
		backend, spec = BackendVAAPI, backendSpecs[BackendVAAPI]
	}
	wantBackend := backend
	calls := 0
	d := HardwareDetector{Run: func(_ context.Context, cmd *exec.Cmd) error {
		calls++
		args := confinedArguments(t, cmd)
		filter := argValue(args, "-vf")
		if !strings.HasPrefix(filter, "setfield=tff,") || !strings.HasSuffix(filter, nativeDeinterlace(wantBackend)) {
			t.Fatal("progressive/filter-free probe could falsely pass", args)
		}
		return errors.New("controlled deinterlacer unavailable")
	}}
	if d.probeDeinterlace(context.Background(), fakeFFmpeg(t), spec, backend, "", time.Second, false) || calls != 1 {
		t.Fatal("failed deinterlace test became available", calls)
	}
	if d.probeDeinterlace(context.Background(), fakeFFmpeg(t), backendSpec{}, BackendVideoToolbox, "", time.Second, false) || calls != 1 {
		t.Fatal("missing upload/filter chain became a deinterlace capability", calls)
	}
	// With VideoToolbox's real spec (scale_vt present), probeDeinterlace runs bwdif_videotoolbox.
	wantBackend = BackendVideoToolbox
	if d.probeDeinterlace(context.Background(), fakeFFmpeg(t), backendSpecs[BackendVideoToolbox], BackendVideoToolbox, "", time.Second, false) || calls != 2 {
		t.Fatalf("expected VideoToolbox deinterlace probe to run once (calls=%d)", calls)
	}
}

func TestVideoToolboxAndAMFStayOnGPUWithoutCPUBounce(t *testing.T) {
	for _, tc := range []struct {
		backend     HardwareBackend
		deinterlace bool
		wantFilter  string
	}{
		{BackendVideoToolbox, true, "bwdif_videotoolbox="},
		{BackendVideoToolbox, false, "scale_vt="},
		{BackendAMF, false, "vpp_amf="},
	} {
		t.Run(string(tc.backend), func(t *testing.T) {
			saved := backendSpecs[tc.backend]
			spec := saved
			spec.platforms = []string{hostOS}
			backendSpecs[tc.backend] = spec
			defer func() { backendSpecs[tc.backend] = saved }()

			probe := HardwareProbe{
				Backend:            tc.backend,
				Available:          true,
				ScaleFilters:       true,
				DeinterlaceFilters: tc.deinterlace,
				DecodeCodecs:       map[string]bool{"h264:8": true},
			}
			graph, err := BuildConversion(ConversionRequest{
				ConvertVideo:     true,
				Deinterlace:      tc.deinterlace,
				SourceVideoCodec: "h264",
				SourceBitDepth:   8,
				SourceSAR:        "4:3",
				MaxWidth:         1920,
				MaxHeight:        1080,
				Probe:            probe,
			})
			if err != nil {
				t.Fatal(err)
			}
			vf := argValue(graph.Video, "-vf")
			if !strings.Contains(vf, tc.wantFilter) || strings.Contains(vf, "hwdownload") || !strings.Contains(vf, "setsar=1") {
				t.Fatalf("%s bounced to CPU or missed GPU filter/SAR: input=%v video=%v", tc.backend, graph.Input, graph.Video)
			}
			if argValue(graph.Video, "-pix_fmt") != "" {
				t.Fatalf("%s emitted -pix_fmt on native GPU pipeline: %v", tc.backend, graph.Video)
			}
		})
	}
}
