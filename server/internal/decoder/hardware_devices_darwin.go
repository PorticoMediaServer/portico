//go:build darwin

package decoder

import (
	"context"
	"runtime"
	"strings"

	"golang.org/x/sys/unix"
)

// DiscoverHardwareDevices reports the Apple VideoToolbox media engine on macOS
// so Settings > Streaming shows the host's hardware device, formats, and active
// state cleanly rather than an empty device list.
func DiscoverHardwareDevices(ctx context.Context) []HardwareDevice {
	return discoverDarwinDevices(ctx, func(name string) string {
		v, err := unix.Sysctl(name)
		if err != nil {
			return ""
		}
		return strings.TrimSpace(v)
	})
}

func discoverDarwinDevices(ctx context.Context, sysctl func(string) string) []HardwareDevice {
	if ctx.Err() != nil {
		return nil
	}
	name := strings.TrimSpace(sysctl("machdep.cpu.brand_string"))
	vendor := ""
	switch {
	case strings.HasPrefix(name, "Apple"):
		vendor = "0x106b"
	case runtime.GOARCH == "arm64":
		name = "Apple Silicon"
		vendor = "0x106b"
	case name == "":
		name = "Apple VideoToolbox"
	}
	device := HardwareDevice{
		ID:       "videotoolbox-default",
		Name:     name,
		Vendor:   vendor,
		Driver:   "videotoolbox",
		Backends: []HardwareBackend{BackendVideoToolbox},
	}
	return append([]HardwareDevice{device}, discoverNVIDIADevices(ctx)...)
}
