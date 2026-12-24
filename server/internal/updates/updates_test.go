package updates

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/buildinfo"
	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
)

// A newer release at the owner's own address is found and said to be newer; Never looks
// nowhere; a development build is never told a release is newer.
func TestFindsANewerRelease(t *testing.T) {
	asked := 0
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"tag_name":"v1.3.0","name":"Portico 1.3","body":"What is new","html_url":"https://example.invalid/r"}`))
	}))
	defer feed.Close()
	c := &Checker{Version: "v1.2.4", Now: time.Now}
	t.Setenv("PORTICO_UPDATES_ORIGIN", feed.URL)
	if got := c.Check(context.Background()); !got.Newer || got.Newest == nil || got.Newest.Notes != "What is new" {
		raw, _ := json.Marshal(got)
		t.Fatalf("the check found %s", raw)
	}
	if newer("v1.3.0", "dev") || newer("v1.2.4", "v1.2.4") || !newer("v2.0.0", "1.9.9") {
		t.Errorf("version order is wrong")
	}
	if asked != 1 {
		t.Errorf("the feed was asked %d times", asked)
	}
}

func TestPrereleaseSemverComparison(t *testing.T) {
	ordered := []string{
		"v0.1.0-alpha",
		"v0.1.0-alpha.1",
		"v0.1.0-alpha.2",
		"v0.1.0-alpha.10",
		"v0.1.0-alpha.beta",
		"v0.1.0-beta",
		"v0.1.0-beta.1",
		"v0.1.0-beta.2",
		"v0.1.0-rc.1",
		"v0.1.0",
		"v0.1.1-alpha.1",
		"v0.1.1",
	}
	for i := range ordered {
		if newer(ordered[i], ordered[i]) {
			t.Errorf("equal versions should not be newer: %s", ordered[i])
		}
		for j := i + 1; j < len(ordered); j++ {
			if !newer(ordered[j], ordered[i]) {
				t.Errorf("expected %s > %s", ordered[j], ordered[i])
			}
			if newer(ordered[i], ordered[j]) {
				t.Errorf("expected %s NOT > %s", ordered[i], ordered[j])
			}
		}
	}
	if newer("v0.1.0+build.2", "v0.1.0+build.1") {
		t.Error("build metadata must not affect precedence")
	}
	if newer("v0.1.0-", "v0.1.0-alpha.1") || newer("v0.1.0-alpha..1", "v0.1.0-alpha.1") {
		t.Error("malformed prerelease must not be considered newer")
	}
}

func TestDevBuildNeverReportsUpdates(t *testing.T) {
	devVersions := []string{
		buildinfo.Version,
		"0.0.0-dev",
		"v0.0.0-dev",
		"0.0.0-dev+abc123",
		"0.0.0",
		"v0.0.0",
		"0.1.0-dev",
		"dev",
		"",
	}
	for _, current := range devVersions {
		for _, candidate := range []string{"v0.0.1", "v0.1.0", "v1.0.0", "v0.0.0"} {
			if newer(candidate, current) {
				t.Errorf("dev build %q must never see %q as newer", current, candidate)
			}
		}
	}
	if newer("v0.1.0-dev", "0.0.1") || newer("v0.0.0", "0.0.1") {
		t.Error("dev release candidate must never be reported as newer")
	}
	if !newer("v0.1.0", "0.0.1") {
		t.Error("real version 0.0.1 should still see v0.1.0 as newer")
	}

	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"tag_name":"v0.1.0","name":"Portico 0.1.0","body":"First public release","html_url":"https://example.invalid/v0.1.0"}`))
	}))
	defer feed.Close()
	c := &Checker{Version: buildinfo.Version, Now: time.Now}
	t.Setenv("PORTICO_UPDATES_ORIGIN", feed.URL)
	got := c.Check(context.Background())
	if got.Error != "" {
		t.Fatalf("unexpected check error: %s", got.Error)
	}
	if got.Newest == nil || got.Newest.Version != "v0.1.0" {
		t.Fatalf("expected newest v0.1.0, got %+v", got.Newest)
	}
	if got.Newer {
		t.Fatalf("default dev build %q must not report Newer=true for v0.1.0", buildinfo.Version)
	}
}

func TestSafeClientBlocksLoopbackPrivateAndMetadataIPs(t *testing.T) {
	guard := &dialguard.Guard{}
	for _, addr := range []string{
		"127.0.0.1:8080",
		"[::1]:8080",
		"169.254.169.254:80",
		"[fd00:ec2::254]:80",
		"100.100.100.200:80",
		"10.0.0.1:443",
		"172.16.0.5:443",
		"192.168.1.10:443",
		"100.64.0.1:443",
		"[fc00::1]:443",
		"[::ffff:10.0.0.1]:443",
		"[::ffff:169.254.169.254]:80",
		"[::ffff:100.100.100.200]:80",
		"[::ffff:0:10.0.0.1]:443",
		"[::ffff:0:192.168.1.1]:443",
		"[::ffff:0:100.64.0.1]:443",
		"[::ffff:0:127.0.0.1]:80",
		"[64:ff9b::10.0.0.1]:443",
		"[64:ff9b::192.168.1.1]:443",
		"[64:ff9b::100.64.0.1]:443",
		"[64:ff9b:1::140.82.121.6]:443",
		"[2002:c0a8:0101::1]:443",
		"[2002:0a00:0001::1]:443",
		"[2001:0:4136:e378:8000:63bf:f5ff:fffe]:443", // Teredo carrying 10.0.0.1
		"[::10.0.0.1]:443",
	} {
		err := checkUpdateDial(guard, addr)
		if !errors.Is(err, dialguard.ErrForbidden) {
			t.Errorf("expected dial refusal for %s, got %v", addr, err)
		}
	}
	if err := checkUpdateDial(guard, "140.82.121.6:443"); err != nil {
		t.Errorf("public IP should be allowed, got %v", err)
	}

	// Environment proxy must never bypass checkUpdateDial.
	var proxyHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.Write([]byte(`{"tag_name":"v9.9.9"}`))
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)

	// End-to-end: Checker without injected Client refuses a loopback custom URL.
	loopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Write([]byte(`{"tag_name":"v9.9.9"}`))
	}))
	defer loopback.Close()
	c := &Checker{Version: "v1.0.0", Guard: &dialguard.Guard{}, Now: time.Now}
	if _, err := c.fetch(context.Background(), loopback.URL, false, "stable"); err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Fatalf("expected SSRF refusal on loopback custom URL, got %v", err)
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("env proxy intercepted %d requests; Proxy must remain nil", proxyHits.Load())
	}
}

func TestInstallKindDetectsContainers(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("container detection applies on Linux")
	}
	origExists := fileExists
	t.Cleanup(func() { fileExists = origExists })
	fileExists = func(string) bool { return false }
	t.Setenv("PORTICO_CONTAINER", "")
	t.Setenv("container", "")
	t.Setenv("INVOCATION_ID", "")

	if got := installKind(); got != "binary" {
		t.Fatalf("bare host expected binary, got %q", got)
	}
	t.Setenv("PORTICO_CONTAINER", "1")
	if got := installKind(); got != "docker" {
		t.Fatalf("PORTICO_CONTAINER=1 expected docker, got %q", got)
	}
	t.Setenv("PORTICO_CONTAINER", "")
	fileExists = func(p string) bool { return p == "/run/.containerenv" }
	if got := installKind(); got != "docker" {
		t.Fatalf("/run/.containerenv expected docker, got %q", got)
	}
}
