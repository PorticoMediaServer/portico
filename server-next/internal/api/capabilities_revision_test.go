package api

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

func TestPutCapabilitiesReturnsCapabilityRevisionHeaderAndAcceptsUnknownEnums(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	token := th.owner.AccessToken

	capDoc := json.RawMessage(`{
		"version": 2,
		"client": {"family": "androidtv"},
		"display": {"dynamicRanges": ["sdr", "hdr_future"]},
		"engines": {
			"native": {
				"name": "exoplayer",
				"evidence": "probed",
				"video": [{"codec": "h264", "bitDepths": [8], "chromaSubsampling": ["4:2:0", "4:1:1"]}],
				"audio": [{"codec": "aac", "maxChannels": 2, "variants": ["ac3", "future_variant"]}],
				"transports": [
					{"transport": "direct", "containers": ["mp4"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "future_transport", "containers": ["fmp4"], "video": ["h264"], "audio": ["aac"]}
				],
				"subtitleRendering": ["text", "future_sub"]
			}
		}
	}`)
	w := call(t, th.s, "PUT", "/v1/devices/current/capabilities", token, capDoc, nil)
	if w.Code != http.StatusNoContent {
		t.Fatalf("PUT capabilities status = %d, want 204 (%s)", w.Code, w.Body.String())
	}
	wantRev := playback.CapabilityRevision(capDoc)
	if wantRev == "" {
		t.Fatal("expected non-empty CapabilityRevision")
	}
	if gotRev := w.Header().Get("X-Capability-Revision"); gotRev != wantRev {
		t.Fatalf("X-Capability-Revision = %q, want %q", gotRev, wantRev)
	}
}
