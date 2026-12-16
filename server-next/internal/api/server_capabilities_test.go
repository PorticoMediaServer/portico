package api

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/dvr"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaengine"
)

// toolsEngine is a media engine that says what its tools can do.
type toolsEngine struct {
	*fakeEngine
	caps mediaengine.Capabilities
}

func (e *toolsEngine) Capabilities(context.Context) mediaengine.Capabilities { return e.caps }

func capability(t *testing.T, all ServerCapabilities, area, name string) Capability {
	t.Helper()
	for _, c := range all.Items {
		if c.Area == area && c.Name == name {
			return c
		}
	}
	t.Fatalf("no %s %s in %+v", area, name, all.Items)
	return Capability{}
}

// "What this server can do" says what works and, for what does not, why: FFmpeg, each
// graphics backend tried, the folders the server writes to, and the decoder's protection. It
// is the engine's own answer, and the folders are looked at again only after a minute. Nobody
// but the owner may read it.
func TestWhatThisServerCanDoSaysWhatWorksAndWhyNot(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	clock := newRigClock(time.Now())
	s.setClock(clock.Now)
	read := func() ServerCapabilities {
		t.Helper()
		return get[ServerCapabilities](t, s, owner, "/v1/admin/capabilities")
	}

	// Before the engine has answered, FFmpeg and the graphics devices are being checked.
	all := read()
	if c := capability(t, all, "ffmpeg", "ffmpeg"); c.State != "checking" {
		t.Fatalf("before the engine: %+v", c)
	}
	if c := capability(t, all, "folders", "data"); c.State != "works" || c.Path != s.dataDir {
		t.Fatalf("the data folder: %+v", c)
	}
	for _, name := range []string{"decoder_sandbox", "decoder_network_isolation"} {
		if c := capability(t, all, "protection", name); c.State == "" || c.State == "works" && c.Detail == "" {
			t.Fatalf("the protection: %+v", c)
		}
	}

	conversions, recordings := t.TempDir(), filepath.Join(t.TempDir(), "Recorded TV")
	// The parent is not Portico's folder. Looking at a missing recordings folder
	// must work without creating a probe file in that parent.
	if os.Geteuid() != 0 {
		parent := filepath.Dir(recordings)
		if err := os.Chmod(parent, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(parent, 0o700) })
	}
	s.setDVROptions(dvr.Options{Folder: recordings})
	engine := &toolsEngine{fakeEngine: &fakeEngine{}, caps: mediaengine.Capabilities{Converter: true, FFmpeg: "/opt/ffmpeg", Version: "7.1",
		ConversionFolder: conversions, Graphics: []decoder.HardwareProbe{
			{Backend: decoder.BackendNVENC, Reason: decoder.ProbeEncodeFailed},
			{Backend: decoder.BackendVAAPI, Available: true, Encoder: "h264_vaapi"},
		}, VulkanProblem: "no device"}}
	s.playback.SetEngine(engine, engine)
	clock.Add(time.Minute)
	all = read()
	if c := capability(t, all, "ffmpeg", "ffmpeg"); c.State != "works" || c.Path != "/opt/ffmpeg" || c.Detail != "FFmpeg 7.1" {
		t.Fatalf("FFmpeg: %+v", c)
	}
	if c := capability(t, all, "graphics", "graphics"); c.State != "works" {
		t.Fatalf("the graphics devices: %+v", c)
	}
	if c := capability(t, all, "graphics", "nvenc"); c.State != "does_not_work" || c.Reason != decoder.ProbeEncodeFailed || c.Detail == "" {
		t.Fatalf("NVENC: %+v", c)
	}
	if c := capability(t, all, "graphics", "vaapi"); c.State != "works" {
		t.Fatalf("VA-API: %+v", c)
	}
	if c := capability(t, all, "graphics", "vulkan"); c.State != "does_not_work" || c.Reason != "vulkan_unavailable" {
		t.Fatalf("Vulkan: %+v", c)
	}
	if c := capability(t, all, "folders", "conversions"); c.State != "works" || c.Path != conversions {
		t.Fatalf("the conversions folder: %+v", c)
	}
	if c := capability(t, all, "folders", "recordings"); c.State != "not_used" {
		t.Fatalf("a recordings folder not made yet: %+v", c)
	}
	if c := capability(t, all, "folders", "backups"); c.State != "works" {
		t.Fatalf("the backups folder: %+v", c)
	}

	// A folder the server cannot write to says so, and is looked at again only after a minute.
	if os.Geteuid() != 0 {
		os.Chmod(conversions, 0o500)
		t.Cleanup(func() { os.Chmod(conversions, 0o700) })
		if c := capability(t, read(), "folders", "conversions"); c.State != "works" {
			t.Fatalf("looked at again within the minute: %+v", c)
		}
		clock.Add(time.Minute)
		if c := capability(t, read(), "folders", "conversions"); c.State != "does_not_work" || c.Reason != "not_writable" {
			t.Fatalf("a folder it cannot write to: %+v", c)
		}
	}

	// No graphics device works; software encoding chosen; no FFmpeg at all.
	engine.caps.Graphics = engine.caps.Graphics[:1]
	if c := capability(t, read(), "graphics", "graphics"); c.State != "does_not_work" || c.Reason != decoder.HardwareFactReasonNoDevice {
		t.Fatalf("no graphics device works: %+v", c)
	}
	engine.caps.SoftwareEncoding = true
	if c := capability(t, read(), "graphics", "graphics"); c.State != "not_used" || c.Reason != "software_encoding_chosen" {
		t.Fatalf("software encoding chosen: %+v", c)
	}
	engine.caps = mediaengine.Capabilities{ConversionFolder: conversions}
	all = read()
	if c := capability(t, all, "ffmpeg", "ffmpeg"); c.State != "does_not_work" || c.Reason != "ffmpeg_not_found" {
		t.Fatalf("no FFmpeg: %+v", c)
	}
	if c := capability(t, all, "graphics", "graphics"); c.State != "does_not_work" || c.Reason != "no_ffmpeg" {
		t.Fatalf("graphics without FFmpeg: %+v", c)
	}

	for _, token := range []string{"", memberToken(t, s, owner)} {
		if code := status(t, s, "GET", "/v1/admin/capabilities", token, nil); code != 401 && code != 403 {
			t.Errorf("someone other than the owner was answered %d", code)
		}
	}
}

