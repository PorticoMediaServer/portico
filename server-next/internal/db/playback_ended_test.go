package db_test

import (
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// Wave 4 P1-3: A later finished/ended SaveProgress for the same PlayID whose
// play_history insert hits ON CONFLICT DO NOTHING must still clear any non-zero
// position_ms left on user_item_state without double-incrementing play_count.
func TestRepeatedEndedProgressClearsPositionWithoutDoubleCounting(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 120)
	v := l.all
	var movieLib db.Library
	for _, lib := range l.libs {
		if lib.Kind == db.LibraryMovies {
			movieLib = lib
			break
		}
	}
	movies := everything(t, l.d, v, db.ItemQuery{Library: movieLib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20})
	if len(movies) == 0 {
		t.Fatal("no movies in test library")
	}
	movie := movies[0]
	if movie.DurationMS <= 0 {
		t.Fatalf("movie %s has non-positive duration %d", movie.PublicID, movie.DurationMS)
	}
	device, err := db.DeviceForTest(l.d)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().Add(-30 * time.Second)
	playID := "play-ended-repeat-1"

	readState := func() db.State {
		t.Helper()
		it, err := l.d.Item(ctx, v, movie.PublicID)
		if err != nil {
			t.Fatal(err)
		}
		return it.State
	}

	// 1. First completion crosses threshold -> records play_history, sets played=1, clears position.
	if _, err := l.d.SaveProgress(ctx, db.User, []db.Progress{{
		Viewer: v, ItemID: movie.PublicID, DeviceID: device, PlayID: playID,
		PositionMS: movie.DurationMS * 96 / 100, At: base, WatchedMS: movie.DurationMS * 96 / 100,
	}}); err != nil {
		t.Fatal(err)
	}
	st1 := readState()
	if !st1.Watched || st1.PositionMS != 0 {
		t.Fatalf("after first completion: watched=%v pos=%d, want watched=true pos=0", st1.Watched, st1.PositionMS)
	}
	count1 := st1.PlayCount

	// 2. A mid-play / scrub-back progress sample re-introduces a non-zero resume position.
	mid := movie.DurationMS / 2
	if _, err := l.d.SaveProgress(ctx, db.User, []db.Progress{{
		Viewer: v, ItemID: movie.PublicID, DeviceID: device, PlayID: playID,
		PositionMS: mid, At: base.Add(5 * time.Second), WatchedMS: movie.DurationMS * 96 / 100,
	}}); err != nil {
		t.Fatal(err)
	}
	st2 := readState()
	if st2.PositionMS != mid {
		t.Fatalf("after scrub-back sample: pos=%d, want %d", st2.PositionMS, mid)
	}

	// 3. Final EOF / ended progress for the SAME PlayID hits play_history ON CONFLICT DO NOTHING,
	// yet MUST clear position_ms back to 0 without incrementing play_count a second time.
	if _, err := l.d.SaveProgress(ctx, db.User, []db.Progress{{
		Viewer: v, ItemID: movie.PublicID, DeviceID: device, PlayID: playID,
		PositionMS: movie.DurationMS, At: base.Add(10 * time.Second), WatchedMS: movie.DurationMS,
	}}); err != nil {
		t.Fatal(err)
	}
	st3 := readState()
	if !st3.Watched || st3.PositionMS != 0 {
		t.Fatalf("after repeat ended completion: watched=%v pos=%d, want watched=true pos=0", st3.Watched, st3.PositionMS)
	}
	if st3.PlayCount != count1 {
		t.Fatalf("play_count double-incremented: got %d want %d", st3.PlayCount, count1)
	}
}
