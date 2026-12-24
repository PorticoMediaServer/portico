package api

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// The bytes a tagged channel's packets are filled with, by the rating of what is on.
const (
	tagMA   = 0xAA
	tagLast = 0xAC // the last packet sent before a change
	tagG    = 0xBB
)

// taggedChannel is a channel whose every packet says which programme it belongs to: TV-MA
// from base-5m, TV-G from base, and TV-MA again from base+5m.
type taggedChannel struct {
	id      string
	tag     atomic.Uint32
	changes chan tagChange
}

type tagChange struct {
	tag    uint32
	resume chan struct{}
}

func newTaggedChannel(t *testing.T, s *Server, owner string, base time.Time) *taggedChannel {
	t.Helper()
	c := &taggedChannel{changes: make(chan tagChange)}
	c.tag.Store(tagMA)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/playlist.m3u":
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id=\"mix.example\" tvg-chno=\"1\",Mixed Channel\nhttp://%s/stream.ts\n", r.Host)
		case "/guide.xml":
			fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><tv><channel id="mix.example"><display-name>Mixed Channel</display-name></channel></tv>`)
		case "/stream.ts":
			c.stream(w, r)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	// Runs first, so the provider's open stream ends before the provider waits for it.
	t.Cleanup(s.tuners.Close)
	s.sources.AllowLoopbackForTest()

	src := addSource(t, s, owner, LiveSourceSave{
		Kind:   "playlist",
		Name:   new("Mixed"),
		Config: &live.LiveSourceConfig{PlaylistURL: provider.URL + "/playlist.m3u", GuideURL: provider.URL + "/guide.xml"},
	})
	srcRow, err := s.db.LiveSource(context.Background(), src.ID)
	if err != nil {
		t.Fatal(err)
	}
	ageMA, ageG := 17, 0
	if err := s.db.ReplaceSourceGuide(context.Background(), srcRow.ID, func(add func(db.GuideProgramme) error) error {
		for _, p := range []db.GuideProgramme{
			{GuideKey: "mix.example", StartsAt: base.Add(-5 * time.Minute), EndsAt: base, ProgrammeKey: "ma-1", Title: "Adult Movie", Rating: "TV-MA", RatingAge: &ageMA},
			{GuideKey: "mix.example", StartsAt: base, EndsAt: base.Add(5 * time.Minute), ProgrammeKey: "g-1", Title: "Cartoons", Rating: "TV-G", RatingAge: &ageG},
			{GuideKey: "mix.example", StartsAt: base.Add(5 * time.Minute), EndsAt: base.Add(10 * time.Minute), ProgrammeKey: "ma-2", Title: "Late Adult", Rating: "TV-MA", RatingAge: &ageMA},
		} {
			if err := add(p); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) != 1 {
		t.Fatalf("expected 1 channel, got %d", len(channels))
	}
	c.id = channels[0].ID
	return c
}

func (c *taggedChannel) stream(w http.ResponseWriter, r *http.Request) {
	send := func(tag uint32) bool {
		pkt := bytes.Repeat([]byte{byte(tag)}, 188)
		pkt[0] = 0x47
		_, err := w.Write(pkt)
		w.(http.Flusher).Flush()
		return err == nil
	}
	for r.Context().Err() == nil {
		select {
		case change := <-c.changes:
			if !send(tagLast) {
				return
			}
			select {
			case <-change.resume:
			case <-r.Context().Done():
				return
			}
			c.tag.Store(change.tag)
		default:
		}
		if !send(c.tag.Load()) {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// change puts the next programme on, moving the clock with it. The tuner files a packet under
// the moment it arrives, so a packet of the old programme still on its way when the clock
// moves would rightly be kept as part of the new one. The source therefore goes quiet, and
// the clock moves only once the tuner holds the last packet it sent.
func (c *taggedChannel) change(t *testing.T, s *Server, tuned PlaybackSession, tag uint32, moveClock func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	change := tagChange{tag: tag, resume: make(chan struct{})}
	select {
	case c.changes <- change:
	case <-ctx.Done():
		t.Fatal("the source is not streaming")
	}
	viewing, ok := s.viewings.ByGrant(strings.TrimPrefix(tuned.Presentation.URL, "/v1/live/streams/"))
	if !ok {
		t.Fatal("the viewing has ended")
	}
	held := &packetsUntil{done: cancel, enough: func(b []byte) bool { return bytes.Contains(b, []byte{tagLast, tagLast}) }}
	viewing.Input.Read(ctx, time.Time{}, held)
	if !held.enough(held.Bytes()) {
		t.Fatal("the tuner did not take the last packet of the programme")
	}
	moveClock()
	close(change.resume)
}

// packetsUntil keeps what a reading delivers and ends it once that is enough.
type packetsUntil struct {
	bytes.Buffer
	done   context.CancelFunc
	enough func([]byte) bool
}

func (p *packetsUntil) Write(b []byte) (int, error) {
	n, err := p.Buffer.Write(b)
	if p.enough(p.Bytes()) {
		p.done()
	}
	return n, err
}

// conversionReads answers the first packets a device's conversion of the channel is fed.
func conversionReads(t *testing.T, conv live.Conversion, at time.Time) (time.Time, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	got := &packetsUntil{done: cancel, enough: func(b []byte) bool { return len(b) >= 4*188 }}
	var began time.Time
	conv.Input.ReadFrom(ctx, at, got, func(at time.Time) { began = at })
	if got.Len() < 4*188 {
		t.Fatalf("the conversion was fed only %d bytes", got.Len())
	}
	return began, got.Bytes()
}

func ratedClock(t *testing.T, s *Server, owner string, at time.Time) (*rigClock, string) {
	t.Helper()
	clock := newRigClock(at)
	claims, err := s.tokens.CheckAccess(owner, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	s.setClock(clock.Now)
	// The owner's token is made again for the moments this clock shows.
	owner, _ = s.tokens.Access(claims, clock.Now(), clock.Now().Add(time.Hour))
	return clock, owner
}

func kidLimitedTo(t *testing.T, s *Server, owner string, age int) (string, Session) {
	t.Helper()
	var kid Profile
	if w := call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "Kid"}, &kid); w.Code != 200 && w.Code != 201 {
		t.Fatalf("create kid profile: %d %s", w.Code, w.Body)
	}
	limitKid(t, s, owner, kid.ID, age)
	device := signIn(t, s, 91)
	var session Session
	if w := call(t, s, "POST", "/v1/profiles/"+kid.ID+"/select", device.Session.AccessToken, ProfileSelect{}, &session); w.Code != 200 {
		t.Fatalf("select kid profile: %d %s", w.Code, w.Body)
	}
	return kid.ID, session
}

func limitKid(t *testing.T, s *Server, owner, kid string, age int) {
	t.Helper()
	if w := call(t, s, "PUT", "/v1/profiles/"+kid+"/restrictions", owner, map[string]any{"maxRatingAge": age, "allowLiveTv": true}, nil); w.Code != 200 {
		t.Fatalf("restrict kid profile: %d %s", w.Code, w.Body)
	}
}

func tuneTo(t *testing.T, s *Server, token, channel string) PlaybackSession {
	t.Helper()
	var session PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", token, PlaybackStart{Channel: channel}, &session); w.Code != 201 {
		t.Fatalf("tuning answered %d: %s", w.Code, w.Body)
	}
	return session
}

// A viewer who tunes just after a programme they may not see is started a few seconds behind
// live, and in whole segments: both reach back into that programme. Neither a conversion for
// their device, started or seeking or made again after a failure, nor the source's own stream
// may be fed any of it, while a viewer without the limit still gets it.
func TestTuningAfterADisallowedProgrammeNeverReachesBackIntoIt(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 20, 0)
	base := time.Now().UTC().Truncate(time.Minute)
	clock, owner := ratedClock(t, s, owner, base.Add(-10*time.Second))
	channel := newTaggedChannel(t, s, owner, base)
	_, kid := kidLimitedTo(t, s, owner, 7)
	hls := &fakeLiveHLS{}

	ownerTuned := tuneTo(t, s, owner, channel.id)
	// Wait for the tuner to hold a TV-MA segment at base-10s before advancing the fake clock to
	// base-2s; otherwise a slow runner starts the first segment at base-2s and base+5s never
	// spans the 8-second initial live buffer window.
	channel.change(t, s, ownerTuned, tagMA, func() { clock.Set(base.Add(-2 * time.Second)) })
	channel.change(t, s, ownerTuned, tagG, func() { clock.Set(base.Add(time.Second)) })

	s.LiveHLSWith(hls)
	defer s.LiveHLSWith(nil)
	kidTuned := tuneTo(t, s, kid.AccessToken, channel.id)
	started := hls.lastConversion()
	if w := call(t, s, "PATCH", "/v1/playback/sessions/"+kidTuned.ID, kid.AccessToken,
		map[string]any{"failure": map[string]any{"code": "decode_error"}}, nil); w.Code != 200 {
		t.Fatalf("reporting a failure answered %d: %s", w.Code, w.Body)
	}
	replanned := hls.lastConversion()
	if hls.conversions() != 2 {
		t.Fatalf("the failure did not start another conversion")
	}
	// Still nothing kept begins after the programme: the reading waits for the next segment.
	clock.Set(base.Add(5 * time.Second))
	for name, conv := range map[string]live.Conversion{"started": started, "replanned": replanned} {
		for _, at := range []time.Time{{}, base.Add(-time.Minute), base, base.Add(5 * time.Second)} {
			began, fed := conversionReads(t, conv, at)
			if began.Before(base) || !onlyTag(fed, tagG) {
				t.Errorf("the %s conversion asked for %v began %v from the programme's end and was fed TV-MA: %v",
					name, at, began.Sub(base), !onlyTag(fed, tagG))
			}
		}
	}
	s.LiveHLSWith(nil)
	direct := readLivePackets(t, s, tuneTo(t, s, kid.AccessToken, channel.id).Presentation.URL)
	if direct.Body.Len() < 4*188 || !onlyTag(direct.Body.Bytes(), tagG) {
		t.Errorf("the source's stream gave the kid %d bytes, only TV-G: %v", direct.Body.Len(), onlyTag(direct.Body.Bytes(), tagG))
	}

	s.LiveHLSWith(hls)
	tuneTo(t, s, owner, channel.id)
	if began, _ := conversionReads(t, hls.lastConversion(), time.Time{}); !began.Before(base) {
		t.Errorf("a viewer without the limit lost what came before: began %v", began.Sub(base))
	}
}

func onlyTag(raw []byte, tag byte) bool {
	for i := 0; i+188 <= len(raw); i += 188 {
		if raw[i+1] != tag {
			return false
		}
	}
	return true
}

// A tighter limit ends a viewing that may be rewound into a programme it now forbids, though
// the programme on at the moment is allowed: the open stream at once, and its address.
func TestATighterLimitEndsAViewingRewoundIntoADisallowedProgramme(t *testing.T) {
	t.Parallel()
	for _, played := range []string{"source stream", "conversion"} {
		t.Run(played, func(t *testing.T) {
			t.Parallel()
			s, owner, _ := seededWith(t, 20, 0)
			if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
				t.Fatalf("disable live buffer: %d", code)
			}
			base := time.Now().UTC().Truncate(time.Minute)
			clock, owner := ratedClock(t, s, owner, base.Add(-10*time.Second))
			channel := newTaggedChannel(t, s, owner, base)
			kidID, kid := kidLimitedTo(t, s, owner, 17)
			ownerTuned := tuneTo(t, s, owner, channel.id)
			channel.change(t, s, ownerTuned, tagG, func() { clock.Set(base.Add(5 * time.Second)) })
			if played == "conversion" {
				s.LiveHLSWith(&fakeLiveHLS{})
			}
			tuned := tuneTo(t, s, kid.AccessToken, channel.id)
			address := tuned.Presentation.URL + "?at=" + base.Add(-10*time.Second).Format(time.RFC3339Nano)
			ended := make(chan struct{})
			if played == "conversion" {
				if code := status(t, s, "GET", address, "", nil); code != 200 {
					t.Fatalf("rewinding answered %d", code)
				}
				close(ended)
			} else {
				open := &livePermissionProbe{ResponseRecorder: httptest.NewRecorder(), began: make(chan struct{})}
				go func() {
					defer close(ended)
					s.ServeHTTP(open, newRequest("GET", address, "", nil))
				}()
				select {
				case <-open.began:
				case <-time.After(10 * time.Second):
					t.Fatal("the rewound stream sent nothing")
				}
			}
			limitKid(t, s, owner, kidID, 7)
			select {
			case <-ended:
			case <-time.After(5 * time.Second):
				t.Fatal("the rewound stream carried on under the tighter limit")
			}
			if code := status(t, s, "GET", address, "", nil); code != 404 {
				t.Fatalf("the rewound viewing answered %d under the tighter limit, want 404", code)
			}
			// The programme on now is allowed, so the kid can tune again.
			tuneTo(t, s, kid.AccessToken, channel.id)
		})
	}
}
