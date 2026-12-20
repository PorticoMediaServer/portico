package api

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

func TestGenerationFencedFailurePatchAndDeviceDemotionsAPI(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	token := th.owner.AccessToken

	// Publish a capability document so docRevision is populated.
	capDoc := json.RawMessage(`{"version":2,"client":{"family":"androidtv"},"engines":{"native":{"video":[{"codec":"hevc"},{"codec":"h264"}],"audio":[{"codec":"aac"},{"codec":"eac3"}]}}}`)
	if code := status(t, th.s, "PUT", "/v1/devices/current/capabilities", token, capDoc); code != http.StatusNoContent {
		t.Fatalf("PUT capabilities: %d", code)
	}

	session := th.play(token, th.film)
	path := "/v1/playback/sessions/" + session.ID

	// Generation 1 failure moves to generation 2 (repackaged).
	var gen2 PlaybackSession
	if w := call(t, th.s, "PATCH", path, token, PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 1},
	}, &gen2); w.Code != 200 || gen2.Presentation.Generation != 2 || gen2.Presentation.Route != "repackaged" {
		t.Fatalf("gen1 failure: status=%d gen=%d route=%s", w.Code, gen2.Presentation.Generation, gen2.Presentation.Route)
	}

	// Stale duplicate failure for Generation 1 is ignored: stays on gen 2 repackaged.
	var stale PlaybackSession
	if w := call(t, th.s, "PATCH", path, token, PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 1},
	}, &stale); w.Code != 200 || stale.Presentation.Generation != 2 || stale.Presentation.Route != "repackaged" {
		t.Fatalf("stale gen1 failure should be ignored: status=%d gen=%d route=%s", w.Code, stale.Presentation.Generation, stale.Presentation.Route)
	}

	// Seed 2 distinct file HEVC decode_error strikes under the current capability revision
	// and verify GET/DELETE /v1/devices/current/playback-failures diagnostics & reset (D1).
	running := th.s.playback.All()[0]
	docRev := playback.CapabilityRevision(capDoc)
	ctx := context.Background()
	item1, err := th.s.db.PlaybackItem(ctx, running.Viewer(), th.film)
	if err != nil {
		t.Fatal(err)
	}
	item2, err := th.s.db.PlaybackItem(ctx, running.Viewer(), th.eps[0])
	if err != nil {
		t.Fatal(err)
	}
	now := th.clock.Now()
	for _, fid := range []int64{item1.Versions[0].FileID, item2.Versions[0].FileID} {
		if err := th.s.db.RecordRouteFailure(ctx, running.Device.ID, fid, db.RouteFailure{
			Player: "native", Route: "original", Strategy: "original",
			VideoCodec: "hevc", DocRevision: docRev, Cause: "decode_error", Code: "decode_error",
			FailedAt: now, ExpiresAt: now.Add(7 * 24 * time.Hour),
		}); err != nil {
			t.Fatal(err)
		}
	}

	var diag DevicePlaybackFailures
	if w := call(t, th.s, "GET", "/v1/devices/current/playback-failures", token, nil, &diag); w.Code != 200 {
		t.Fatalf("GET playback-failures: %d", w.Code)
	}
	if diag.DocRevision != docRev || len(diag.CodecDemotions) != 1 || diag.CodecDemotions[0].Codec != "hevc" || diag.CodecDemotions[0].Strikes != 2 {
		t.Fatalf("unexpected diagnostics: %+v", diag)
	}

	// DELETE resets device playback failures & demotions cleanly.
	if code := status(t, th.s, "DELETE", "/v1/devices/current/playback-failures", token, nil); code != http.StatusNoContent {
		t.Fatalf("DELETE playback-failures: %d", code)
	}
	var after DevicePlaybackFailures
	if w := call(t, th.s, "GET", "/v1/devices/current/playback-failures", token, nil, &after); w.Code != 200 {
		t.Fatalf("GET playback-failures after reset: %d", w.Code)
	}
	if len(after.CodecDemotions) != 0 {
		t.Fatalf("expected 0 demotions after reset, got %+v", after.CodecDemotions)
	}
}
