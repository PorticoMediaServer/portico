package fetch

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

// A host the transport checks is connected to only at an address on the Internet: one that
// resolves to this machine is refused, and one it is told not to check (a test's stand-in) is
// dialled as it is.
func TestInternetTransportRefusesALocalAddress(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer server.Close()
	u, _ := url.Parse(server.URL)
	viaName := "http://localhost:" + u.Port() + "/"
	checked := &http.Client{Transport: InternetTransport(func(string) bool { return true })}
	if _, err := checked.Get(viaName); err == nil || !strings.Contains(err.Error(), "not on the Internet") || !errors.Is(err, dialguard.ErrForbidden) {
		t.Fatalf("a checked host on this machine: %v; want it refused with ErrForbidden", err)
	}
	trusted := &http.Client{Transport: InternetTransport(func(host string) bool { return host != "localhost" })}
	res, err := trusted.Get(viaName)
	if err != nil {
		t.Fatalf("the stand-in, not checked: %v", err)
	}
	res.Body.Close()
}

func TestInternetTransportIgnoresEnvProxy(t *testing.T) {
	var proxyHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)

	tr := InternetTransport(func(string) bool { return true })
	if tr.Proxy != nil {
		t.Fatal("InternetTransport.Proxy must be nil")
	}
	client := &http.Client{Transport: tr}
	for _, target := range []string{"http://127.0.0.1:80/", "http://169.254.169.254/latest/meta-data", "http://[fd00:ec2::254]/", "http://100.100.100.200/"} {
		if _, err := client.Get(target); !errors.Is(err, dialguard.ErrForbidden) {
			t.Errorf("GET %s = %v, want dialguard.ErrForbidden", target, err)
		}
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("env proxy received %d requests; want 0", proxyHits.Load())
	}
}

func TestPublicAddressBlocksMetadataAndTransitionRanges(t *testing.T) {
	for addr, want := range map[string]bool{
		"169.254.169.254":                      false,
		"fd00:ec2::254":                        false,
		"100.100.100.200":                      false,
		"10.0.0.1":                             false,
		"100.64.0.1":                           false,
		"fc00::1":                              false,
		"::ffff:0:10.0.0.1":                    false,
		"::ffff:0:127.0.0.1":                   false,
		"::ffff:0:169.254.169.254":             false,
		"64:ff9b::10.0.0.1":                    false,
		"64:ff9b:1::140.82.121.6":              false,
		"2002:c0a8:0101::1":                    false,
		"2001:0:4136:e378:8000:63bf:f5ff:fffe": false,
		"140.82.121.6":                         true,
		"2606:4700:4700::1111":                 true,
	} {
		if got := PublicAddress(net.ParseIP(addr)); got != want {
			t.Errorf("PublicAddress(%s) = %v, want %v", addr, got, want)
		}
	}
}
