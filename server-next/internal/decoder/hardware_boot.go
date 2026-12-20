package decoder

import (
	"context"
	"os/exec"
	"sync"
	"time"
)

var bootHardware = struct {
	mu       sync.Mutex
	detector *HardwareDetector
	warmed   map[string]bool
	probes   map[string]HardwareProbe
}{
	detector: &HardwareDetector{},
	warmed:   map[string]bool{},
	probes:   map[string]HardwareProbe{},
}

// WarmBootHardware kicks off eager background hardware probing for executable
// once at boot so the first playback request finds a warm verdict instead of
// falling back to software on a cold probe cache.
func WarmBootHardware(ctx context.Context, executable string) {
	if executable == "" {
		return
	}
	path, err := exec.LookPath(executable)
	if err != nil {
		return
	}
	bootHardware.mu.Lock()
	if bootHardware.warmed[path] {
		bootHardware.mu.Unlock()
		return
	}
	bootHardware.warmed[path] = true
	detector := bootHardware.detector
	bootHardware.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	go func() {
		warmCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
		defer cancel()
		if warmCtx.Err() != nil {
			return
		}
		probe := detector.Select(warmCtx, path, "auto", "")
		if probe.Identity != "" && probe.Backend != "" && probe.Backend != BackendSoftware {
			storeBootHardwareProbe(probe.Identity+"/"+string(probe.Backend)+"/"+probe.Device, probe)
		}
	}()
}

func storeBootHardwareProbe(key string, probe HardwareProbe) {
	if key == "" || probe.Identity == "" {
		return
	}
	bootHardware.mu.Lock()
	bootHardware.probes[key] = probe
	bootHardware.mu.Unlock()
}

func lookupBootHardwareProbe(key string) (HardwareProbe, bool) {
	bootHardware.mu.Lock()
	defer bootHardware.mu.Unlock()
	p, ok := bootHardware.probes[key]
	return p, ok
}
