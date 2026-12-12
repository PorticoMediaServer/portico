//go:build linux

package decoder

import (
	"context"
	"testing"
)

func TestHardwareProbeSkipsIdentityForUnsupportedPlatforms(t *testing.T) {
	d := &HardwareDetector{}
	for _, backend := range []HardwareBackend{BackendVideoToolbox, BackendAMF} {
		// Using a non-existent path verifies Probe returns ProbeUnsupportedPlatform before
		// touching executable resolution or runtime identity hashing.
		got := d.Probe(context.Background(), "/nonexistent/ffmpeg", backend, "")
		if got.Reason != ProbeUnsupportedPlatform || got.Identity != "" {
			t.Fatalf("Probe(%s) = %+v, want Reason=%q and empty Identity", backend, got, ProbeUnsupportedPlatform)
		}
	}
}
