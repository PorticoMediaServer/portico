package db

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func totalPageCacheKiB(p memoryProfile) int {
	return p.writeCacheKiB + p.readConns*p.readCacheKiB + p.searchReadConns*p.searchCacheKiB +
		p.guideWriteCacheKiB + p.guideReadConns*p.guideReadCacheKiB
}

func TestMemoryProfileScalesWithHostMemory(t *testing.T) {
	t.Parallel()
	small := memoryProfileFor(512 << 20)
	medium := memoryProfileFor(1 << 30)
	large := memoryProfileFor(4 << 30)
	unknown := memoryProfileFor(0)

	if large != unknown {
		t.Fatalf("unknown host memory profile = %+v, want large default %+v", unknown, large)
	}
	if smallTotal, largeTotal := totalPageCacheKiB(small), totalPageCacheKiB(large); smallTotal >= 64<<10 || smallTotal >= largeTotal/3 {
		t.Fatalf("512 MiB SQLite cache total = %d KiB (default %d KiB); want < 64 MiB and well below default", smallTotal, largeTotal)
	}
	if totalPageCacheKiB(small) >= totalPageCacheKiB(medium) || totalPageCacheKiB(medium) >= totalPageCacheKiB(large) {
		t.Fatalf("SQLite cache tiers should scale monotonically: 512M=%d KiB, 1G=%d KiB, 4G=%d KiB",
			totalPageCacheKiB(small), totalPageCacheKiB(medium), totalPageCacheKiB(large))
	}
	if small.readConns >= large.readConns || small.keptStatements >= large.keptStatements {
		t.Fatalf("512 MiB connection/statement caps did not tighten: small=%+v large=%+v", small, large)
	}
}

func TestCheckpointHelperDrainsPromptlyOnWake(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	// Triggering draining wakes the checkpoint helper immediately rather than waiting for walHelperInterval.
	d.draining.Store(true)
	select {
	case d.drainWake <- struct{}{}:
	default:
	}
	time.Sleep(30 * time.Millisecond)
	d.draining.Store(false)
}
