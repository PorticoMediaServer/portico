package api

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// F-06: public TV code endpoints enforce per-IP rate limits, cap global pending rows, and
// prune expired TV codes promptly instead of retaining them for 24 hours.
func TestTVCodesRateLimitPendingCapAndPromptPrune(t *testing.T) {
	t.Run("per_ip_start_and_collect_rate_limits", func(t *testing.T) {
		s := newTestServer(t)
		onMainProfile(t, s)
		now := time.Now().UTC()
		s.setClock(func() time.Time { return now })

		var last CodeStarted
		for i := range tvCodeStartRate {
			r := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(i + 1)})
			r.RemoteAddr = "198.51.100.10:5000"
			w := serve(s, r)
			if w.Code != http.StatusOK {
				t.Fatalf("start %d answered %d: %s", i+1, w.Code, w.Body)
			}
			jsonInto(w, &last)
		}
		// Next start from the same IP is rate limited with 429 + Retry-After.
		r := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(99)})
		r.RemoteAddr = "198.51.100.10:5000"
		w := serve(s, r)
		if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
			t.Fatalf("start over limit answered %d (Retry-After=%q): %s", w.Code, w.Header().Get("Retry-After"), w.Body)
		}

		// A different IP is unaffected by the first IP's bucket.
		other := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(100)})
		other.RemoteAddr = "198.51.100.11:5000"
		if w := serve(s, other); w.Code != http.StatusOK {
			t.Fatalf("start from different IP answered %d: %s", w.Code, w.Body)
		}

		// Advancing clock refills the first IP's start bucket.
		now = now.Add(time.Minute)
		refilled := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(101)})
		refilled.RemoteAddr = "198.51.100.10:5000"
		if w := serve(s, refilled); w.Code != http.StatusOK {
			t.Fatalf("start after refill answered %d: %s", w.Code, w.Body)
		}

		// Per-IP collect rate limit kicks in after tvCodeCollectRate polls.
		for i := range tvCodeCollectRate {
			req := newRequest("POST", "/v1/auth/codes/"+last.Code+"/redeem", "", CodeCollect{DeviceSecret: last.DeviceSecret})
			req.RemoteAddr = "198.51.100.12:5000"
			if w := serve(s, req); w.Code != http.StatusOK {
				t.Fatalf("collect %d answered %d: %s", i+1, w.Code, w.Body)
			}
		}
		over := newRequest("POST", "/v1/auth/codes/"+last.Code+"/redeem", "", CodeCollect{DeviceSecret: last.DeviceSecret})
		over.RemoteAddr = "198.51.100.12:5000"
		if w := serve(s, over); w.Code != http.StatusTooManyRequests {
			t.Fatalf("collect over limit answered %d: %s", w.Code, w.Body)
		}
	})

	t.Run("global_pending_cap_and_prompt_prune", func(t *testing.T) {
		origCap := db.MaxPendingTVCodes
		db.MaxPendingTVCodes = 5
		t.Cleanup(func() { db.MaxPendingTVCodes = origCap })

		s := newTestServer(t)
		onMainProfile(t, s)
		now := time.Now().UTC()
		s.setClock(func() time.Time { return now })

		for i := range 5 {
			r := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(i + 1)})
			r.RemoteAddr = fmt.Sprintf("198.51.100.%d:5000", 20+i)
			if w := serve(s, r); w.Code != http.StatusOK {
				t.Fatalf("start %d answered %d: %s", i+1, w.Code, w.Body)
			}
		}

		// 6th pending code from yet another IP is rejected with 429 due to global pending ceiling.
		capped := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(50)})
		capped.RemoteAddr = "198.51.100.50:5000"
		if w := serve(s, capped); w.Code != http.StatusTooManyRequests {
			t.Fatalf("start past pending cap answered %d: %s", w.Code, w.Body)
		}

		// Advancing just past tvCodeLife (10m+1s, well under 24h) prunes expired rows immediately
		// so new TV sign-ins succeed again.
		now = now.Add(tvCodeLife + time.Second)
		pruned := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: device(51)})
		pruned.RemoteAddr = "198.51.100.51:5000"
		if w := serve(s, pruned); w.Code != http.StatusOK {
			t.Fatalf("start after tvCodeLife expiry answered %d: %s", w.Code, w.Body)
		}
	})
}
