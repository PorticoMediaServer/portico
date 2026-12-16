package remote

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/atomicfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/serverlog"
)

// Config is a source's settings, kept as JSON with it. Nothing in it is secret: the owner's
// pages show all of it.
type Config struct {
	Preset string `json:"preset"`
	// Limits are the owner's own; zero values take the preset's.
	Limits Limits `json:"limits"`
	// WebDAV: the address and the user name.
	Address string `json:"address,omitempty"`
	User    string `json:"user,omitempty"`
	// rclone: the remote's type, shown to the owner, and the folder within the remote.
	RcloneType string `json:"rcloneType,omitempty"`
	Path       string `json:"path,omitempty"`
	// Google Drive: the owner's own OAuth client, when the source signed in with one rather
	// than a service account key.
	DriveClientID string `json:"driveClientId,omitempty"`
	// SecretSet says a password or key is stored, which is all the owner is shown of it.
	SecretSet bool `json:"secretSet,omitempty"`
	// HostUnchecked says an sftp remote was given no host_keys, so the server's identity is not
	// checked when it connects. The owner is warned; nothing is refused.
	HostUnchecked bool `json:"hostUnchecked,omitempty"`
}

// Secret is what a source signs in with. It is stored sealed, never returned by any route,
// never logged, and can only be replaced.
type Secret struct {
	Password string `json:"password,omitempty"`
	// Rclone is one remote from an rclone configuration, as pasted: it holds the remote's
	// tokens and passwords.
	Rclone string `json:"rclone,omitempty"`
	// Google Drive: a service account key, or the OAuth client's secret and the sign-in's token.
	DriveKey          string `json:"driveKey,omitempty"`
	DriveClientSecret string `json:"driveClientSecret,omitempty"`
	DriveToken        string `json:"driveToken,omitempty"`
}

// PresetNamed returns the preset a source names, or the default.
func PresetNamed(name string) (Preset, bool) {
	for _, p := range Presets {
		if p.Name == name {
			return p, true
		}
	}
	return Presets[1], name == ""
}

// limits are the source's limits in force: the owner's where set, the preset's otherwise.
func (c Config) limits() Limits {
	preset, _ := PresetNamed(c.Preset)
	l := preset.Limits
	if c.Limits.Connections > 0 {
		l.Connections = c.Limits.Connections
	}
	if c.Limits.PerSecond > 0 {
		l.PerSecond = c.Limits.PerSecond
	}
	if c.Limits.DownloadBytesPerSecond > 0 {
		l.DownloadBytesPerSecond = c.Limits.DownloadBytesPerSecond
	}
	return l
}

// kinds builds each kind of source from its settings and secret.
var kinds = map[string]func(Config, Secret) (Storage, error){
	"webdav": func(c Config, s Secret) (Storage, error) { return NewWebDAV(c.Address, c.User, s.Password) },
	"rclone": func(c Config, s Secret) (Storage, error) {
		options, err := ParseRcloneConfig(s.Rclone)
		if err != nil {
			return nil, err
		}
		return NewRclone(options, c.Path), nil
	},
	"drive": func(c Config, s Secret) (Storage, error) {
		options, err := driveOptions(c, s)
		if err != nil {
			return nil, err
		}
		return NewRclone(options, c.Path), nil
	},
}

// closeStorage permanently stops whatever a source runs to be reached (rclone).
func closeStorage(s Storage) {
	if r, ok := s.(interface{ retire() }); ok {
		r.retire()
		return
	}
	if c, ok := s.(io.Closer); ok {
		c.Close()
	}
}

// Build makes a source's storage, not yet behind a throttle.
func Build(kind string, c Config, s Secret) (Storage, error) {
	build, ok := kinds[kind]
	if !ok {
		return nil, fmt.Errorf("unknown kind of remote source %q", kind)
	}
	return build(c, s)
}

// Test reaches a source that is not saved yet: its top folder is listed once, within the
// source's limits. A slow-down answer is waited for until ctx ends.
func Test(ctx context.Context, kind string, c Config, s Secret) error {
	return TestKeepingToken(ctx, kind, c, &s)
}

