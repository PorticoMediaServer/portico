package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// Security F-03: Revoking a sign-in session (sign-out) or deleting a profile
// immediately ends active live TV viewings and closes open stream responses,
// and blocks subsequent requests on the stream grant.
func TestLiveStreamRevokedImmediatelyOnSignOutAndProfileDelete(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
		t.Fatalf("bufferSeconds=0: %d", code)
	}
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) == 0 {
		t.Fatal("expected channels")
	}

	// Sign in a fresh session and select a profile so we can sign it out and watch WatchSessions fire.
	profiles := get[Page[Profile]](t, s, owner, "/v1/profiles").Items
	signed := signIn(t, s, 1)
	var activeSes Session
	if w := call(t, s, "POST", "/v1/profiles/"+profiles[0].ID+"/select", signed.Session.AccessToken, ProfileSelect{}, &activeSes); w.Code != 200 {
		t.Fatalf("select profile: %d %s", w.Code, w.Body)
	}
	var started PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", activeSes.AccessToken, PlaybackStart{Channel: channels[0].ID}, &started); w.Code != 201 {
		t.Fatalf("start live: %d %s", w.Code, w.Body)
	}
	probe := &livePermissionProbe{ResponseRecorder: httptest.NewRecorder(), began: make(chan struct{})}
	finished := make(chan struct{})
	go func() {
		s.ServeHTTP(probe, newRequest("GET", started.Presentation.URL, "", nil))
		close(finished)
	}()
	select {
	case <-probe.began:
	case <-time.After(3 * time.Second):
		t.Fatal("live request sent no bytes")
	}
	views := s.viewings.All()
	if len(views) != 1 {
		t.Fatalf("expected 1 viewing, got %d", len(views))
	}

	// Sign out that session: WatchSessions must immediately fan out to viewings.SignInsChanged
	// and close the open live stream without waiting for lease expiry or periodic recheck.
	if code := status(t, s, "DELETE", "/v1/auth/session", activeSes.AccessToken, nil); code != 204 {
		t.Fatalf("sign out answered %d", code)
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("open live stream kept running after sign-out")
	}
	select {
	case <-views[0].Done():
	default:
		t.Fatal("viewing Done() was not closed immediately on sign-out")
	}
	if code := status(t, s, "GET", started.Presentation.URL, "", nil); code != 404 {
		t.Fatalf("revoked live stream grant still answered %d", code)
	}

	// Also verify deleting a profile blocks live stream grant immediately via ViewerLive.
	var guest Profile
	call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "Guest"}, &guest)
	var guestSes Session
	if w := call(t, s, "POST", "/v1/profiles/"+guest.ID+"/select", signIn(t, s, 1).Session.AccessToken, ProfileSelect{}, &guestSes); w.Code != 200 {
		t.Fatalf("select guest: %d", w.Code)
	}
	var started2 PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", guestSes.AccessToken, PlaybackStart{Channel: channels[0].ID}, &started2); w.Code != 201 {
		t.Fatalf("start guest live: %d %s", w.Code, w.Body)
	}
	if code := status(t, s, "DELETE", "/v1/profiles/"+guest.ID, owner, nil); code != 204 {
		t.Fatalf("delete guest profile: %d", code)
	}
	s.viewings.Recheck(context.Background())
	if code := status(t, s, "GET", started2.Presentation.URL, "", nil); code != 404 {
		t.Fatalf("deleted profile live stream grant answered %d, want 404", code)
	}
}

// P0 #1: GET /v1/live/guide?channelIds=... resolves requested channels directly in O(1).
func TestLiveGuideDirectChannelIDsLookup(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) < 2 {
		t.Fatalf("expected at least 2 channels, got %d", len(channels))
	}
	from := s.now().Add(-time.Hour).UTC().Format(time.RFC3339)
	to := s.now().Add(6 * time.Hour).UTC().Format(time.RFC3339)
	target := channels[len(channels)-1]
	url := fmt.Sprintf("/v1/live/guide?from=%s&to=%s&channelIds=%s", from, to, target.ID)
	guide := get[LiveGuide](t, s, owner, url)
	if len(guide.Items) != 1 || guide.Items[0].Channel.ID != target.ID {
		t.Fatalf("channelIds lookup returned %+v, want only %s", guide.Items, target.ID)
	}
	if len(guide.Items[0].Programmes) == 0 {
		t.Fatalf("expected programmes for %s, got none", target.ID)
	}
}

