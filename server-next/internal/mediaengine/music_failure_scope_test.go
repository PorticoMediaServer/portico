package mediaengine

import (
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func TestHasMusicFailureIgnoresVideoDemotionsAndOtherEngines(t *testing.T) {
	// A device-wide HEVC video demotion must NOT disable musicPlan for FLAC songs!
	videoOnly := []db.RouteFailure{{
		Player:     streaming.EngineNative,
		VideoCodec: "hevc",
		Cause:      "decode_error",
		Code:       "decode_error",
		DeviceWide: true,
	}}
	if hasMusicFailure(videoOnly, "flac") {
		t.Fatal("device-wide video codec demotion should not disable musicPlan")
	}

	// A failure on mpv must not disable native musicPlan.
	mpvOnly := []db.RouteFailure{{
		Player:     streaming.EngineMPV,
		AudioCodec: "flac",
		Cause:      "audio_decode_error",
		Code:       "audio_decode_error",
	}}
	if hasMusicFailure(mpvOnly, "flac") {
		t.Fatal("mpv failure should not disable native musicPlan")
	}

	// A device-wide audio demotion on an unrelated audio codec (eac3) does not disable FLAC musicPlan.
	otherAudio := []db.RouteFailure{{
		Player:     streaming.EngineNative,
		AudioCodec: "eac3",
		Cause:      "audio_decode_error",
		Code:       "audio_decode_error",
		DeviceWide: true,
	}}
	if hasMusicFailure(otherAudio, "flac") {
		t.Fatal("eac3 device-wide demotion should not disable flac musicPlan")
	}

	// A device-wide audio demotion matching the song's codec DOES disable musicPlan.
	matchingAudio := []db.RouteFailure{{
		Player:     streaming.EngineNative,
		AudioCodec: "flac",
		Cause:      "audio_decode_error",
		Code:       "audio_decode_error",
		DeviceWide: true,
	}}
	if !hasMusicFailure(matchingAudio, "flac") {
		t.Fatal("matching flac device-wide demotion should disable musicPlan")
	}

	// A per-file failure on native DOES disable musicPlan for this file.
	perFile := []db.RouteFailure{{
		Player:   streaming.EngineNative,
		Route:    "original",
		Strategy: "original",
		Cause:    "decode_error",
		Code:     "decode_error",
	}}
	if !hasMusicFailure(perFile, "flac") {
		t.Fatal("per-file native failure should disable musicPlan")
	}
}
