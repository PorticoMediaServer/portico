package dvr

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// faultySource answers refuse, when it is not 0, instead of the stream.
func faultySource(t *testing.T) (*httptest.Server, *atomic.Int32) {
	refuse := &atomic.Int32{}
	pkt := make([]byte, 188*32)
	for i := 0; i < len(pkt); i += 188 {
		pkt[i] = 0x47
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for r.Context().Err() == nil {
			if code := refuse.Load(); code != 0 {
				if code == http.StatusServiceUnavailable {
					w.Header().Set("X-HDHomeRun-Error", "805 All Tuners In Use")
				}
				w.WriteHeader(int(code)) // or cuts the stream, when it has begun
				return
			}
			w.Write(pkt)
			w.(http.Flusher).Flush()
			time.Sleep(5 * time.Millisecond)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, refuse
}

func (fx *dvrFixture) pass(d time.Duration) {
	fx.mu.Lock()
	fx.curTime = fx.curTime.Add(d)
	fx.mu.Unlock()
}

func (fx *dvrFixture) book(t *testing.T, channel int, key string, starts, ends time.Duration) db.Recording {
	t.Helper()
	rec, _, err := fx.d.BookAiring(t.Context(), db.Booking{
		ProfileID: fx.profile.ID, ProfileName: fx.profile.Name, ProfilePub: fx.profile.PublicID,
		ChannelID: fx.channels[channel].ID, ChannelName: fx.channels[channel].Name, ProgrammeKey: key,
		Title: key, StartsAt: fx.curTime.Add(starts), EndsAt: fx.curTime.Add(ends), PadBefore: time.Minute, Now: fx.curTime,
	})
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func (fx *dvrFixture) state(t *testing.T, rec db.Recording) db.Recording {
	t.Helper()
	got, err := fx.d.Recording(t.Context(), rec.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func noScan(_ context.Context, _ db.Library) error { return nil }

// A source which fails in the middle of a programme costs the recording that moment, not the
// rest of the programme, and the same file goes on.
func TestARecordingGoesOnWhenItsSourceComesBack(t *testing.T) {
	srv, refuse := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	fx.svc.ScanLibrary = noScan
	var finished atomic.Int32
	fx.svc.OnFinished = func(db.Recording, string, string) { finished.Add(1) }
	rec := fx.book(t, 0, "Match", -time.Second, time.Hour)
	fx.svc.Tick(t.Context())
	waitRecordingBytes(t, fx.svc, rec.ID)

	refuse.Store(http.StatusForbidden)
	waitAllStopped(t, fx.svc)
	got := fx.state(t, rec)
	if got.State != db.RecordingRecording || got.Reason != "The source stopped" {
		t.Fatalf("while its source is away the recording is %s, %q", got.State, got.Reason)
	}
	held := fx.svc.Bytes(got)
	fx.svc.Tick(t.Context())
	if fx.svc.Recording(rec.ID) {
		t.Fatal("the source was asked again at once")
	}

	refuse.Store(0)
	fx.pass(retryFirst)
	fx.svc.Tick(t.Context())
	waitRecordingRunning(t, fx.svc, rec.ID)
	for end := time.Now().Add(5 * time.Second); fx.svc.Bytes(got) <= held && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	if now := fx.svc.Bytes(got); now <= held {
		t.Fatalf("the file holds %d bytes, and held %d before", now, held)
	}
	if finished.Load() != 0 {
		t.Fatal("the recording was said to be over while it went on")
	}

	// The source fails again and stays away until the programme is over.
	refuse.Store(http.StatusForbidden)
	waitAllStopped(t, fx.svc)
	fx.pass(2 * time.Hour)
	fx.svc.Tick(t.Context())
	if got := fx.state(t, rec); got.State != db.RecordingPartial || got.Reason != "The source stopped" || finished.Load() != 1 {
		t.Fatalf("at its end the recording is %s, %q, said %d times", got.State, got.Reason, finished.Load())
	}
}

// A tuner busy before the programme begins costs nothing when it is free in time; one that
// never comes free leaves a failure and no file.
func TestARecordingWaitsForABusyTuner(t *testing.T) {
	srv, refuse := faultySource(t)
	refuse.Store(http.StatusServiceUnavailable)
	fx := newDVRFixture(t, srv, 0)
	fx.svc.ScanLibrary = noScan
	for _, frees := range []bool{true, false} {
		key := map[bool]string{true: "Freed", false: "Busy"}[frees]
		rec := fx.book(t, map[bool]int{true: 0, false: 1}[frees], key, 30*time.Second, time.Hour)
		fx.svc.Tick(t.Context())
		waitAllStopped(t, fx.svc)
		got := fx.state(t, rec)
		if got.State != db.RecordingRecording || got.Reason != "" {
			t.Fatalf("before the programme the recording is %s, %q", got.State, got.Reason)
		}
		if !frees {
			fx.pass(2 * time.Hour)
			fx.svc.Tick(t.Context())
			got = fx.state(t, rec)
			if got.State != db.RecordingFailed || got.Reason != "Every tuner was busy" || fx.svc.Bytes(got) != 0 {
				t.Fatalf("at its end the recording is %s, %q, with %d bytes", got.State, got.Reason, fx.svc.Bytes(got))
			}
			return
		}
		refuse.Store(0)
		fx.pass(20 * time.Second)
		fx.svc.Tick(t.Context())
		waitRecordingBytes(t, fx.svc, rec.ID)
		if got := fx.state(t, rec); got.Reason != "" {
			t.Fatalf("the whole programme is being recorded, and it says %q", got.Reason)
		}
		fx.svc.Stop(rec.ID)
		waitAllStopped(t, fx.svc)
		refuse.Store(http.StatusServiceUnavailable)
	}
}

func TestARecordingWaitingForItsSourceIsStoppedByHand(t *testing.T) {
	srv, refuse := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	fx.svc.ScanLibrary = noScan
	rec := fx.book(t, 0, "Match", -time.Second, time.Hour)
	fx.svc.Tick(t.Context())
	waitRecordingBytes(t, fx.svc, rec.ID)
	refuse.Store(http.StatusNotFound)
	waitAllStopped(t, fx.svc)
	fx.svc.Stop(rec.ID)
	fx.svc.Tick(t.Context())
	if got := fx.state(t, rec); got.State != db.RecordingPartial || got.Reason != "Stopped by hand" {
		t.Fatalf("the recording is %s, %q", got.State, got.Reason)
	}
}

func TestTheWaitForASourceGrowsUntilItSendsSomething(t *testing.T) {
	srv, _ := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	rec := fx.book(t, 0, "Match", -time.Second, time.Hour)
	for i, want := range []time.Duration{5, 10, 20, 40, 60, 60, 5} {
		fx.svc.retryLater(t.Context(), rec, nil, "The source stopped", i == 6)
		if got := fx.svc.again[rec.ID].wait; got != want*time.Second {
			t.Fatalf("wait %d is %v, want %ds", i, got, want)
		}
	}
}

// A recording in its padding keeps it when ending it would not free the tuner.
func TestPaddingGivesWayOnlyWhenThatFreesTheTuner(t *testing.T) {
	srv, _ := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	in, err := fx.tuners.Tune(1, 9, 1, srv.URL, &live.Use{Name: "Living room"})
	if err != nil {
		t.Fatal(err)
	}
	use := &live.Use{Record: true}
	if _, err := fx.tuners.Tune(1, 9, 1, srv.URL, use); err != nil {
		t.Fatal(err)
	}
	stopped := false
	released := make(chan struct{})
	close(released)
	fx.svc.running[1] = &running{sourceID: 9, channelID: 1, input: in, use: use, endsAt: fx.curTime.Add(-time.Second),
		stop: func() { stopped = true }, tunerReleased: released}
	if fx.svc.yieldPadAfter(9, 2, fx.curTime) || stopped {
		t.Fatal("the padding was given up for a tuner a viewer still holds")
	}
}

type viewers struct {
	inputs []live.SourceInput
	warned map[string]time.Time
	ended  []string
}

func (v *viewers) OnSource(int64, int64) []string                 { return nil }
func (v *viewers) InputsOnSource(int64, int64) []live.SourceInput { return v.inputs }
func (v *viewers) Warn(id string, until time.Time, _ string)      { v.warned[id] = until }
func (v *viewers) End(id string)                                  { v.ended = append(v.ended, id) }

// Only viewers whose tuner comes free are stopped for a recording: one watching what another
// recording holds would be stopped for nothing.
func TestOnlyViewersWhoseTunerComesFreeAreStopped(t *testing.T) {
	srv, _ := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	v := &viewers{warned: map[string]time.Time{}, inputs: []live.SourceInput{
		{ChannelID: 1, StartedAt: fx.curTime.Add(-2 * time.Hour), Viewings: []string{"recorded too"}},
		{ChannelID: 2, StartedAt: fx.curTime.Add(-time.Hour), Viewings: []string{"alone"}},
	}}
	fx.svc.viewers = v
	options := fx.svc.options
	fx.svc.options = func() Options { o := options(); o.StopViewers = true; return o }
	rec := fx.book(t, 0, "Match", -time.Second, time.Hour)
	fx.svc.warned[sourceChannel{9, 1}] = fx.curTime // warned before the other recording began
	v.warned["recorded too"] = fx.curTime
	fx.svc.running[77] = &running{sourceID: 9, channelID: 1, endsAt: fx.curTime.Add(time.Hour)}
	fx.svc.clash(9, rec)
	if v.warned["alone"].IsZero() || !v.warned["recorded too"].IsZero() {
		t.Fatalf("warned: %v", v.warned)
	}
	fx.pass(time.Minute)
	fx.svc.clash(9, rec)
	if len(v.ended) != 1 || v.ended[0] != "alone" {
		t.Fatalf("stopped: %v", v.ended)
	}
	// With only padding left on the first, its viewers may be asked.
	fx.svc.running[77].endsAt = fx.curTime
	v.inputs = v.inputs[:1]
	fx.svc.clash(9, rec)
	if v.warned["recorded too"].IsZero() {
		t.Fatal("a viewer beside padding keeps the tuner")
	}
}

func TestARuleBooksAnEpisodeOnce(t *testing.T) {
	airing := func(season, episode int, booked, ended bool) RuleAiring {
		return RuleAiring{Programme: db.GuideProgramme{Season: &season, Episode: &episode}, Booked: booked, ended: ended}
	}
	chosen := Repeats{}
	for i, step := range []struct {
		airing RuleAiring
		want   bool
	}{
		{airing(1, 1, false, false), true}, {airing(1, 1, false, false), false}, {airing(1, 2, false, false), true},
		{airing(1, 3, true, true), true}, {airing(1, 3, false, false), true}, // the first failed
		{airing(1, 4, true, false), true}, {airing(1, 4, false, false), false},
		{RuleAiring{}, true}, {RuleAiring{}, true}, // the guide does not say which episode
	} {
		if got := chosen.Choose(step.airing); got != step.want {
			t.Errorf("airing %d is chosen: %v", i, got)
		}
	}
}

// A recording whose file cannot be deleted stays, and says why.
func TestARecordingStaysWhileItsFileCannotBeDeleted(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("the folder can always be written")
	}
	srv, _ := faultySource(t)
	fx := newDVRFixture(t, srv, 0)
	fx.svc.ScanLibrary = noScan
	rec := fx.book(t, 0, "Match", -time.Second, time.Hour)
	fx.svc.Tick(t.Context())
	waitRecordingBytes(t, fx.svc, rec.ID)
	dir, _ := Layout(rec)
	folder := filepath.Join(fx.folder, dir)
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(folder, 0o700)
	err := fx.svc.Delete(t.Context(), fx.state(t, rec))
	if !errors.Is(err, ErrFileKept) || !strings.Contains(err.Error(), folder) {
		t.Fatalf("Delete answered %v", err)
	}
	if got := fx.state(t, rec); got.State != db.RecordingPartial || fx.svc.Bytes(got) == 0 {
		t.Fatalf("the recording is %s", got.State)
	}
	os.Chmod(folder, 0o700)
	if err := fx.svc.Delete(t.Context(), rec); err != nil {
		t.Fatal(err)
	}
	if _, err := fx.d.Recording(t.Context(), rec.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("the recording is still there: %v", err)
	}
}
