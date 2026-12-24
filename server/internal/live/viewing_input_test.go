package live

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAViewingWaitsForItsBufferAndThenReadsTheHeldBeginning(t *testing.T) {
	for _, test := range []struct {
		name    string
		bounded bool
	}{{"requested span", false}, {"byte bound", true}} {
		t.Run(test.name, func(t *testing.T) {
			base := time.Unix(2000000000, 0)
			var seconds atomic.Int64
			checked := make(chan struct{}, 1)
			tuning := Tuning{Buffer: 8 * time.Second}
			tuners := &Tuners{now: func() time.Time {
				select {
				case checked <- struct{}{}:
				default:
				}
				return base.Add(time.Duration(seconds.Load()) * time.Second)
			}, tuning: func() Tuning { return tuning }}
			path := filepath.Join(t.TempDir(), "held.ts")
			if err := os.WriteFile(path, []byte("held channel"), 0600); err != nil {
				t.Fatal(err)
			}
			in := &Input{t: tuners, started: base, segments: []segment{{path: path, start: base, size: 12}}}
			in.changed = sync.NewCond(&in.mu)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			output := &firstBytes{want: 12, done: cancel}
			done := make(chan error, 1)
			go func() { done <- (ViewingInput{Input: in}).ReadFrom(ctx, time.Time{}, output, nil) }()
			select {
			case <-checked:
			case <-time.After(time.Second):
				t.Fatal("the viewing did not inspect its buffer")
			}
			in.mu.Lock()
			if output.Len() != 0 {
				in.mu.Unlock()
				t.Fatal("the viewing read before its buffer was ready")
			}
			if test.bounded {
				seconds.Store(4)
				in.segments[0].start = base.Add(time.Second)
			} else {
				seconds.Store(8)
			}
			in.changed.Broadcast()
			in.mu.Unlock()
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Fatal("the ready buffer did not start")
			}
			if output.String() != "held channel" {
				t.Fatalf("the held beginning was lost: %q", output.String())
			}
		})
	}
}

// A segment begun before the floor holds the end of what the viewer may not see, so a reading
// waits for the first one begun after it, and no moment asked for reaches back past that.
func TestAViewingNeverReadsASegmentBegunBeforeItsFloor(t *testing.T) {
	base := time.Unix(2000000000, 0)
	tuners := &Tuners{now: func() time.Time { return base.Add(20 * time.Second) }, tuning: func() Tuning { return Tuning{Buffer: 8 * time.Second} }}
	dir := t.TempDir()
	held := func(name string, start time.Duration) segment {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		return segment{path: path, start: base.Add(start), size: int64(len(name))}
	}
	in := &Input{t: tuners, started: base.Add(-6 * time.Second), segments: []segment{held("before", -6*time.Second), held("across", -2*time.Second)}}
	in.changed = sync.NewCond(&in.mu)
	viewing := ViewingInput{Input: in, Floor: base}
	if at, ok := viewing.Earliest(); ok {
		t.Fatalf("a segment begun at %v was offered", at.Sub(base))
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	type reading struct {
		out   string
		began time.Time
	}
	asked := []time.Time{{}, base.Add(-time.Hour), base, base.Add(time.Second)}
	readings := make(chan reading, len(asked))
	for _, at := range asked {
		go func() {
			ctx, cancel := context.WithCancel(ctx)
			defer cancel()
			out := &firstBytes{want: len("after"), done: cancel}
			var began time.Time
			viewing.ReadFrom(ctx, at, out, func(at time.Time) { began = at })
			readings <- reading{out.String(), began}
		}()
	}
	in.mu.Lock()
	in.segments = append(in.segments, held("after", 2*time.Second))
	in.changed.Broadcast()
	in.mu.Unlock()
	for range asked {
		if got := <-readings; got.out != "after" || !got.began.Equal(base.Add(2*time.Second)) {
			t.Errorf("a reading began %v from the floor with %q", got.began.Sub(base), got.out)
		}
	}
	// A channel that stops before beginning another segment ends the wait.
	in.mu.Lock()
	in.segments, in.stopped = in.segments[:2], context.Canceled
	in.mu.Unlock()
	if err := viewing.ReadFrom(ctx, time.Time{}, &firstBytes{want: 1, done: cancel}, nil); err != context.Canceled {
		t.Errorf("a stopped channel answered %v", err)
	}
}