// TestKeepingToken is Test, and when the provider gave rclone a new token during it, the token
// is put into s, so the source is saved with the newest one: a provider whose refresh tokens
// work once has already retired the one that was pasted.
func TestKeepingToken(ctx context.Context, kind string, c Config, s *Secret) error {
	storage, err := Build(kind, c, *s)
	if err != nil {
		return err
	}
	defer closeStorage(storage)
	throttle := NewThrottle(c.limits())
	_, err = Throttled(storage, throttle).List(ctx, "")
	err = resting(err, throttle)
	if rc, ok := storage.(*rclone); ok && rc.token() != rc.options["token"] {
		withToken(kind, s, rc.token())
	}
	return err
}

// Check asks a saved source whether it is still reachable and still accepts its sign-in, in a
// way serving cannot show (for rclone, its top listed by rclone itself), and records how it
// went. It is the owner's Test of a saved source.
func (r *Registry) Check(ctx context.Context, id int64) error {
	o, err := r.openEntry(ctx, id)
	if err != nil {
		return err
	}
	checker, ok := o.raw.(interface{ check(context.Context) error })
	if !ok {
		return nil
	}
	err = resting(o.throttle.Do(ctx, func() error { return checker.check(ctx) }), o.throttle)
	r.found(id, err, false)
	return err
}

// resting says a test that ran out of time while the source had asked for a rest is the source
// asking to slow down, not a source that did not answer.
func resting(err error, t *Throttle) error {
	if until, waiting := t.Waiting(); waiting && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
		return &SlowDown{After: time.Until(until)}
	}
	return err
}

// ErrNeedsAttention says the source's saved details no longer work as they are: the
// configuration is refused, or a folder is too large to list at once. Its page says "Needs
// attention" and the owner edits the connection or chooses folders inside the large one.
var ErrNeedsAttention = errors.New("the source needs attention")

var errRegistryClosed = errors.New("remote registry is closed")

// Registry opens saved sources for scans and playback. It keeps one throttle per source, so
// everything Portico asks of a source shares its limits.
type Registry struct {
	db   *db.DB
	aead cipher.AEAD

	mu     sync.Mutex
	closed bool
	open   map[int64]*opened
}

type opened struct {
	revision int64
	raw      Storage // as built, to be closed
	storage  Storage
	throttle *Throttle
	every    time.Duration
	listOnly bool
	state    string
}

// keyFile holds the key that seals sources' secrets. It is beside the database, not in it,
// so a copy of the database alone, sent with a support request, signs in to nothing.
const keyFile = "remote-sources.key"

// NewRegistry opens the registry, making the sealing key in dataDir the first time.
func NewRegistry(d *db.DB, dataDir string) (*Registry, error) {
	name := filepath.Join(dataDir, keyFile)
	key, err := os.ReadFile(name)
	// The key is written whole under another name and then renamed, so a crash leaves it
	// whole or absent. An empty one (left by a crash while it was made in place) sealed
	// nothing and is made again.
	if errors.Is(err, fs.ErrNotExist) || err == nil && len(key) == 0 {
		key = make([]byte, 32)
		rand.Read(key)
		err = atomicfile.Write(name, key, 0o600)
	}
	if err != nil {
		return nil, err
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("%s is not a key Portico made", name)
	}
	home := filepath.Join(dataDir, "rclone")
	setRcloneHome(home)
	// rclone's files hold a sign-in token in plain text while it runs, and are removed when it
	// stops. One left by a crash or a power cut (with rclone's own temporary file beside it
	// while it saved) is removed now, before any rclone starts.
	if left, _ := filepath.Glob(filepath.Join(home, "*.conf*")); len(left) > 0 {
		for _, name := range left {
			os.Remove(name)
		}
	}
	block, _ := aes.NewCipher(key)
	aead, _ := cipher.NewGCM(block)
	return &Registry{db: d, aead: aead, open: map[int64]*opened{}}, nil
}

// Seal seals a secret to the source it belongs to.
func (r *Registry) Seal(publicID string, s Secret) ([]byte, error) {
	plain, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, r.aead.NonceSize())
	rand.Read(nonce)
	return r.aead.Seal(nonce, nonce, plain, []byte(publicID)), nil
}