func TestFolderCheckKeepsOnlyOneLookInFlight(t *testing.T) {
	t.Parallel()
	var look folderLook
	look.mu.Lock()
	defer look.mu.Unlock()
	var calls atomic.Int32
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	problem := errors.New("drive answered")
	check := func() error { calls.Add(1); <-release; return problem }
	folder := filepath.Join(t.TempDir(), "recordings")
	if err := look.check(folder, check); err == nil {
		t.Fatal("hung drive did not time out")
	}
	if err := look.check(folder, check); err == nil {
		t.Fatal("hung drive did not time out again")
	}
	if calls.Load() != 1 {
		t.Fatalf("started %d checks for one folder", calls.Load())
	}
	// A separate folder can still finish while this drive has not answered.
	if err := look.check(t.TempDir(), func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	// Complete and consume the original result; no replacement check is run.
	release <- struct{}{}
	if err := look.check(folder, check); !errors.Is(err, problem) {
		t.Fatalf("lost original result: %v", err)
	}
	if calls.Load() != 1 || len(look.pending) != 0 {
		t.Fatal("finished check was retained or replaced")
	}
}

func TestCapabilitiesReportStrippedFFmpegAndMissingLibplacebo(t *testing.T) {
	t.Parallel()
	stripped := ffmpegCapability(mediaengine.Capabilities{
		Converter: true,
		FFmpeg:    "/usr/bin/ffmpeg",
		Version:   "6.1-distro",
		Problem:   "encoder:libx264, filter:subtitles, filter:tonemap, filter:zscale",
	})
	if stripped.State != "does_not_work" || stripped.Reason != "ffmpeg_missing_components" || !strings.Contains(stripped.Detail, "encoder:libx264") {
		t.Fatalf("stripped distro FFmpeg should report degraded/broken with missing components: %+v", stripped)
	}

	noLibplacebo := graphicsCapabilities(mediaengine.Capabilities{
		Converter:     true,
		Vulkan:        false,
		VulkanProblem: decoder.VulkanReasonMissingLibplacebo,
	})
	var vulkan Capability
	for _, c := range noLibplacebo {
		if c.Name == "vulkan" {
			vulkan = c
		}
	}
	if vulkan.State != "does_not_work" || vulkan.Reason != "libplacebo_missing" ||
		!strings.Contains(vulkan.Detail, "libplacebo") ||
		strings.Contains(vulkan.Detail, "found no working Vulkan graphics device") {
		t.Fatalf("missing libplacebo reported inaccurately: %+v", vulkan)
	}

	noHWAccel := graphicsCapabilities(mediaengine.Capabilities{
		Converter:     true,
		Vulkan:        false,
		VulkanProblem: decoder.VulkanReasonMissingHWAccel,
	})
	vulkan = Capability{}
	for _, c := range noHWAccel {
		if c.Name == "vulkan" {
			vulkan = c
		}
	}
	if vulkan.State != "does_not_work" || vulkan.Reason != "vulkan_hwaccel_missing" {
		t.Fatalf("missing vulkan hwaccel reported inaccurately: %+v", vulkan)
	}
}