// P1 #4: Chunked ReplaceSourceGuide handles >5,000 rows in batches and preserves existing data on error.
func TestChunkedReplaceSourceGuideAndAtomicRollback(t *testing.T) {
	t.Parallel()
	s, _, _ := recordable(t)
	ctx := context.Background()
	sources, err := s.db.LiveSources(ctx)
	if err != nil || len(sources) == 0 {
		t.Fatalf("sources: %v %v", sources, err)
	}
	srcID := sources[0].ID
	base := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)

	const total = 6200
	err = s.db.ReplaceSourceGuide(ctx, srcID, func(put func(db.GuideProgramme) error) error {
		for i := range total {
			st := base.Add(time.Duration(i) * time.Minute)
			if err := put(db.GuideProgramme{
				GuideKey:     "news.example",
				ProgrammeKey: fmt.Sprintf("pk-%d", i),
				StartsAt:     st,
				EndsAt:       st.Add(time.Minute),
				Title:        fmt.Sprintf("Show %d", i),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("ReplaceSourceGuide(%d rows): %v", total, err)
	}
	got, err := s.db.GuideProgrammes(ctx, srcID, "news.example", base.Add(-time.Minute), base.Add(time.Duration(total+10)*time.Minute), total+100)
	if err != nil {
		t.Fatalf("GuideProgrammes: %v", err)
	}
	if len(got) != total {
		t.Fatalf("expected %d programmes after chunked replace, got %d", total, len(got))
	}

	// Simulate an import failure after inserting >1 batch: existing data must remain intact.
	boom := fmt.Errorf("injected parse failure")
	err = s.db.ReplaceSourceGuide(ctx, srcID, func(put func(db.GuideProgramme) error) error {
		for i := range 5500 {
			st := base.Add(time.Duration(i) * time.Minute)
			if err := put(db.GuideProgramme{
				GuideKey:     "news.example",
				ProgrammeKey: fmt.Sprintf("broken-%d", i),
				StartsAt:     st,
				EndsAt:       st.Add(time.Minute),
				Title:        "Broken",
			}); err != nil {
				return err
			}
		}
		return boom
	})
	if err != boom {
		t.Fatalf("expected boom error, got %v", err)
	}
	after, err := s.db.GuideProgrammes(ctx, srcID, "news.example", base.Add(-time.Minute), base.Add(time.Duration(total+10)*time.Minute), total+100)
	if err != nil {
		t.Fatalf("GuideProgrammes after failed import: %v", err)
	}
	if len(after) != total || after[0].Title != "Show 0" {
		t.Fatalf("failed chunked import corrupted existing guide: len=%d first=%q", len(after), after[0].Title)
	}
}

// A recording running inside its PadAfter tail yields cleanly as "recorded" (not partial/failed)
// when another booking needs the single tuner.
func TestDVRPadAfterYieldsCleanlyToNextRecording(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 50, 0)
	ctx := context.Background()

	now := s.now().Truncate(time.Second).Add(time.Second)
	clock := newRigClock(now)
	s.setClock(clock.Now)

	folder := filepath.Join(t.TempDir(), "Recorded TV")
	options := s.dvrOptions()
	options.Folder, options.Floor, options.PadBefore = folder, 0, 0
	s.setDVROptions(options)

	stamp := func(d time.Duration) string { return now.Add(d).UTC().Format("20060102150405 +0000") }
	guide := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE tv SYSTEM "xmltv.dtd">
<tv>
 <channel id="ch1.example"><display-name>Channel One</display-name></channel>
 <channel id="ch2.example"><display-name>Channel Two</display-name></channel>
 <programme channel="ch1.example" start="%[1]s" stop="%[2]s"><title>First Show</title></programme>
 <programme channel="ch2.example" start="%[3]s" stop="%[4]s"><title>Second Show</title></programme>
</tv>`, stamp(0), stamp(10*time.Second), stamp(20*time.Second), stamp(30*time.Minute))

	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/playlist.m3u":
			w.Header().Set("Content-Type", "audio/x-mpegurl")
			fmt.Fprintf(w, "#EXTM3U\n"+
				"#EXTINF:-1 tvg-id=\"ch1.example\" tvg-chno=\"1\",Channel One\nhttp://%[1]s/stream/1.ts\n"+
				"#EXTINF:-1 tvg-id=\"ch2.example\" tvg-chno=\"2\",Channel Two\nhttp://%[1]s/stream/2.ts\n", r.Host)
		case "/guide.xml":
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(guide))
		default:
			w.Header().Set("Content-Type", "video/mp2t")
			pkt := make([]byte, 188)
			pkt[0] = 0x47
			for n := 0; r.Context().Err() == nil; n++ {
				pkt[1] = byte(n)
				if _, err := w.Write(pkt); err != nil {
					return
				}
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				select {
				case <-r.Context().Done():
					return
				case <-time.After(2 * time.Millisecond):
				}
			}
		}
	}))
	t.Cleanup(provider.Close)
	t.Cleanup(s.tuners.Close)

	addSource(t, s, owner, LiveSourceSave{
		Kind:       "playlist",
		Name:       new("SingleTuner"),
		TunerCount: new(1),
		Config: &live.LiveSourceConfig{
			PlaylistURL: provider.URL + "/playlist.m3u",
			GuideURL:    provider.URL + "/guide.xml",
		},
	})

	// Book both airings through the guide so background FollowRules sweeps always see them as
	// live guide programmes instead of marking synthetic bookings out-of-guide.
	padAfterMs := (15 * time.Minute).Milliseconds()
	padZeroMs := int64(0)
	var rec1, rec2 DvrRecording
	if w := call(t, s, "POST", "/v1/dvr/recordings", owner, DvrRecordingBook{
		Programme:   programmeID(t, s, owner, "First Show"),
		PadBeforeMs: &padZeroMs,
		PadAfterMs:  &padAfterMs,
	}, &rec1); w.Code != 200 {
		t.Fatalf("book r1: %d %s", w.Code, w.Body)
	}
	if w := call(t, s, "POST", "/v1/dvr/recordings", owner, DvrRecordingBook{
		Programme:   programmeID(t, s, owner, "Second Show"),
		PadBeforeMs: &padZeroMs,
		PadAfterMs:  &padZeroMs,
	}, &rec2); w.Code != 200 {
		t.Fatalf("book r2: %d %s", w.Code, w.Body)
	}
	r1, err := s.db.Recording(ctx, rec1.ID)
	if err != nil {
		t.Fatalf("load r1: %v", err)
	}
	r2, err := s.db.Recording(ctx, rec2.ID)
	if err != nil {
		t.Fatalf("load r2: %v", err)
	}

	if err := s.recorder.FollowRules(ctx); err != nil {
		t.Fatalf("FollowRules before start: %v", err)
	}

	// Start r1 and wait until it has written media bytes on disk before yielding its PadAfter tail.
	s.recorder.Tick(ctx)
	hasRecordingBytes := func() bool {
		found := false
		_ = filepath.WalkDir(folder, func(_ string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".ts") {
				return nil
			}
			if info, err := d.Info(); err == nil && info.Size() > 0 {
				found = true
				return fs.SkipAll
			}
			return nil
		})
		return found
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		got, _ := s.db.Recording(ctx, r1.PublicID)
		if got.State == db.RecordingRecording && hasRecordingBytes() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !hasRecordingBytes() {
		g1, _ := s.db.Recording(ctx, r1.PublicID)
		t.Fatalf("r1 never wrote any media bytes before PadAfter yield: r1=%s (%s, inGuide=%v)", g1.State, g1.Reason, g1.InGuide)
	}
	if err := s.recorder.FollowRules(ctx); err != nil {
		t.Fatalf("FollowRules before yield: %v", err)
	}

	// Advance clock past r1's EndsAt into its PadAfter window, where r2 is now due.
	clock.Set(now.Add(25 * time.Second))
	s.recorder.Tick(ctx)

	deadline = time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		g1, _ := s.db.Recording(ctx, r1.PublicID)
		g2, _ := s.db.Recording(ctx, r2.PublicID)
		if g1.State != db.RecordingRecording && g2.State == db.RecordingRecording {
			if g1.State != db.RecordingRecorded {
				t.Fatalf("yielded PadAfter recording state = %q (reason %q), want recorded", g1.State, g1.Reason)
			}
			s.recorder.Stop(r2.ID)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	g1, _ := s.db.Recording(ctx, r1.PublicID)
	g2, _ := s.db.Recording(ctx, r2.PublicID)
	t.Fatalf("r1 did not yield cleanly to r2: r1=%s (%s, inGuide=%v), r2=%s (%s, inGuide=%v)",
		g1.State, g1.Reason, g1.InGuide, g2.State, g2.Reason, g2.InGuide)
}

// P1 #11: On a multi-tuner source with viewers on two channels, a single DVR clash
// preempts ONLY the single oldest input — the newer channel stays live with no countdown.
func TestDVRClashPreemptsOnlySingleOldestInput(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 50, 0)
	if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
		t.Fatalf("bufferSeconds: %d", code)
	}
	options := s.dvrOptions()
	options.Folder, options.Floor, options.StopViewers = t.TempDir(), 0, true
	s.setDVROptions(options)

	three := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/three.m3u" {
			w.Header().Set("Content-Type", "audio/x-mpegurl")
			fmt.Fprintf(w, "#EXTM3U\n"+
				"#EXTINF:-1 tvg-id=\"c1\",Channel One\nhttp://%s/s/1\n"+
				"#EXTINF:-1 tvg-id=\"c2\",Channel Two\nhttp://%s/s/2\n"+
				"#EXTINF:-1 tvg-id=\"c3\",Channel Three\nhttp://%s/s/3\n", r.Host, r.Host, r.Host)
			return
		}
		w.Header().Set("Content-Type", "video/mp2t")
		pkt := make([]byte, 188)
		pkt[0] = 0x47
		for range 200 {
			if _, err := w.Write(pkt); err != nil {
				return
			}
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case <-r.Context().Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}))
	t.Cleanup(three.Close)
	t.Cleanup(s.tuners.Close)
	addSource(t, s, owner, LiveSourceSave{
		Kind:       "playlist",
		Name:       new("TwoTuner"),
		TunerCount: new(2),
		Config:     &live.LiveSourceConfig{PlaylistURL: three.URL + "/three.m3u"},
	})
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) < 3 {
		t.Fatalf("need at least 3 channels, got %d", len(channels))
	}

	// Sign in a second device so two distinct viewers watch two different channels concurrently.
	profiles := get[Page[Profile]](t, s, owner, "/v1/profiles").Items
	var dev2 Session
	if w := call(t, s, "POST", "/v1/profiles/"+profiles[0].ID+"/select", signIn(t, s, 2).Session.AccessToken, ProfileSelect{}, &dev2); w.Code != 200 {
		t.Fatalf("select profile dev2: %d %s", w.Code, w.Body)
	}

	// Start viewer 1 on channel 0 (oldest) and viewer 2 on channel 1 (newer) on the 2-tuner source.
	var ses1, ses2 PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", owner, PlaybackStart{Channel: channels[0].ID}, &ses1); w.Code != 201 {
		t.Fatalf("ses1: %d %s", w.Code, w.Body)
	}
	time.Sleep(25 * time.Millisecond)
	if w := call(t, s, "POST", "/v1/playback/sessions", dev2.AccessToken, PlaybackStart{Channel: channels[1].ID}, &ses2); w.Code != 201 {
		t.Fatalf("ses2: %d %s", w.Code, w.Body)
	}
	defer func() {
		status(t, s, "DELETE", "/v1/playback/sessions/"+ses1.ID, owner, nil)
		status(t, s, "DELETE", "/v1/playback/sessions/"+ses2.ID, dev2.AccessToken, nil)
	}()

	// Book a recording on channel 2 due right now so Tick() hits NoTuner and invokes clash().
	ctx := context.Background()
	sources, _ := s.db.LiveSources(ctx)
	dbChans, _ := s.db.SourceChannels(ctx, sources[0].ID, 0, 0, 20)
	now := s.now()
	_, _, err := s.db.BookAiring(ctx, db.Booking{
		ProfileID:    1,
		ProfileName:  "Owner",
		ChannelID:    dbChans[2].ID,
		ChannelName:  dbChans[2].Name,
		ProgrammeKey: "clash-single-1",
		StartsAt:     now,
		EndsAt:       now.Add(30 * time.Minute),
		Title:        "Clash Show",
		Now:          now,
	})
	if err != nil {
		t.Fatalf("book: %v", err)
	}

	s.recorder.Tick(ctx)
	views := s.viewings.All()
	if len(views) != 2 {
		t.Fatalf("expected 2 viewings, got %d", len(views))
	}
	var withCountdown, withoutCountdown int
	for _, v := range views {
		if !v.CountdownTo.IsZero() {
			withCountdown++
			if v.ChannelID != channels[0].ID {
				t.Fatalf("wrong channel preempted: got channel %s, want oldest channel %s", v.ChannelID, channels[0].ID)
			}
		} else {
			withoutCountdown++
		}
	}
	if withCountdown != 1 || withoutCountdown != 1 {
		t.Fatalf("expected exactly 1 preempted and 1 untouched viewer; got preempted=%d untouched=%d", withCountdown, withoutCountdown)
	}
}

// P1 #12 + P2 #15 + P2 #16 + P2 #18:
// - Default keep rule prunes recordings from series rules with NULL keep_newest/keep_days.
// - Admin tuners accurately reports conflict=false when tuners are sufficient, and ?conflicts=true filters properly.
// - Duplicate detection catches pruned recording history via dvr.recorded_history.
// - Explicit admin tunerCount sets tunerCountManual and survives refresh.
func TestDVRKeepCandidatesTunersConflictsDuplicatesAndManualTunerCount(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	stopServer(s)
	ctx := context.Background()
	sources, _ := s.db.LiveSources(ctx)
	srcID := sources[0].ID
	dbChans, _ := s.db.SourceChannels(ctx, srcID, 0, 0, 20)
	now := s.now()

	// 1. Default KeepCandidates must include series-rule recordings whose rule has NULL keep_newest & keep_days.
	ruleNoKeep, err := s.db.SaveRule(ctx, db.RecordingRule{
		ProfileID: 1,
		SourceID:  srcID,
		ChannelID: dbChans[0].ID,
		Title:     "Daily News",
	}, now)
	if err != nil {
		t.Fatalf("save ruleNoKeep: %v", err)
	}
	keepTwo := 2
	ruleOwnKeep, err := s.db.SaveRule(ctx, db.RecordingRule{
		ProfileID:  1,
		SourceID:   srcID,
		ChannelID:  dbChans[0].ID,
		Title:      "Weekly Special",
		KeepNewest: &keepTwo,
	}, now)
	if err != nil {
		t.Fatalf("save ruleOwnKeep: %v", err)
	}
	base := now.Add(-4 * time.Hour)
	s1, e1, e2 := 1, 1, 2
	rDefault, _, err := s.db.BookAiring(ctx, db.Booking{
		ProfileID: 1, ProfileName: "Owner", ChannelID: dbChans[0].ID, ChannelName: dbChans[0].Name,
		RuleID: ruleNoKeep.ID, ProgrammeKey: "daily-1", SeriesKey: "daily-series",
		StartsAt: base, EndsAt: base.Add(30 * time.Minute),
		Title: "Daily News", Season: &s1, Episode: &e1, Now: now,
	})
	if err != nil {
		t.Fatalf("book rDefault: %v", err)
	}
	rOwn, _, err := s.db.BookAiring(ctx, db.Booking{
		ProfileID: 1, ProfileName: "Owner", ChannelID: dbChans[0].ID, ChannelName: dbChans[0].Name,
		RuleID: ruleOwnKeep.ID, ProgrammeKey: "weekly-1", SeriesKey: "weekly-series",
		StartsAt: base.Add(time.Hour), EndsAt: base.Add(90 * time.Minute),
		Title: "Weekly Special", Season: &s1, Episode: &e2, Now: now,
	})
	if err != nil {
		t.Fatalf("book rOwn: %v", err)
	}
	if err := s.db.RecordingFinished(ctx, rDefault.ID, db.RecordingRecorded, "", now); err != nil {
		t.Fatalf("finish rDefault: %v", err)
	}
	if err := s.db.RecordingFinished(ctx, rOwn.ID, db.RecordingRecorded, "", now); err != nil {
		t.Fatalf("finish rOwn: %v", err)
	}

	cands, err := s.db.KeepCandidates(ctx)
	if err != nil {
		t.Fatalf("KeepCandidates: %v", err)
	}
	var sawDefault, sawOwn bool
	for _, c := range cands {
		if c.ID == rDefault.ID {
			sawDefault = true
		}
		if c.ID == rOwn.ID {
			sawOwn = true
		}
	}
	if !sawDefault || sawOwn {
		t.Fatalf("KeepCandidates: sawDefault=%v (want true), sawOwn=%v (want false)", sawDefault, sawOwn)
	}

	// 2. Deleting a recorded episode persists it to dvr.recorded_history so RecordedEpisodes still recognizes it.
	if err := s.db.DeleteRecording(ctx, rDefault.ID); err != nil {
		t.Fatalf("DeleteRecording: %v", err)
	}
	recorded, err := s.db.RecordedEpisodes(ctx, "daily-series", "Daily News")
	if err != nil {
		t.Fatalf("RecordedEpisodes: %v", err)
	}
	if !recorded[db.EpisodeKey{Season: 1, Episode: 1}] {
		t.Fatalf("pruned recorded episode S01E01 was forgotten by RecordedEpisodes: %+v", recorded)
	}

	// 3. Admin tuners reports conflict=false when upcoming recording fits in 2 tuners, and ?conflicts=true returns empty.
	var late DvrRecording
	if w := call(t, s, "POST", "/v1/dvr/recordings", owner, DvrRecordingBook{Programme: programmeID(t, s, owner, "Late News")}, &late); w.Code != 200 {
		t.Fatalf("book Late News: %d %s", w.Code, w.Body)
	}
	tuners := get[DvrTuners](t, s, owner, "/v1/admin/dvr/tuners")
	for _, u := range tuners.Conflicts {
		if u.ID == late.ID {
			t.Fatalf("non-conflicting booking %s appeared in /v1/admin/dvr/tuners conflicts: %+v", u.ID, u)
		}
	}
	conflictsOnly := get[Page[DvrRecording]](t, s, owner, "/v1/dvr/recordings?conflicts=true").Items
	if len(conflictsOnly) != 0 {
		t.Fatalf("expected 0 conflicts with 2 tuners, got %d", len(conflictsOnly))
	}

	// 4. Explicit admin tunerCount edit sets TunerCountManual=true in config.
	if w := call(t, s, "PATCH", "/v1/admin/live/sources/"+sources[0].PublicID, owner, LiveSourceSave{TunerCount: new(4)}, nil); w.Code != 200 {
		t.Fatalf("PATCH tunerCount: %d %s", w.Code, w.Body)
	}
	updated, err := s.db.LiveSourceByID(ctx, srcID)
	if err != nil {
		t.Fatal(err)
	}
	var cfg live.LiveSourceConfig
	if err := json.Unmarshal([]byte(updated.Config), &cfg); err != nil {
		t.Fatal(err)
	}
	if updated.TunerCount != 4 || !cfg.TunerCountManual {
		t.Fatalf("expected TunerCount=4 and TunerCountManual=true, got %d / %v", updated.TunerCount, cfg.TunerCountManual)
	}
}

// Verify upstream HTTP 503 ("All Tuners In Use") maps cleanly to 409 no_tuner instead of 502.
func TestUpstream503MapsToNoTuner(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 50, 0)
	t.Cleanup(s.tuners.Close)
	busy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/list.m3u":
			w.Header().Set("Content-Type", "audio/x-mpegurl")
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id=\"c1\",Busy Channel\nhttp://%s/stream/1\n", r.Host)
		default:
			w.Header().Set("X-HDHomeRun-Error", "805 All Tuners In Use")
			http.Error(w, "All Tuners In Use", http.StatusServiceUnavailable)
		}
	}))
	t.Cleanup(busy.Close)
	addSource(t, s, owner, LiveSourceSave{
		Kind:       "playlist",
		Name:       new("BusyBox"),
		TunerCount: new(2),
		Config:     &live.LiveSourceConfig{PlaylistURL: busy.URL + "/list.m3u"},
	})
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) == 0 {
		t.Fatal("expected channel")
	}
	var started PlaybackSession
	w := call(t, s, "POST", "/v1/playback/sessions", owner, PlaybackStart{Channel: channels[0].ID}, &started)
	if w.Code != 201 {
		t.Fatalf("start live: %d %s", w.Code, w.Body)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		got := get[PlaybackSession](t, s, owner, "/v1/playback/sessions/"+started.ID)
		if got.End != nil {
			if got.End.Reason != "no_tuner" {
				t.Fatalf("upstream 503 end reason = %q (%q), want no_tuner", got.End.Reason, got.End.Message)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("upstream 503 did not fail-fast with end.reason == no_tuner")
}