func (r *Registry) unseal(publicID string, sealed []byte) (Secret, error) {
	var s Secret
	if len(sealed) == 0 {
		return s, nil
	}
	n := r.aead.NonceSize()
	if len(sealed) < n {
		return s, ErrSignIn
	}
	plain, err := r.aead.Open(nil, sealed[:n], sealed[n:], []byte(publicID))
	if err != nil {
		// Sealed with another key: the key file was lost or replaced.
		return s, ErrSignIn
	}
	if err := json.Unmarshal(plain, &s); err != nil {
		return s, err
	}
	// Wherever a sign-in shows up in an error, the log keeps it hidden.
	for _, secret := range []string{s.Password, s.DriveClientSecret} {
		serverlog.Hide(secret)
	}
	return s, nil
}

// Secret returns a saved source's secret, to test a change to how the source is reached.
func (r *Registry) Secret(ctx context.Context, id int64) (Secret, error) {
	row, err := r.db.RemoteSourceByID(ctx, id)
	if err != nil {
		return Secret{}, err
	}
	sealed, _, err := r.db.RemoteSourceSecret(ctx, id)
	if err != nil {
		return Secret{}, err
	}
	return r.unseal(row.PublicID, sealed)
}

// Open opens a saved source by its row id: its storage behind its throttle, and how often it
// is scanned by itself. It is Scanner.Remote. A changed source is opened afresh.
func (r *Registry) Open(ctx context.Context, id int64) (Storage, time.Duration, error) {
	o, err := r.openEntry(ctx, id)
	if err != nil {
		return nil, 0, err
	}
	return watched{o.storage, r, id, o.listOnly}, o.every, nil
}

func (r *Registry) openEntry(ctx context.Context, id int64) (*opened, error) {
	row, err := r.db.RemoteSourceByID(ctx, id)
	if err != nil {
		return nil, err
	}
	sealed, revision, err := r.db.RemoteSourceSecret(ctx, id)
	if err != nil {
		return nil, err
	}
	if revision != row.Revision {
		// The source was changed between the two reads. Read both again, so a new password
		// is never used with the address it replaced.
		return r.openEntry(ctx, id)
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, errRegistryClosed
	}
	o := r.open[id]
	r.mu.Unlock()
	if o != nil && o.revision >= revision {
		return o, nil
	}
	var c Config
	if err := json.Unmarshal([]byte(row.Config), &c); err != nil {
		return nil, err
	}
	secret, err := r.unseal(row.PublicID, sealed)
	if err != nil {
		r.found(id, err, false)
		return nil, err
	}
	storage, err := Build(row.Kind, c, secret)
	if err != nil {
		return nil, err
	}
	if rc, ok := storage.(*rclone); ok {
		rc.saved = func(token string) { r.keepToken(id, revision, row.PublicID, row.Kind, &secret, token) }
	}
	preset, _ := PresetNamed(c.Preset)
	throttle := NewThrottle(c.limits())
	o = &opened{revision: revision, raw: storage, storage: Throttled(storage, throttle), throttle: throttle, every: preset.RescanEvery, listOnly: preset.Name == "list-only",
		state: row.State}
	var stale Storage
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		closeStorage(o.raw)
		return nil, errRegistryClosed
	}
	if existing := r.open[id]; existing != nil && existing.revision >= revision {
		r.mu.Unlock()
		closeStorage(o.raw)
		return existing, nil
	} else if existing != nil {
		stale = existing.raw
	}
	r.open[id] = o
	r.mu.Unlock()
	if stale != nil {
		closeStorage(stale)
	}
	return o, nil
}

// tokenLine is the token line of a pasted rclone remote.
var tokenLine = regexp.MustCompile(`(?m)^[ \t]*token[ \t]*=.*$`)

// keepToken seals a token rclone got into the source's secret, so the next start signs in
// with it. It is kept only while the source is at the revision rclone was started for: an
// edit the owner made since wins.
func (r *Registry) keepToken(id, revision int64, publicID, kind string, secret *Secret, token string) {
	if !withToken(kind, secret, token) {
		return
	}
	sealed, err := r.Seal(publicID, *secret)
	if err == nil {
		_ = r.db.SetRemoteSourceSecret(context.Background(), id, revision, sealed)
	}
}

