package fetch

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestPublicAddressBlocksSSRFAndTransitionRanges(t *testing.T) {
	blocked := []string{
		"0.0.0.0",
		"0.1.2.3",
		"255.255.255.255",
		"100.64.0.1",
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"169.254.169.254",
		"::1",
		"fe80::1",
		"fc00::1",
		"2002:0a00:0001::1",
		"64:ff9b::10.0.0.1",
		"64:ff9b:1::1",
		"2001::1",
		"::10.0.0.1",
		"::ffff:127.0.0.1",
		"::ffff:100.64.0.1",
	}
	for _, s := range blocked {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("bad test ip %q", s)
		}
		if PublicAddress(ip) {
			t.Errorf("PublicAddress(%s) = true, want false", s)
		}
	}
	allowed := []string{
		"93.184.216.34",
		"1.1.1.1",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("bad test ip %q", s)
		}
		if !PublicAddress(ip) {
			t.Errorf("PublicAddress(%s) = false, want true", s)
		}
	}
}

func TestTransientRetryOn502_504AndEOF(t *testing.T) {
	old := transientBackoff
	transientBackoff = time.Millisecond
	t.Cleanup(func() { transientBackoff = old })

	for _, code := range []int{http.StatusBadGateway, http.StatusGatewayTimeout} {
		var calls atomic.Int64
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if calls.Add(1) == 1 {
				w.WriteHeader(code)
				return
			}
			w.Write([]byte("recovered"))
		}))
		c := New("test", 0, time.Second)
		body, err := get(t, c, srv.URL)
		srv.Close()
		if err != nil || string(body) != "recovered" || calls.Load() != 2 {
			t.Fatalf("status %d retry: body=%q err=%v calls=%d", code, body, err, calls.Load())
		}
	}

	// Persistent 502 stops after 1 retry (2 total attempts) and surfaces *Status.
	var persist atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		persist.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()
	c := New("test", 0, time.Second)
	_, err := get(t, c, srv.URL)
	var status *Status
	if !errors.As(err, &status) || status.Code != http.StatusBadGateway || persist.Load() != 2 {
		t.Fatalf("persistent 502: err=%v calls=%d, want 2 attempts", err, persist.Load())
	}

	// Transient io.ErrUnexpectedEOF from transport retries once and succeeds.
	var eofCalls atomic.Int64
	c2 := New("test", 0, time.Second)
	c2.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if eofCalls.Add(1) == 1 {
			return nil, io.ErrUnexpectedEOF
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(io.LimitReader(eofReader("ok"), 2)), Header: http.Header{}}, nil
	})
	body, err := get(t, c2, "http://127.0.0.1/test")
	if err != nil || string(body) != "ok" || eofCalls.Load() != 2 {
		t.Fatalf("EOF retry: body=%q err=%v calls=%d", body, err, eofCalls.Load())
	}
}

type eofReader string

func (s eofReader) Read(p []byte) (int, error) {
	n := copy(p, s)
	return n, io.EOF
}
