package api

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/playqueue"
)

// TestPlaybackRevocationParity verifies A1 P1-2 across active VOD sessions, in-flight
// direct-play transfers, prepared queue grants, and Watch Together member limit tightening.
func TestPlaybackRevocationParity(t *testing.T) {
	t.Run("profile_restriction_downgrade_cuts_off_vod_immediately", func(t *testing.T) {
		th := newTheatre(t)
		th.s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
			if th.engine.streams() == 0 {
				th.s.writeError(w, r, ErrNotFound())
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "vod-segment-bytes")
		})
		// Give th.film an R (17) rating so lowering maxRatingAge to 7 hides it immediately.
		metaGet := call(t, th.s, "GET", "/v1/admin/items/"+th.film+"/metadata", th.owner.AccessToken, nil, nil)
		metaReq := newRequest("PATCH", "/v1/admin/items/"+th.film+"/metadata", th.owner.AccessToken, map[string]any{"contentRating": "R"})
		metaReq.Header.Set("If-Match", metaGet.Header().Get("ETag"))
		if w := serve(th.s, metaReq); w.Code != 200 {
			t.Fatalf("rate film R: %d %s", w.Code, w.Body)
		}

		var kid Profile
		call(t, th.s, "POST", "/v1/profiles", th.owner.AccessToken, ProfileCreate{Name: "Kid"}, &kid)
		call(t, th.s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", th.owner.AccessToken, map[string]any{"maxRatingAge": 17}, nil)
		kidSignIn := signIn(t, th.s, 41)
		var kidSess Session
		call(t, th.s, "POST", "/v1/profiles/"+kid.ID+"/select", kidSignIn.Session.AccessToken, ProfileSelect{}, &kidSess)

		var play PlaybackSession
		if w := call(t, th.s, "POST", "/v1/playback/sessions", kidSess.AccessToken, PlaybackStart{ItemID: th.film}, &play); w.Code != 201 {
			t.Fatalf("kid start playback: %d %s", w.Code, w.Body)
		}
		if w := call(t, th.s, "GET", play.Presentation.URL, "", nil, nil); w.Code != 200 {
			t.Fatalf("initial media read: %d", w.Code)
		}

		// Parent lowers maxRatingAge from 17 to 7: active VOD session and media grant stop IMMEDIATELY (0s wait).
		if w := call(t, th.s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", th.owner.AccessToken, map[string]any{"maxRatingAge": 7}, nil); w.Code != 200 {
			t.Fatalf("lower maxRatingAge: %d %s", w.Code, w.Body)
		}
		if th.engine.streams() != 0 {
			t.Fatalf("engine still holds %d active streams after restriction downgrade", th.engine.streams())
		}
		if w := call(t, th.s, "GET", play.Presentation.URL, "", nil, nil); w.Code != 404 {
			t.Fatalf("VOD media grant still served after restriction downgrade: HTTP %d, want 404", w.Code)
		}
		if len(th.s.playback.AccountSessions(viewerOfToken(t, th.s, kidSess.AccessToken).UserID)) != 0 {
			t.Fatal("active VOD session remained alive after profile restriction downgrade")
		}
	})

	t.Run("inflight_direct_play_aborts_on_policy_and_clock_events", func(t *testing.T) {
		origBytes := mediaRevocationCheckBytes
		origInterval := mediaRevocationCheckInterval
		mediaRevocationCheckBytes = 1024
		mediaRevocationCheckInterval = time.Second
		t.Cleanup(func() {
			mediaRevocationCheckBytes = origBytes
			mediaRevocationCheckInterval = origInterval
		})

		cases := []struct {
			name    string
			trigger func(t *testing.T, th *theatre, owner string, sam Member, samTok string)
		}{
			{
				name: "home_only",
				trigger: func(t *testing.T, th *theatre, owner string, sam Member, _ string) {
					lim := noLimits()
					lim.HomeOnly = true
					hold(t, th.s, owner, sam.ID, lim)
				},
			},
			{
				name: "owner_only_away",
				trigger: func(t *testing.T, th *theatre, owner string, _ Member, _ string) {
					saveRemote(t, th.s, owner, func(v *RemoteAccessSettings) { v.SignInFromOutside = "owner" })
				},
			},
			{
				name: "viewing_hours_expired",
				trigger: func(t *testing.T, th *theatre, _ string, _ Member, _ string) {
					// Advance clock past the 11:00 UTC viewing window end with no DB write.
					th.clock.Add(2 * time.Hour)
				},
			},
			{
				name: "session_revoked",
				trigger: func(t *testing.T, th *theatre, _ string, _ Member, samTok string) {
					status(t, th.s, "DELETE", "/v1/auth/session", samTok, nil)
				},
			},
		}

		for idx, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				th := newTheatre(t)
				base := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
				th.clock.Set(base)
				// Re-mint owner token at base clock.
				claims, err := th.s.tokens.CheckAccess(th.owner.AccessToken, time.Now())
				if err != nil {
					t.Fatal(err)
				}
				owner, _ := th.s.tokens.Access(claims, base, base.Add(6*time.Hour))

				saveRemote(t, th.s, owner, func(v *RemoteAccessSettings) {
					v.RemoteAccess = "on"
					v.RemoteSecurity = "standard"
				})
				sam := addMember(t, th.s, owner, "sam", "member")
				if tc.name == "viewing_hours_expired" {
					lim := noLimits()
					lim.ViewingHours = &auth.ViewingHours{
						Timezone: "UTC",
						Windows:  []auth.ViewingWindow{{Days: []int{int(base.Weekday())}, StartMinute: 9 * 60, EndMinute: 11 * 60}},
					}
					hold(t, th.s, owner, sam.ID, lim)
				}
				samTok := signInAs(t, th.s, "sam", testPassword, 50+idx).AccessToken

				// Simulate a multi-chunk direct-play response via ServeMediaWith using io.Copy
				// (which exercises ReadFrom + Write on policyGuardedWriter).
				payload := bytes.Repeat([]byte("M"), 16*1024)
				triggered := false
				th.s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
					w.Header().Set("Content-Type", "video/x-matroska")
					w.WriteHeader(http.StatusOK)
					// Write 2 KiB, trigger policy tightening mid-transfer, then attempt remaining 14 KiB.
					if _, err := w.Write(payload[:2048]); err != nil {
						return
					}
					if !triggered {
						triggered = true
						tc.trigger(t, th, owner, sam, samTok)
					}
					_, _ = io.Copy(w, bytes.NewReader(payload[2048:]))
				})

				var play PlaybackSession
				wStart := sent(t, th.s, away, "POST", "/v1/playback/sessions", samTok, PlaybackStart{ItemID: th.film}, nil)
				if wStart.Code != 201 {
					t.Fatalf("sam start playback: %d %s", wStart.Code, wStart.Body)
				}
				if err := jsonInto(wStart, &play); err != nil {
					t.Fatal(err)
				}
				rec := sent(t, th.s, away, "GET", play.Presentation.URL, "", nil, nil)
				if rec.Body.Len() >= len(payload) {
					t.Fatalf("%s: in-flight direct-play sent full %d bytes instead of cutting off mid-transfer", tc.name, rec.Body.Len())
				}
				if rec.Body.Len() != 2048 {
					t.Fatalf("%s: expected cutoff immediately after 2048-byte prefix, got %d bytes", tc.name, rec.Body.Len())
				}
			})
		}
	})

	t.Run("prepared_queue_grant_enforces_owner_only_away_home_only_restrictions_and_revocation", func(t *testing.T) {
		th := newTheatre(t)
		th.s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
			if th.engine.streams() == 0 {
				th.s.writeError(w, r, ErrNotFound())
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "prepared-bytes")
		})
		saveRemote(t, th.s, th.owner.AccessToken, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		sam := addMember(t, th.s, th.owner.AccessToken, "sam", "member")
		samTok := signInAs(t, th.s, "sam", testPassword, 61).AccessToken

		// Create a queue of the two episodes, start ep 0, and prepare-next for ep 1.
		var created QueueCreated
		wQ := sent(t, th.s, atHome, "POST", "/v1/queues", samTok, QueueCreate{Source: playqueue.QueueSource{Items: []string{th.eps[0], th.eps[1]}}}, nil)
		if wQ.Code != 201 {
			t.Fatalf("create queue: %d %s", wQ.Code, wQ.Body)
		}
		if err := jsonInto(wQ, &created); err != nil {
			t.Fatal(err)
		}
		var play PlaybackSession
		startReq := PlaybackStart{Queue: &playback.QueueLink{QueueID: created.Queue.ID, EntryID: created.Queue.Current.EntryID}}
		wP := sent(t, th.s, atHome, "POST", "/v1/playback/sessions", samTok, startReq, nil)
		if wP.Code != 201 {
			t.Fatalf("start queue ep 0: %d %s", wP.Code, wP.Body)
		}
		if err := jsonInto(wP, &play); err != nil {
			t.Fatal(err)
		}
		var prep PreparedNext
		if w := sent(t, th.s, atHome, "POST", "/v1/queues/"+created.Queue.ID+"/prepare-next", samTok, QueuePrepare{SessionID: play.ID}, &prep); w.Code != 200 {
			t.Fatalf("prepare-next: %d %s", w.Code, w.Body)
		}
		if prep.Presentation.URL == "" {
			t.Fatal("prepared presentation URL is empty")
		}

		// 1. OwnerOnlyAway refuses prepared grant away from home while keeping home access.
		saveRemote(t, th.s, th.owner.AccessToken, func(v *RemoteAccessSettings) { v.SignInFromOutside = "owner" })
		if w := sent(t, th.s, away, "GET", prep.Presentation.URL, "", nil, nil); w.Code != 403 || !strings.Contains(w.Body.String(), "owner_only_away") {
			t.Fatalf("prepared grant away under owner_only_away = %d %s, want 403 owner_only_away", w.Code, w.Body)
		}
		if w := sent(t, th.s, atHome, "GET", prep.Presentation.URL, "", nil, nil); w.Code != 200 {
			t.Fatalf("prepared grant at home = %d, want 200", w.Code)
		}
		saveRemote(t, th.s, th.owner.AccessToken, func(v *RemoteAccessSettings) { v.SignInFromOutside = "anyone" })

		// 2. HomeOnly refuses prepared grant away from home.
		lim := noLimits()
		lim.HomeOnly = true
		hold(t, th.s, th.owner.AccessToken, sam.ID, lim)
		if w := sent(t, th.s, away, "GET", prep.Presentation.URL, "", nil, nil); w.Code != 403 {
			t.Fatalf("prepared grant away under homeOnly = %d %s, want 403", w.Code, w.Body)
		}

		// 3. Removing library access revokes both the active and prepared grants immediately (404 even at home).
		onlyMusic, no := []string{th.libs[db.LibraryMusic].PublicID}, false
		if w := call(t, th.s, "PATCH", "/v1/admin/members/"+sam.ID, th.owner.AccessToken, MemberEdit{AllLibraries: &no, Libraries: &onlyMusic}, nil); w.Code != 200 {
			t.Fatalf("restrict sam libraries: %d %s", w.Code, w.Body)
		}
		if th.engine.streams() != 0 {
			t.Fatalf("prepared stream still running in engine (%d) after library revocation", th.engine.streams())
		}
		if w := sent(t, th.s, atHome, "GET", prep.Presentation.URL, "", nil, nil); w.Code != 404 {
			t.Fatalf("prepared grant after library revocation = %d %s, want 404", w.Code, w.Body)
		}

		// 4. Sign-out revokes a fresh prepared grant immediately.
		allYes := true
		hold(t, th.s, th.owner.AccessToken, sam.ID, noLimits())
		call(t, th.s, "PATCH", "/v1/admin/members/"+sam.ID, th.owner.AccessToken, MemberEdit{AllLibraries: &allYes}, nil)
		samTok2 := signInAs(t, th.s, "sam", testPassword, 62).AccessToken
		var created2 QueueCreated
		call(t, th.s, "POST", "/v1/queues", samTok2, QueueCreate{Source: playqueue.QueueSource{Items: []string{th.eps[0], th.eps[1]}}}, &created2)
		var play2 PlaybackSession
		call(t, th.s, "POST", "/v1/playback/sessions", samTok2, PlaybackStart{Queue: &playback.QueueLink{QueueID: created2.Queue.ID, EntryID: created2.Queue.Current.EntryID}}, &play2)
		var prep2 PreparedNext
		call(t, th.s, "POST", "/v1/queues/"+created2.Queue.ID+"/prepare-next", samTok2, QueuePrepare{SessionID: play2.ID}, &prep2)
		if prep2.Presentation.URL == "" {
			t.Fatal("second prepared presentation URL is empty")
		}
		status(t, th.s, "DELETE", "/v1/auth/session", samTok2, nil)
		deadline := time.Now().Add(2 * time.Second)
		for th.engine.streams() != 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if th.engine.streams() != 0 {
			t.Fatalf("prepared stream still running in engine (%d) after sign-out", th.engine.streams())
		}
		if w := sent(t, th.s, atHome, "GET", prep2.Presentation.URL, "", nil, nil); w.Code != 404 {
			t.Fatalf("prepared grant after sign-out = %d %s, want 404", w.Code, w.Body)
		}
	})

	t.Run("edit_member_tightening_refreshes_watch_together_cant_see", func(t *testing.T) {
		th := newTheatre(t)
		sam := addMember(t, th.s, th.owner.AccessToken, "sam", "member")
		samTok := signInAs(t, th.s, "sam", testPassword, 71).AccessToken

		// Owner creates a Watch Together room with th.film, Sam joins, and owner starts watching th.film.
		var room Room
		if w := call(t, th.s, "POST", "/v1/groups", th.owner.AccessToken, GroupCreate{Name: "Movie Night", Control: "host"}, &room); w.Code != 200 && w.Code != 201 {
			t.Fatalf("create group: %d %s", w.Code, w.Body)
		}
		if w := call(t, th.s, "PUT", "/v1/groups/"+room.ID+"/queue", th.owner.AccessToken, GroupQueue{Entries: []GroupQueueEntry{{ItemID: th.film}}}, &room); w.Code != 200 {
			t.Fatalf("set group queue: %d %s", w.Code, w.Body)
		}
		if w := call(t, th.s, "POST", "/v1/groups/join", samTok, GroupJoin{Code: room.Invitation.Code}, &room); w.Code != 200 {
			t.Fatalf("sam join group: %d %s", w.Code, w.Body)
		}
		if w := call(t, th.s, "POST", "/v1/groups/"+room.ID+"/playback", th.owner.AccessToken, GroupAction{Action: "watch", EntryID: room.Queue[0].EntryID}, &room); w.Code != 200 {
			t.Fatalf("start watching in group: %d %s", w.Code, w.Body)
		}
		if room.CantSee != 0 {
			t.Fatalf("expected CantSee=0 before member tightening, got %d", room.CantSee)
		}

		// Owner removes movies library from Sam via PATCH /v1/admin/members/{id} (keeping Watch Together enabled).
		onlyMusic, no := []string{th.libs[db.LibraryMusic].PublicID}, false
		if w := call(t, th.s, "PATCH", "/v1/admin/members/"+sam.ID, th.owner.AccessToken, MemberEdit{AllLibraries: &no, Libraries: &onlyMusic}, nil); w.Code != 200 {
			t.Fatalf("tighten sam libraries: %d %s", w.Code, w.Body)
		}
		updated := get[Room](t, th.s, th.owner.AccessToken, "/v1/groups/"+room.ID)
		if updated.CantSee != 1 {
			t.Fatalf("expected CantSee=1 to immediately reflect member library tightening, got %d", updated.CantSee)
		}
	})
}
