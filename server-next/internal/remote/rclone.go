package remote

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/childprocess"
)

// ErrRcloneMissing says the server could not start rclone at all: it is not where Portico
// looks, or cannot be run. Nothing was asked of the source.
var ErrRcloneMissing = errors.New("rclone could not be started")

// RcloneBinary is the rclone Portico runs: the one the owner names with PORTICO_RCLONE, else
// the one that comes with Portico, beside the server. It is never looked for on PATH: it is
// handed a source's credentials, so it is only ever a program the owner chose or Portico
// ships. With neither there, the path beside the server is returned and starting it fails,
// which the owner is told as rclone_unavailable. Tests replace it.
var RcloneBinary = func() string {
	if path := os.Getenv("PORTICO_RCLONE"); path != "" {
		return path
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	root := filepath.Dir(exe)
	candidates := []string{filepath.Join(root, "third_party", "rclone", "rclone"), filepath.Join(root, "..", "third_party", "rclone", "rclone")}
	for _, candidate := range candidates {
		if path, err := exec.LookPath(candidate); err == nil {
			return path
		}
	}
	return candidates[0]
}

// ParseRcloneConfig reads one remote from rclone's configuration: a "[name]" line, then
// "key = value" lines, as rclone config show prints it. It returns the options, which must
// name the remote's type. Comments and blank lines are skipped; a second remote is refused.
// So that a pasted remote reaches only remote storage, an option that runs a program ("ssh",
// anything ending "_command") and a type that reads this machine's own disk or wraps another
// remote (which can be written inline with such options) are refused, named, never quoted.
func ParseRcloneConfig(text string) (map[string]string, error) {
	options, sections := map[string]string{}, 0
	for number, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		switch {
		case line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";"):
		case strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]"):
			if sections++; sections > 1 {
				return nil, errors.New("paste one remote from the rclone configuration, not several")
			}
		default:
			key, value, ok := strings.Cut(line, "=")
			key = strings.ToLower(strings.TrimSpace(key))
			if !ok || !rcloneKey.MatchString(key) {
				// The line is not repeated: it may hold a token.
				return nil, fmt.Errorf("line %d is not a line of an rclone configuration", number+1)
			}
			if key == "ssh" || strings.HasSuffix(key, "_command") {
				return nil, fmt.Errorf("the option %q runs a program on this computer, which Portico does not allow", key)
			}
			value = strings.TrimSpace(value)
			if rcloneLocalOption(key, value) {
				return nil, fmt.Errorf("the option %q names another remote, or a file or sign-in of this computer's own, which Portico does not allow", key)
			}
			options[key] = value
		}
	}
	if options["type"] == "" || !rcloneKey.MatchString(options["type"]) {
		return nil, errors.New("the rclone configuration does not say the remote's type")
	}
	if err := rcloneAddressRefusal(options); err != nil {
		return nil, err
	}
	if rcloneRefusedTypes[options["type"]] {
		return nil, fmt.Errorf("a remote of type %q reads this computer's own disk or wraps another remote, which Portico does not allow", options["type"])
	}
	if err := rcloneSignInRefusal(options); err != nil {
		return nil, err
	}
	return options, nil
}

// rcloneSignInRefusal refuses a remote that would sign in with something other than its own
// credentials. A Google Drive remote with neither its own OAuth client nor a service account
// signs in with rclone's own client, shared with every copy of rclone (scanning rule 9). An
// Oracle Object Storage remote signs in, by default and with most of its providers, as this
// computer: from its environment, or as the cloud machine it runs on.
func rcloneSignInRefusal(options map[string]string) error {
	switch options["type"] {
	case "drive":
		if options["client_id"] == "" && options["service_account_credentials"] == "" {
			return errors.New("a Google Drive remote needs your own OAuth client (client_id) or a service account key, never rclone's shared sign-in")
		}
	case "oracleobjectstorage":
		if provider := options["provider"]; provider != "no_auth" && provider != "user_principal_auth" {
			return errors.New("an Oracle Object Storage remote signs in as this computer unless its provider is no_auth or user_principal_auth, which Portico requires")
		}
	}
	return nil
}

// rcloneRefusedTypes read this machine's disk (local, memory) or wrap another remote, which
// may be a local path or an inline remote carrying options this parser would have refused.
var rcloneRefusedTypes = map[string]bool{"local": true, "alias": true, "union": true, "combine": true, "crypt": true, "chunker": true,
	"compress": true, "hasher": true, "cache": true, "memory": true, "archive": true}

