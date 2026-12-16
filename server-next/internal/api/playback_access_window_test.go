package api

import (
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

// F-07: GET /v1/media/{grant}/... enforces AccountOpen immediately on every media/subtitle
// request so enabling home_only, crossing viewing_hours, or disabling the account stops
// playback at once rather than waiting for the 2-minute lease.
func TestMediaGrantsEnforceAccountOpenLimits(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	day := th.clock.Now().UTC()
	noon := time.Date(day.Year(), day.Month(), day.Day(), 12, 0, 0, 0, time.UTC)
	if noon.After(day) {
		noon = noon.AddDate(0, 0, -1)
	}
	th.clock.Set(noon)
	th.s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
		w.WriteHeader(http.StatusOK)
		io.WriteString(w, "media-bytes")
	})
	saveRemote(t, th.s, th.owner.AccessToken, func(v *RemoteAccessSettings) {
		v.RemoteAccess = "on"
		v.RemoteSecurity = "standard"
	})

	sam := addMember(t, th.s, th.owner.AccessToken, "sam", "member")
	viewer := signInAs(t, th.s, "sam", testPassword, 50)
	code, sess := th.start(viewer.AccessToken, "", PlaybackStart{ItemID: th.film})
	if code != 201 {
		t.Fatalf("starting playback answered %d", code)
	}
	grant := strings.Split(strings.TrimPrefix(sess.Presentation.URL, "/v1/media/"), "/")[0]
	mediaURL := sess.Presentation.URL
	subURL := "/v1/media/subtitles/" + grant + "/track/1/en.vtt"

	// Before limits: away media fetch succeeds.
	if w := sent(t, th.s, away, "GET", mediaURL, "", nil, nil); w.Code != http.StatusOK {
		t.Fatalf("initial away media fetch = %d %s, want 200", w.Code, w.Body)
	}

	// 1. Enabling home_only cuts off away media & subtitle fetches immediately.
	limits := noLimits()
	limits.HomeOnly = true
	hold(t, th.s, th.owner.AccessToken, sam.ID, limits)
	for _, p := range []string{mediaURL, subURL} {
		if w := sent(t, th.s, away, "GET", p, "", nil, nil); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "away_from_home") {
			t.Errorf("home_only away GET %s = %d %s, want 403 away_from_home", p, w.Code, w.Body)
		}
		if w := sent(t, th.s, atHome, "GET", p, "", nil, nil); w.Code != http.StatusOK {
			t.Errorf("home_only home GET %s = %d %s, want 200", p, w.Code, w.Body)
		}
	}

	// 2. Crossing viewing_hours cuts off media & subtitle fetches immediately, even at home.
	now := th.clock.Now().UTC()
	limits = noLimits()
	limits.ViewingHours = &auth.ViewingHours{
		Timezone: "UTC",
		Windows:  []auth.ViewingWindow{{Days: []int{int(now.Weekday())}, StartMinute: 0, EndMinute: now.Hour()*60 + now.Minute() + 5}},
	}
	hold(t, th.s, th.owner.AccessToken, sam.ID, limits)
	if w := sent(t, th.s, atHome, "GET", mediaURL, "", nil, nil); w.Code != http.StatusOK {
		t.Fatalf("inside viewing hours GET %s = %d, want 200", mediaURL, w.Code)
	}
	th.clock.Add(6 * time.Minute)
	for _, p := range []string{mediaURL, subURL} {
		if w := sent(t, th.s, atHome, "GET", p, "", nil, nil); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "outside_viewing_hours") {
			t.Errorf("outside viewing hours GET %s = %d %s, want 403 outside_viewing_hours", p, w.Code, w.Body)
		}
	}
}
