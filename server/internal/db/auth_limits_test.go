package db

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// Guesses sent together have all passed the check made beforehand. Only the one that starts a
// wait may lengthen it: thirty at once are one block, not one doubled each time.
func TestGuessesSentTogetherAreOneBlock(t *testing.T) {
	ctx, now := context.Background(), time.Now()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	limit := Limit{Bucket: SourceBucket, Key: "203.0.113.9", Doubling: true, Shown: true,
		Delay: func(failures int) time.Duration {
			if failures < 5 {
				return 0
			}
			return 15 * time.Minute
		}}
	fail := func(times int, at time.Time) time.Duration {
		t.Helper()
		for range times {
			if err := d.RecordFailure(ctx, at, limit); err != nil {
				t.Fatal(err)
			}
		}
		wait, err := d.LimitWait(ctx, at, limit)
		if err != nil {
			t.Fatal(err)
		}
		return wait
	}
	if wait := fail(30, now); wait.Round(time.Second) != 15*time.Minute {
		t.Fatalf("thirty wrong guesses at once block for %v", wait)
	}
	later := now.Add(15*time.Minute + time.Second)
	if wait := fail(10, later); wait.Round(time.Second) != 30*time.Minute {
		t.Fatalf("the next block lasts %v, want twice the first", wait)
	}
}
