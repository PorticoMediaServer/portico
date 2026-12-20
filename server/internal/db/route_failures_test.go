package db

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func seedRouteFailureFixture(t *testing.T) (*DB, int64, int64, []int64, string, time.Time) {
	t.Helper()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	state, err := d.CreateOwner(ctx, NewOwner{
		Username:     "owner",
		PasswordHash: "hash",
		ProfileName:  "Main",
		Now:          now,
		Session: NewSession{
			RefreshHash: "refresh-1",
			ExpiresAt:   now.Add(24 * time.Hour),
			AtHome:      true,
			Device:      DeviceInfo{InstallationID: strings.Repeat("d", 32), Name: "Fire Stick", Platform: "androidtv"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	dev, err := d.SessionDevice(ctx, state.ID)
	if err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		t.Fatal(err)
	}
	age := 12
	_, err = d.Import(ctx, ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []ImportDir{{}},
		Files: []ImportFile{
			{FileRef: FileRef{Name: "f1.mkv"}, Role: FileMedia, Size: 1 << 20, Container: "matroska", DurationMS: 60_000},
			{FileRef: FileRef{Name: "f2.mkv"}, Role: FileMedia, Size: 1 << 20, Container: "matroska", DurationMS: 60_000},
			{FileRef: FileRef{Name: "f3.mkv"}, Role: FileMedia, Size: 1 << 20, Container: "matroska", DurationMS: 60_000},
		},
		Items: []ImportItem{
			{Kind: KindMovie, Keys: []ItemKey{{Kind: KeyFile, Key: "f1"}}, Title: "One", RatingAge: &age, Versions: []ImportVersion{{Parts: []ImportPart{{File: FileRef{Name: "f1.mkv"}}}}}},
			{Kind: KindMovie, Keys: []ItemKey{{Kind: KeyFile, Key: "f2"}}, Title: "Two", RatingAge: &age, Versions: []ImportVersion{{Parts: []ImportPart{{File: FileRef{Name: "f2.mkv"}}}}}},
			{Kind: KindMovie, Keys: []ItemKey{{Kind: KeyFile, Key: "f3"}}, Title: "Three", RatingAge: &age, Versions: []ImportVersion{{Parts: []ImportPart{{File: FileRef{Name: "f3.mkv"}}}}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, state.UserID)
	if err != nil {
		t.Fatal(err)
	}
	viewer := Viewer{UserID: state.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, ItemQuery{Library: lib.PublicID, Kinds: []ItemKind{KindMovie}, Sort: SortTitle})
	if err != nil || len(page.Items) != 3 {
		t.Fatalf("items: %+v %v", page.Items, err)
	}
	var fileIDs []int64
	for _, it := range page.Items {
		pi, err := d.PlaybackItem(ctx, viewer, it.PublicID)
		if err != nil {
			t.Fatal(err)
		}
		fileIDs = append(fileIDs, pi.Versions[0].FileID)
	}
	return d, state.UserID, dev.ID, fileIDs, dev.PublicID, now
}

func TestRouteFailuresTwoStrikeDeviceWideDemotionAndRevisionInvalidation(t *testing.T) {
	ctx := context.Background()
	d, userID, deviceID, files, devicePubID, now := seedRouteFailureFixture(t)
	exp := now.Add(7 * 24 * time.Hour)

	// 1st strike on HEVC (file 1, rev1): per-file only, NOT device-wide yet.
	if err := d.RecordRouteFailure(ctx, deviceID, files[0], RouteFailure{
		Player: "native", Route: "original", Strategy: "original",
		VideoCodec: "hevc", AudioCodec: "eac3", Container: "matroska",
		DocRevision: "rev1", Cause: "decode_error", Code: "decode_error",
		FailedAt: now, ExpiresAt: exp,
	}); err != nil {
		t.Fatal(err)
	}
	f3, _, err := d.RouteFailureLookupForRevision(ctx, deviceID, files[2], "rev1", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(f3) != 0 {
		t.Fatalf("1 strike should not promote device-wide, got %+v", f3)
	}

	// Recording a second failure on the SAME file must NOT count as a second distinct file strike.
	if err := d.RecordRouteFailure(ctx, deviceID, files[0], RouteFailure{
		Player: "native", Route: "repackaged", Strategy: "repackaged",
		VideoCodec: "hevc", AudioCodec: "eac3", Container: "fmp4_hls",
		DocRevision: "rev1", Cause: "decode_error", Code: "decode_error",
		FailedAt: now, ExpiresAt: exp,
	}); err != nil {
		t.Fatal(err)
	}
	f3, _, err = d.RouteFailureLookupForRevision(ctx, deviceID, files[2], "rev1", now)
	if err != nil || len(f3) != 0 {
		t.Fatalf("same-file failures must not count as 2 distinct files: %+v %v", f3, err)
	}

	// 2nd strike on HEVC on a distinct file (file 2, rev1): promotes HEVC device-wide!
	if err := d.RecordRouteFailure(ctx, deviceID, files[1], RouteFailure{
		Player: "native", Route: "original", Strategy: "original",
		VideoCodec: "hevc", AudioCodec: "aac", Container: "matroska",
		DocRevision: "rev1", Cause: "decode_error", Code: "decode_error",
		FailedAt: now, ExpiresAt: exp,
	}); err != nil {
		t.Fatal(err)
	}
	f3, _, err = d.RouteFailureLookupForRevision(ctx, deviceID, files[2], "rev1", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(f3) != 1 || !f3[0].DeviceWide || f3[0].VideoCodec != "hevc" || f3[0].Strikes != 2 || f3[0].Player != "native" {
		t.Fatalf("expected 2-strike device-wide HEVC demotion on file 3, got %+v", f3)
	}

	// 2 distinct files failing audio_decode_error on eac3 promotes eac3 device-wide too.
	for _, fid := range []int64{files[0], files[1]} {
		if err := d.RecordRouteFailure(ctx, deviceID, fid, RouteFailure{
			Player: "native", Route: "original", Strategy: "original",
			VideoCodec: "h264", AudioCodec: "eac3", Container: "matroska", AudioTrackID: "2",
			DocRevision: "rev1", Cause: "audio_decode_error", Code: "audio_decode_error",
			FailedAt: now, ExpiresAt: exp,
		}); err != nil {
			t.Fatal(err)
		}
	}
	demotions, err := d.DeviceCodecDemotionsForUser(ctx, userID, devicePubID, "rev1", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(demotions) != 2 {
		t.Fatalf("expected 2 device-wide demotions (eac3 audio + hevc video), got %+v", demotions)
	}

	// Changing capability doc revision immediately invalidates BOTH per-file and device-wide failures!
	f1Rev2, _, err := d.RouteFailureLookupForRevision(ctx, deviceID, files[0], "rev2", now)
	if err != nil || len(f1Rev2) != 0 {
		t.Fatalf("new doc revision should clear stale per-file & device-wide failures, got %+v %v", f1Rev2, err)
	}
	demRev2, err := d.DeviceCodecDemotions(ctx, deviceID, "rev2", now)
	if err != nil || len(demRev2) != 0 {
		t.Fatalf("new doc revision should clear device-wide demotions, got %+v %v", demRev2, err)
	}

	// Expiry after 7 days clears demotions automatically.
	demExpired, err := d.DeviceCodecDemotions(ctx, deviceID, "rev1", now.Add(7*24*time.Hour+time.Minute))
	if err != nil || len(demExpired) != 0 {
		t.Fatalf("expired demotions should not be returned: %+v %v", demExpired, err)
	}

	// ClearDeviceRouteFailures resets all failure memory and demotions for the device.
	if err := d.ClearDeviceRouteFailures(ctx, userID, devicePubID); err != nil {
		t.Fatal(err)
	}
	demCleared, err := d.DeviceCodecDemotions(ctx, deviceID, "rev1", now)
	if err != nil || len(demCleared) != 0 {
		t.Fatalf("cleared device should have no demotions: %+v %v", demCleared, err)
	}
	f1Cleared, _, err := d.RouteFailureLookupForRevision(ctx, deviceID, files[0], "rev1", now)
	if err != nil || len(f1Cleared) != 0 {
		t.Fatalf("cleared device should have no per-file failures: %+v %v", f1Cleared, err)
	}
}

func TestRouteFailuresDoNotPromoteBaselineCodecsOrCollidePerTrack(t *testing.T) {
	ctx := context.Background()
	d, _, deviceID, files, _, now := seedRouteFailureFixture(t)
	exp := now.Add(7 * 24 * time.Hour)

	// Two distinct files failing h264 or aac must NOT promote h264/aac device-wide.
	for _, fid := range []int64{files[0], files[1]} {
		if err := d.RecordRouteFailure(ctx, deviceID, fid, RouteFailure{
			Player: "native", Route: "original", Strategy: "original",
			VideoCodec: "h264", AudioCodec: "aac", DocRevision: "rev1",
			Cause: "decode_error", Code: "decode_error", FailedAt: now, ExpiresAt: exp,
		}); err != nil {
			t.Fatal(err)
		}
		if err := d.RecordRouteFailure(ctx, deviceID, fid, RouteFailure{
			Player: "native", Route: "original", Strategy: "original",
			VideoCodec: "h264", AudioCodec: "aac", AudioTrackID: "1", DocRevision: "rev1",
			Cause: "audio_decode_error", Code: "audio_decode_error", FailedAt: now, ExpiresAt: exp,
		}); err != nil {
			t.Fatal(err)
		}
	}
	demotions, err := d.DeviceCodecDemotions(ctx, deviceID, "rev1", now)
	if err != nil || len(demotions) != 0 {
		t.Fatalf("h264 and aac must not be demoted device-wide, got %+v %v", demotions, err)
	}

	// Two distinct audio tracks on the same file do not overwrite each other.
	if err := d.RecordRouteFailure(ctx, deviceID, files[2], RouteFailure{
		Player: "native", Route: "original", Strategy: "original",
		AudioCodec: "eac3", AudioTrackID: "2", DocRevision: "rev1",
		Cause: "audio_decode_error", Code: "audio_decode_error", FailedAt: now, ExpiresAt: exp,
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.RecordRouteFailure(ctx, deviceID, files[2], RouteFailure{
		Player: "native", Route: "original", Strategy: "original",
		AudioCodec: "dts", AudioTrackID: "3", DocRevision: "rev1",
		Cause: "audio_decode_error", Code: "audio_decode_error", FailedAt: now, ExpiresAt: exp,
	}); err != nil {
		t.Fatal(err)
	}
	rows, _, err := d.RouteFailureLookupForRevision(ctx, deviceID, files[2], "rev1", now)
	if err != nil || len(rows) != 2 {
		t.Fatalf("expected 2 distinct track failures on file 3, got %+v %v", rows, err)
	}
}

func TestRouteFailuresTransientDecoderTimeoutsNeverTriggerDeviceWideCodecBan(t *testing.T) {
	ctx := context.Background()
	d, _, deviceID, files, _, now := seedRouteFailureFixture(t)
	exp := now.Add(7 * 24 * time.Hour)

	// Two distinct files recording transient hardware decoder startup timeouts must NOT
	// promote HEVC to a device-wide codec demotion.
	for i, detail := range []string{
		"media3 4001 ERROR_CODE_DECODER_INIT_FAILED / DecoderInitializationException [transient_decoder_timeout]",
		"android.media.MediaCodec$CodecException: previous call to start exceeded timeout in state 5/STARTING",
	} {
		if err := d.RecordRouteFailure(ctx, deviceID, files[i], RouteFailure{
			Player: "native", Route: "original", Strategy: "original",
			VideoCodec: "hevc", AudioCodec: "aac", Container: "matroska",
			DocRevision: "rev1", Cause: "decode_error", Code: "decode_error",
			Detail: detail, FailedAt: now, ExpiresAt: exp,
		}); err != nil {
			t.Fatal(err)
		}
	}

	demotions, err := d.DeviceCodecDemotions(ctx, deviceID, "rev1", now)
	if err != nil || len(demotions) != 0 {
		t.Fatalf("transient decoder timeout failures must not trigger device-wide demotion, got %+v %v", demotions, err)
	}
	f3, _, err := d.RouteFailureLookupForRevision(ctx, deviceID, files[2], "rev1", now)
	if err != nil || len(f3) != 0 {
		t.Fatalf("future HEVC file must not inherit device-wide ban from transient timeouts, got %+v %v", f3, err)
	}
}
