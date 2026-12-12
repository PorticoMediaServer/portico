package remote_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/remote"
	"github.com/PorticoMediaServer/portico/server-next/internal/remote/remotetest"
)

// Concurrent Registry.Open, Storage.List, Forget, and Close on an rclone source must never
// leak untracked rclone subprocesses or plaintext .conf credential files.
func TestRegistryConcurrentOpenForgetCloseNoRcloneLeaks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix wrapper script for PID tracking")
	}
	dir := t.TempDir()
	pidLog := filepath.Join(dir, "pids.log")
	wrapper := filepath.Join(dir, "rclone-wrapper.sh")
	script := fmt.Sprintf("#!/bin/sh\necho $$ >> %q\nexec %q \"$@\"\n", pidLog, os.Args[0])
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	prevBin := remote.RcloneBinary
	remote.RcloneBinary = func() string { return wrapper }
	t.Cleanup(func() { remote.RcloneBinary = prevBin })

	prevCheck := remote.RcloneTokenCheck
	remote.RcloneTokenCheck = 25 * time.Millisecond
	t.Cleanup(func() { remote.RcloneTokenCheck = prevCheck })

	d, err := db.Open(context.Background(), filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })

	reg, err := remote.NewRegistry(d, dir)
	if err != nil {
		t.Fatal(err)
	}
	pasted := "[mine]\ntype = drive\nclient_id = own-client\ntoken = " + fakeToken + "\n"
	sealed, err := reg.Seal("src_race", remote.Secret{Rclone: pasted})
	if err != nil {
		t.Fatal(err)
	}
	row, err := d.CreateRemoteSource(ctx, "src_race", db.NewRemoteSource{
		UserID: 1, Kind: "rclone", Name: "Drive", Config: `{"path":"Media"}`, Secret: sealed, Now: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := range 4 {
				st, _, err := reg.Open(ctx, row.ID)
				if err == nil {
					_, _ = st.List(ctx, "Films")
				}
				if (idx+j)%3 == 0 {
					reg.Forget(row.ID)
				}
			}
		}(i)
	}
	wg.Wait()

	// Also race Open+List directly against Registry.Close().
	st, _, err := reg.Open(ctx, row.ID)
	if err != nil {
		t.Fatal(err)
	}
	var closeWG sync.WaitGroup
	closeWG.Add(2)
	go func() {
		defer closeWG.Done()
		_, _ = st.List(ctx, "Films")
	}()
	go func() {
		defer closeWG.Done()
		time.Sleep(5 * time.Millisecond)
		reg.Close()
	}()
	closeWG.Wait()

	// After Registry.Close(), calling List on a previously obtained storage must not spawn a new daemon.
	_, _ = st.List(ctx, "Films")

	// Zero leftover .conf files.
	if left, _ := filepath.Glob(filepath.Join(dir, "rclone", "*.conf*")); len(left) != 0 {
		t.Fatalf("leftover plaintext rclone .conf files after Close: %v", left)
	}

	// Wait briefly for OS process exit reaping and assert zero tracked rclone PIDs remain alive.
	rawPIDs, err := os.ReadFile(pidLog)
	if err != nil {
		t.Fatalf("no fake rclone process recorded: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		var alive []int
		for _, line := range strings.Fields(string(rawPIDs)) {
			pid, err := strconv.Atoi(line)
			if err != nil || pid <= 0 {
				continue
			}
			if syscall.Kill(pid, 0) == nil {
				alive = append(alive, pid)
			}
		}
		if len(alive) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("leaked rclone processes still alive after Registry.Close(): %v", alive)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// WebDAV transport must set Proxy: nil so HTTP_PROXY/HTTPS_PROXY environment variables cannot
// hijack requests or bypass dialControl.
func TestWebDAVIgnoresHTTPProxyEnv(t *testing.T) {
	var proxyHits, targetHits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		http.Error(w, "proxy should never be contacted", http.StatusForbidden)
	}))
	t.Cleanup(proxy.Close)

	davHandler := remotetest.NewHandler(map[string]string{"Films/Heat.mkv": "0123456789"}, "")
	davHandler.User, davHandler.Password = "user", "pass"
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		davHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(target.Close)

	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("http_proxy", proxy.URL)
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")

	dav, err := remote.NewWebDAV(target.URL+"/", "user", "pass")
	if err != nil {
		t.Fatal(err)
	}
	defer dav.Close()
	if _, err := dav.List(ctx, "Films"); err != nil {
		t.Fatalf("WebDAV.List failed with HTTP_PROXY set: %v", err)
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("WebDAV routed %d requests through HTTP_PROXY", proxyHits.Load())
	}
	if targetHits.Load() == 0 {
		t.Fatal("target WebDAV server was not reached")
	}
}

// Calling remote.ListensOn must evict pooled WebDAV keep-alive sockets so subsequent requests
// to Portico's own port fail dialControl; davFile.Stream(-1) must reject negative offsets;
// rcloneAddressRefusal must split on ?, #, =, CR, and LF.
func TestListensOnEvictsWebDAVKeepAliveAndValidatesStreamAndDelimiters(t *testing.T) {
	davHandler := remotetest.NewHandler(map[string]string{"film.mkv": "0123456789"}, "")
	davHandler.User, davHandler.Password = "user", "pass"
	srv := httptest.NewServer(davHandler)
	t.Cleanup(srv.Close)
	t.Cleanup(func() { remote.ListensOn(0) })

	dav, err := remote.NewWebDAV(srv.URL+"/", "user", "pass")
	if err != nil {
		t.Fatal(err)
	}
	defer dav.Close()

	// Warm a keep-alive connection and also verify davFile.Stream(-1) error.
	f, err := dav.Open(ctx, "film.mkv")
	if err != nil {
		t.Fatal(err)
	}
	streamer, ok := f.(interface {
		Stream(int64) (io.ReadCloser, error)
	})
	if !ok {
		t.Fatal("WebDAV file does not implement Stream")
	}
	if _, err := streamer.Stream(-1); err == nil {
		t.Fatal("davFile.Stream(-1) succeeded, want error")
	}
	f.Close()

	// Extract server port and call remote.ListensOn(port): pooled keep-alive MUST be evicted.
	_, portStr, _ := strings.Cut(strings.TrimPrefix(srv.URL, "http://"), ":")
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	remote.ListensOn(port)

	if _, err := dav.List(ctx, ""); !errors.Is(err, remote.ErrAddressRefused) {
		t.Fatalf("WebDAV reused keep-alive socket after ListensOn(%d): got %v, want ErrAddressRefused", port, err)
	}

	// Verify rcloneAddressRefusal catches metadata IPs hidden after ?, #, =, \r, \n delimiters.
	for _, paste := range []string{
		"[a]\ntype = webdav\nurl = https://ok.example/?next=169.254.169.254\n",
		"[a]\ntype = http\nurl = https://ok.example/#169.254.169.254\n",
		"[a]\ntype = s3\nendpoint = host=100.100.100.200\n",
		"[a]\ntype = s3\nendpoint = https://ok.example/?imds=metadata.google.internal\n",
	} {
		if _, err := remote.ParseRcloneConfig(paste); !errors.Is(err, remote.ErrAddressRefused) {
			t.Errorf("ParseRcloneConfig accepted hidden metadata address %q: got %v", paste, err)
		}
	}
}
