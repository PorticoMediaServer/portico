package decoder

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

func TestToolchainFactsKeepsJoinQualificationPrivate(t *testing.T) {
	raw, err := json.Marshal(ToolchainFacts{DolbyVisionDualLayerJoin: true, DolbyVisionProfile7To81: true})
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	if _, exists := wire["dolbyVisionDualLayerJoin"]; exists {
		t.Fatal("private join qualification escaped through the capacity toolchain response")
	}
	if wire["dolbyVisionProfile7To81"] != true {
		t.Fatal("existing public profile conversion fact changed")
	}
}

func TestToolchainListFormats(t *testing.T) {
	for _, version := range []string{"4.4", "6.1", "8.1"} {
		t.Run(version, func(t *testing.T) {
			enc := parseToolList("Encoders:\n V..... = Video\n ------\n V....D libx264 H.264\n A..... aac AAC\n", "encoders")
			filters := parseToolList("Filters:\n ... = support\n ---\n .SC zscale V->V Convert\n T.. tonemap V->V Tone map\n", "filters")
			if !enc["libx264"] || !enc["aac"] || enc["="] || !filters["zscale"] || !filters["tonemap"] {
				t.Fatal(enc, filters)
			}
		})
	}
}
func TestInstalledToolchain(t *testing.T) {
	path := decodertest.QualifiedFFmpeg(t)
	f, e := ProbeToolchain(context.Background(), path)
	if e != nil {
		t.Fatal(e)
	}
	if !f.Encoders["aac"] || !f.Muxers["mp4"] || !f.Decoders["h264"] {
		t.Fatalf("%+v", f)
	}
	if missing := f.MissingRequired(); len(missing) > 0 {
		decodertest.Unavailable(t, fmt.Sprintf("toolchain missing requirements: %v", missing))
	}
	t.Log(f.Version, f.MissingRequired())
}
func TestHardwareRuntimeCircuit(t *testing.T) {
	clearHardwareCircuit(BackendNVENC)
	defer clearHardwareCircuit(BackendNVENC)
	for i := 0; i < 3; i++ {
		RecordHardwareFailure(BackendNVENC)
	}
	if !hardwareCircuitOpen(BackendNVENC) {
		t.Fatal("did not open")
	}
	clearHardwareCircuit(BackendNVENC)
	if hardwareCircuitOpen(BackendNVENC) {
		t.Fatal("did not reset")
	}
}

// The trial of a graphics-device filter gets what a conversion using that filter gets, read
// access to the graphics drivers and the render device, and nothing else: no source, no
// network, no folder to write in.
func TestTheGraphicsFilterTrialGetsGraphicsAccessAndNothingElse(t *testing.T) {
	for _, device := range []string{"vulkan=tone", "opencl=tone"} {
		job := toneMapProbeJob("/usr/bin/ffmpeg", device, "hwupload,hwdownload")
		if !job.Hardware {
			t.Fatalf("the %s trial cannot see a graphics driver, so it can never pass", device)
		}
		if job.Loopback != "" || len(job.ReadPaths) > 0 || len(job.WriteDirs) > 0 || len(job.Files) > 0 {
			t.Fatal("the trial must not gain source, network or output access", job)
		}
	}
}

func TestToolchainReportsMissingRequiredAndMissingLibplacebo(t *testing.T) {
	trueBin, err := exec.LookPath("true")
	if err != nil {
		t.Skip(err)
	}
	fakeRunner := func(filters, hwaccels string) toolchainProbeRunner {
		return func(_ context.Context, job mediaexec.Job) (string, error) {
			if len(job.Args) >= 2 {
				switch job.Args[1] {
				case "-version":
					return "ffmpeg version 6.1-distro\nconfiguration: --disable-libx264\n", nil
				case "-encoders":
					return "Encoders:\n A..... aac AAC\n", nil
				case "-decoders":
					return "Decoders:\n V..... h264 H.264\n", nil
				case "-filters":
					return filters, nil
				case "-muxers":
					return "Muxers:\n E mp4 MP4\n", nil
				case "-hwaccels":
					return hwaccels, nil
				case "-bsfs":
					return "Bitstream filters:\n", nil
				}
			}
			return "", nil
		}
	}

	facts, err := tryGraphicsFilters(context.Background(), trueBin, ToolchainFacts{
		Version:  "6.1-distro",
		Encoders: map[string]bool{"aac": true},
		Decoders: map[string]bool{"h264": true},
		Filters:  map[string]bool{"scale": true},
		Muxers:   map[string]bool{"mp4": true},
		HWAccels: map[string]bool{"vaapi": true},
	}, fakeRunner("Filters:\n ... scale V->V\n", "Hardware acceleration methods:\nvaapi\n"))
	if err != nil {
		// Identity check runs against trueBin; pass its actual identity.
		id, cacheable, idErr := inventoryIdentity(context.Background(), trueBin)
		if idErr != nil {
			t.Fatal(idErr)
		}
		facts, err = tryGraphicsFilters(context.Background(), trueBin, ToolchainFacts{
			Identity:           id,
			inventoryCacheable: cacheable,
			Version:            "6.1-distro",
			Encoders:           map[string]bool{"aac": true},
			Decoders:           map[string]bool{"h264": true},
			Filters:            map[string]bool{"scale": true},
			Muxers:             map[string]bool{"mp4": true},
			HWAccels:           map[string]bool{"vaapi": true},
		}, fakeRunner("Filters:\n ... scale V->V\n", "Hardware acceleration methods:\nvaapi\n"))
		if err != nil {
			t.Fatal(err)
		}
	}
	if facts.VulkanAvailable || facts.VulkanReason != VulkanReasonMissingLibplacebo {
		t.Fatalf("missing libplacebo should set VulkanReason=%q, got available=%v reason=%q", VulkanReasonMissingLibplacebo, facts.VulkanAvailable, facts.VulkanReason)
	}
	missing := strings.Join(facts.MissingRequired(), ",")
	for _, want := range []string{"encoder:libx264", "filter:zscale", "filter:tonemap", "filter:subtitles", "muxer:hls"} {
		if !strings.Contains(missing, want) {
			t.Fatalf("MissingRequired missing %q in %q", want, missing)
		}
	}

	id, cacheable, err := inventoryIdentity(context.Background(), trueBin)
	if err != nil {
		t.Fatal(err)
	}
	noVulkan, err := tryGraphicsFilters(context.Background(), trueBin, ToolchainFacts{
		Identity:           id,
		inventoryCacheable: cacheable,
		Version:            "6.1-distro",
		Filters:            map[string]bool{"libplacebo": true},
		HWAccels:           map[string]bool{},
	}, fakeRunner("Filters:\n ... libplacebo V->V\n", "Hardware acceleration methods:\n"))
	if err != nil {
		t.Fatal(err)
	}
	if noVulkan.VulkanAvailable || noVulkan.VulkanReason != VulkanReasonMissingHWAccel {
		t.Fatalf("missing vulkan hwaccel should set VulkanReason=%q, got available=%v reason=%q", VulkanReasonMissingHWAccel, noVulkan.VulkanAvailable, noVulkan.VulkanReason)
	}
}
