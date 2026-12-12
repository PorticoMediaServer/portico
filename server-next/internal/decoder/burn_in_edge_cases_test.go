package decoder

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
)

func TestEscapeFilterPathWhitespaceAndSpecialChars(t *testing.T) {
	// Verify leading/trailing whitespace, tabs, quotes, colons, brackets, commas,
	// semicolons, backslashes, and Unicode survive both AVOption and filtergraph layers.
	samples := []string{
		"/tmp/dir/sub.ass ",
		"/tmp/ sub.ass",
		"/tmp/a\tb.ass\t",
		"/tmp/it's [100%] a:b,c;d=e.ass",
		`/tmp/dir\slash\sub.ass`,
		"/tmp/日本語 café [v2] .ass ",
	}
	for _, path := range samples {
		escaped := escapeFilterPath(path)
		if strings.HasSuffix(path, " ") && !strings.HasSuffix(escaped, `\\\ `) {
			t.Fatalf("trailing space not double-escaped for %q: %q", path, escaped)
		}
		if strings.HasSuffix(path, "\t") && !strings.HasSuffix(escaped, "\\\\\\\t") {
			t.Fatalf("trailing tab not double-escaped for %q: %q", path, escaped)
		}
	}

	ffmpeg := decodertest.QualifiedFFmpeg(t)
	probeCtx, cancelProbe := context.WithTimeout(context.Background(), 30*time.Second)
	facts, err := ProbeToolchain(probeCtx, ffmpeg)
	cancelProbe()
	if err != nil {
		t.Fatal(err)
	}
	if !facts.Filters["ass"] {
		decodertest.Unavailable(t, "libass required")
	}
	pack, err := Fonts()
	if err != nil {
		t.Fatal(err)
	}
	assBody := []byte("[Script Info]\nScriptType: v4.00+\nPlayResX: 160\nPlayResY: 90\n" +
		"[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Bold, Alignment\n" +
		"Style: Default,Arial,24,&H00FFFFFF,1,5\n" +
		"[Events]\nFormat: Layer, Start, End, Style, Text\n" +
		"Dialogue: 0,0:00:00.00,0:00:01.00,Default,HELLO\n")

	names := []string{
		"sub.ass ",
		" sub.ass",
		"it's [100%] a:b,c;d=e.ass",
		"日本語 café [v2] .ass ",
	}
	if runtime.GOOS != "windows" {
		names = append(names, "a\tb.ass\t", `dir\slash\sub.ass`)
	}
	root := t.TempDir()
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			subPath := filepath.Join(root, name)
			if err := os.WriteFile(subPath, assBody, 0600); err != nil {
				t.Skipf("host filesystem rejected filename %q: %v", name, err)
			}
			fontsDir := filepath.Join(root, "fonts "+strings.ReplaceAll(name, string(filepath.Separator), "_")+" ")
			if err := os.MkdirAll(fontsDir, 0700); err != nil {
				t.Skipf("host filesystem rejected dir %q: %v", fontsDir, err)
			}
			graph, err := BuildConversion(ConversionRequest{
				ConvertVideo:   true,
				SoftwarePreset: "ultrafast",
				BurnIn:         &BurnIn{File: subPath, FontsDirectory: fontsDir, Format: "ass"},
				Toolchain:      &facts,
			})
			if err != nil {
				t.Fatalf("BuildConversion(%q): %v", subPath, err)
			}
			args := []string{"-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=black:s=160x90:r=1:d=1"}
			for i := 0; i < len(graph.Video); i++ {
				if graph.Video[i] == "-profile:v" || graph.Video[i] == "-level:v" {
					i++
					continue
				}
				args = append(args, graph.Video[i])
			}
			args = append(args, "-an", "-frames:v", "1", "-f", "null", "-")
			cmd := exec.CommandContext(ctx, ffmpeg, args...)
			cmd.Env = append(os.Environ(), "FONTCONFIG_FILE="+pack.Config)
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			if err := cmd.Run(); err != nil {
				t.Fatalf("ffmpeg failed for %q: %v (%s)", name, err, stderr.String())
			}
		})
	}
}

func TestNVIDIAMultiGPUBitmapBurnInUsesSelectedDevice(t *testing.T) {
	burn := BurnIn{File: "/media/subtitle.sup", Format: "pgs", Width: 1920, Height: 1080}
	graph, _, err := hardwareBurnInGraphForDevice(BackendNVENC, "1", burn, "format=yuv420p,hwupload_cuda=device=1", "scale_cuda=w=1280:h=720,scale_cuda=format=nv12")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(graph, "hwupload_cuda=device=1[burn_cues]") {
		t.Fatalf("expected subtitle upload on CUDA device 1, got %s", graph)
	}
	if !backendSpecs[BackendNVENC].supported() {
		return
	}
	conv, err := BuildConversion(ConversionRequest{
		SourceVideoCodec: "h264",
		SourceBitDepth:   8,
		ConvertVideo:     true,
		MaxWidth:         1280,
		MaxHeight:        720,
		BurnIn:           &burn,
		Probe: HardwareProbe{
			Backend:        BackendNVENC,
			Available:      true,
			Device:         "1",
			Reason:         ProbeAvailable,
			Encoder:        "h264_nvenc",
			OutputEncoders: map[string]bool{"h264:8": true},
			OutputQuality:  map[string]bool{"h264:8": true},
			NativeFilters:  true,
			ScaleFilters:   true,
			BurnInFilters:  true,
		},
		Target: &ConversionTarget{VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr"},
	})
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(conv.Video, " ")
	if !strings.Contains(joined, "hwupload_cuda=device=1[burn_cues]") {
		t.Fatalf("expected multi-GPU NVENC burn-in to bind subtitle upload to device=1, got %s", joined)
	}
}
