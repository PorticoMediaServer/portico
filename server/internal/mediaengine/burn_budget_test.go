package mediaengine

import (
	"context"
	"testing"
	"time"
)

func TestALargerFileIsGivenLongerToGiveUpItsSubtitle(t *testing.T) {
	for size, want := range map[int64]time.Duration{
		4 << 30:   12 * time.Minute,
		60 << 30:  40 * time.Minute,
		500 << 30: time.Hour,
		0:         time.Hour,
	} {
		if got := burnExtractTimeout(size); got != want {
			t.Errorf("%d GiB: %v, want %v", size>>30, got, want)
		}
	}
}

// Waiting behind other readings takes nothing from a reading's own time.
func TestAReadingsTimeStartsWithItsTurn(t *testing.T) {
	var cache burnExtractCache
	hold := make(chan struct{})
	for n := range burnExtractMaxParallel {
		started := make(chan struct{})
		go cache.getOrExtract(context.Background(), context.Background(), burnExtractKey{fileID: int64(n + 1)}, func(context.Context) ([]byte, error) {
			close(started)
			<-hold
			return []byte("x"), nil
		})
		<-started
	}
	left := make(chan time.Duration, 1)
	go cache.getOrExtract(context.Background(), context.Background(), burnExtractKey{fileID: 9, size: 1}, func(ctx context.Context) ([]byte, error) {
		deadline, _ := ctx.Deadline()
		left <- time.Until(deadline)
		return []byte("x"), nil
	})
	time.Sleep(300 * time.Millisecond)
	close(hold)
	if got := <-left; got < burnExtractTimeout(1)-200*time.Millisecond {
		t.Fatalf("its turn came with %v left", got)
	}
}