// rcloneLocalOption says an option points rclone at something other than the remote's own
// storage: another remote (every wrapping type takes one as "remote" or "upstreams", so a
// wrapping type newer than the list above is refused too), a file or socket on this computer
// (an SSH key, a credentials file), or this computer's own cloud or Kerberos sign-in.
// Checked against every option of every kind in rclone 1.75.2's own list.
func rcloneLocalOption(key, value string) bool {
	switch key {
	case "remote", "upstreams", "unix_socket", "kerberos_ccache":
		return true
	case "env_auth", "use_msi", "use_az", "use_kerberos", "key_use_agent":
		return value != "" && value != "false"
	case "service_principal_name":
		// HDFS with Kerberos, from this computer's own credential cache.
		return value != ""
	}
	return strings.HasSuffix(key, "_file") || strings.HasSuffix(key, "_path")
}

// RcloneHome is rclone's home folder: the server's own, inside its data folder, never a shared
// one, because rclone and its libraries read credentials from files there. NewRegistry sets
// it; with none, a private temporary folder is made.
var (
	rcloneHomeMu sync.RWMutex
	RcloneHome   string
)

func setRcloneHome(dir string) {
	rcloneHomeMu.Lock()
	RcloneHome = dir
	rcloneHomeMu.Unlock()
}

func rcloneHome() (string, error) {
	rcloneHomeMu.RLock()
	home := RcloneHome
	rcloneHomeMu.RUnlock()
	if home != "" {
		return home, os.MkdirAll(home, 0o700)
	}
	return privateHome()
}

var privateHome = sync.OnceValues(func() (string, error) { return os.MkdirTemp("", "portico-rclone-") })

var rcloneKey = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

// rclone is a source reached through rclone: an rclone process serving the remote over
// WebDAV on a loopback port with a password made for it, read with the WebDAV source. The
// remote's options go to rclone in its environment, never on its command line. rclone keeps
// to each provider's own request rules besides Portico's.
//
// A provider's sign-in token expires and rclone gets a new one; some providers (Box, and
// OneDrive within 90 days) also replace the refresh token. rclone writes the new token to its
// configuration file, which here is a private file of its own in rclone's home folder, empty
// at start and deleted when rclone stops. A token rclone wrote there is handed to saved, which
// keeps it sealed with the source, so the next start signs in with it.
type rclone struct {
	options map[string]string
	root    string // the folder within the remote
	// saved, when set, keeps a token rclone got. Set before the first use.
	saved func(token string)
	// tokenMu guards latest, the token rclone was last given or wrote. It is its own lock
	// because the token is read after rclone exits, while Close holds mu waiting for that.
	tokenMu sync.Mutex
	latest  string

	closeCtx    context.Context
	closeCancel context.CancelFunc

	mu     sync.Mutex
	closed bool
	cmd    *exec.Cmd
	dav    *WebDAV
	done   chan struct{}
}

// NewRclone serves one remote, given its options, from a folder within it. The folder is as
// rclone reads it: on sftp, ftp or smb a leading slash starts from the server's top rather
// than the user's home folder; bucket kinds (s3 and the like) ignore it.
func NewRclone(options map[string]string, root string) *rclone {
	closeCtx, closeCancel := context.WithCancel(context.Background())
	return &rclone{
		options:     options,
		root:        strings.TrimRight(root, "/"),
		latest:      options["token"],
		closeCtx:    closeCtx,
		closeCancel: closeCancel,
	}
}

func (r *rclone) withClose(ctx context.Context) (context.Context, context.CancelFunc) {
	derived, cancel := context.WithCancel(ctx)
	if r.closeCtx == nil {
		return derived, cancel
	}
	stop := context.AfterFunc(r.closeCtx, cancel)
	return derived, func() {
		stop()
		cancel()
	}
}

func (r *rclone) isClosed() bool {
	return r.closed || (r.closeCtx != nil && r.closeCtx.Err() != nil)
}