// KeepToken keeps, with a saved source's settings as they are, the secret a test of a change to
// it ended with, when the change was not saved: the provider may have given a new token during
// that test and retired the one stored, so the source would otherwise need its sign-in again for
// a mistyped folder. The rclone already serving the source signs in with the retired token, so
// it is stopped, and starts again with this one when next used.
func (r *Registry) KeepToken(ctx context.Context, id int64, secret Secret) error {
	row, err := r.db.RemoteSourceByID(ctx, id)
	if err != nil {
		return err
	}
	sealed, err := r.Seal(row.PublicID, secret)
	if err != nil {
		return err
	}
	if err := r.db.SetRemoteSourceSecret(ctx, id, row.Revision, sealed); err != nil {
		return err
	}
	r.Forget(id)
	return nil
}

// withToken puts a token rclone got into a source's secret, as the next start signs in with it.
func withToken(kind string, secret *Secret, token string) bool {
	switch kind {
	case "drive":
		secret.DriveToken = token
	case "rclone":
		if tokenLine.MatchString(secret.Rclone) {
			secret.Rclone = tokenLine.ReplaceAllLiteralString(secret.Rclone, "token = "+token)
		} else {
			secret.Rclone = strings.TrimRight(secret.Rclone, "\n") + "\ntoken = " + token + "\n"
		}
	default:
		return false
	}
	return true
}

// Waiting reports whether the source was told to slow down and until when.
func (r *Registry) Waiting(id int64) (time.Time, bool) {
	r.mu.Lock()
	o := r.open[id]
	r.mu.Unlock()
	if o == nil {
		return time.Time{}, false
	}
	return o.throttle.Waiting()
}

// Close stops whatever every open source runs (rclone), when the server stops.
func (r *Registry) Close() {
	r.mu.Lock()
	r.closed = true
	var toClose []Storage
	for id, o := range r.open {
		toClose = append(toClose, o.raw)
		delete(r.open, id)
	}
	r.mu.Unlock()
	for _, s := range toClose {
		closeStorage(s)
	}
}

// Forget drops what is open for a source that was removed.
func (r *Registry) Forget(id int64) {
	r.mu.Lock()
	var stale Storage
	if o := r.open[id]; o != nil {
		stale = o.raw
	}
	delete(r.open, id)
	r.mu.Unlock()
	if stale != nil {
		closeStorage(stale)
	}
}

// found records how a request to a source went, and keeps it when the state changed: a
// refused sign-in, an address that cannot be reached, or fine again. Other failures (a
// folder that is not there) say nothing about the source.
func (r *Registry) found(id int64, err error, opened bool) {
	state, problem := "", ""
	var unreachable *url.Error
	switch {
	case err == nil:
		state = "ok"
	case errors.Is(err, ErrNoRanges):
		state, problem = "limited", "The source doesn't let Portico read parts of a file."
	case errors.Is(err, ErrNeedsAttention):
		state, problem = "needs_attention", err.Error()
	case errors.Is(err, ErrSignIn):
		state, problem = "sign_in", "The source refused its sign-in."
	case errors.As(err, &unreachable) && !errors.Is(err, context.Canceled):
		state, problem = "unreachable", unreachable.Err.Error()
	default:
		return
	}
	r.mu.Lock()
	o := r.open[id]
	if o != nil && o.state == "limited" && state == "ok" && !opened {
		// A listing that works says nothing about reading parts of files.
		r.mu.Unlock()
		return
	}
	changed := o == nil || o.state != state
	if o != nil {
		o.state = state
	}
	r.mu.Unlock()
	if changed {
		_ = r.db.SetRemoteSourceState(context.Background(), id, state, problem)
	}
}

// watched tells the registry how each request to a source went.
type watched struct {
	Storage
	r        *Registry
	id       int64
	listOnly bool
}

// ReadsFiles says whether a scan may read inside the source's files: not on Just list the
// files, where a file is first read when someone plays it.
func (w watched) ReadsFiles() bool { return !w.listOnly }

func (w watched) List(ctx context.Context, dir string) ([]Entry, error) {
	entries, err := w.Storage.List(ctx, dir)
	w.r.found(w.id, err, false)
	return entries, err
}

func (w watched) Open(ctx context.Context, path string) (File, error) {
	file, err := w.Storage.Open(ctx, path)
	w.r.found(w.id, err, true)
	return file, err
}