// current returns the WebDAV client of the running rclone, starting rclone if it is not
// running, as after it stopped by itself.
func (r *rclone) current(ctx context.Context) (*WebDAV, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.isClosed() {
		return nil, context.Canceled
	}
	if r.done != nil {
		select {
		case <-r.done:
			if r.dav != nil {
				r.dav.Close()
			}
			r.cmd, r.dav, r.done = nil, nil, nil
		default:
			return r.dav, nil
		}
	}
	startCtx, cancelStart := r.withClose(ctx)
	defer cancelStart()
	if err := checkRcloneHost(startCtx, r.options); err != nil {
		return nil, err
	}
	var secret [16]byte
	rand.Read(secret[:])
	password := hex.EncodeToString(secret[:])
	home, err := rcloneHome()
	if err != nil {
		return nil, err
	}
	if err := r.checkRemote(startCtx, home); err != nil {
		return nil, err
	}
	if r.isClosed() {
		return nil, context.Canceled
	}
	var name [16]byte
	rand.Read(name[:])
	config := filepath.Join(home, hex.EncodeToString(name[:])+".conf")
	if err := os.WriteFile(config, nil, 0o600); err != nil {
		return nil, err
	}
	addr := "127.0.0.1:0"
	if !ipv4Loopback() {
		// A host with IPv6 loopback only, as the input bridge allows.
		addr = "[::1]:0"
	}
	cmd := exec.Command(RcloneBinary(), "serve", "webdav", "portico:"+r.root, "--read-only", "--addr", addr)
	// Its own process group, killed with the server if the server dies.
	childprocess.Configure(cmd)
	cmd.Env = append(r.remoteEnv(config, home), "RCLONE_USER=portico", "RCLONE_PASS="+password)
	stderr, err := cmd.StderrPipe()
	if err != nil {
		os.Remove(config)
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		os.Remove(config)
		return nil, fmt.Errorf("%w: %v", ErrRcloneMissing, err)
	}
	done := make(chan struct{})
	exited := make(chan struct{})
	address := make(chan string, 1)
	go func() {
		// rclone says where it serves; after that its log is read and dropped.
		lines := bufio.NewScanner(stderr)
		for lines.Scan() {
			if found := servingAt.FindString(lines.Text()); found != "" {
				select {
				case address <- found:
				default:
				}
			}
		}
		io.Copy(io.Discard, stderr)
		cmd.Wait()
		close(exited)
	}()
	go func() {
		// Every so often while rclone runs, and once after it stops, look for a new token.
		tick := time.NewTicker(RcloneTokenCheck)
		defer tick.Stop()
		for running := true; running; {
			select {
			case <-tick.C:
			case <-exited:
				running = false
			}
			r.keepToken(config)
		}
		os.Remove(config)
		close(done)
	}()
	stop := func() {
		select {
		case <-done:
		default:
			childprocess.Kill(cmd)
			<-done
		}
	}
	select {
	case at := <-address:
		if r.isClosed() {
			stop()
			return nil, context.Canceled
		}
		dav, err := NewWebDAV(at, "portico", password)
		if err != nil {
			stop()
			return nil, err
		}
		r.cmd, r.dav, r.done = cmd, dav, done
		return dav, nil
	case <-done:
		return nil, fmt.Errorf("%w: rclone refused the remote's configuration", ErrNeedsAttention)
	case <-time.After(30 * time.Second):
		stop()
		return nil, errors.New("rclone did not start serving the remote")
	case <-startCtx.Done():
		stop()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, context.Canceled
	}
}

// RcloneTokenCheck is how often a running rclone's configuration file is read for a new token.
var RcloneTokenCheck = time.Minute

// keepToken hands on a token rclone wrote to its configuration file, if it differs from the
// one the source started with.
func (r *rclone) keepToken(config string) {
	raw, err := os.ReadFile(config)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(raw), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if value = strings.TrimSpace(value); ok && strings.TrimSpace(key) == "token" && value != "" && value != r.token() {
			// Used from now on in any case, as a provider may have retired the one it replaces;
			// kept with the source when it is saved.
			r.tokenMu.Lock()
			r.latest = value
			r.tokenMu.Unlock()
			if r.saved != nil {
				r.saved(value)
			}
		}
	}
}

func (r *rclone) token() string {
	r.tokenMu.Lock()
	defer r.tokenMu.Unlock()
	return r.latest
}

var servingAt = regexp.MustCompile(`http://(127\.0\.0\.1|\[::1\]):[0-9]{1,5}/`)

// ipv4Loopback reports whether 127.0.0.1 can be listened on here. Tests replace it.
var ipv4Loopback = func() bool {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err == nil {
		l.Close()
	}
	return err == nil
}

func (r *rclone) List(ctx context.Context, dir string) ([]Entry, error) {
	dav, err := r.current(ctx)
	if err != nil {
		return nil, err
	}
	return dav.List(ctx, dir)
}

func (r *rclone) Open(ctx context.Context, path string) (File, error) {
	dav, err := r.current(ctx)
	if err != nil {
		return nil, err
	}
	return dav.Open(ctx, path)
}

// Close stops the running rclone process. A standalone rclone storage may start again on a
// later request; Registry evictions call retire instead so replaced instances never restart.
func (r *rclone) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dav != nil {
		r.dav.Close()
	}
	if r.done != nil {
		select {
		case <-r.done:
		default:
			childprocess.Kill(r.cmd)
			<-r.done
		}
		r.cmd, r.dav, r.done = nil, nil, nil
	}
	return nil
}

// retire permanently stops rclone, cancels any in-flight startup, and refuses any subsequent
// start on this instance (used when Registry replaces, forgets, or closes a source).
func (r *rclone) retire() {
	if r.closeCancel != nil {
		r.closeCancel()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.dav != nil {
		r.dav.Close()
	}
	if r.done != nil {
		select {
		case <-r.done:
		default:
			childprocess.Kill(r.cmd)
			<-r.done
		}
		r.cmd, r.dav, r.done = nil, nil, nil
	}
}
