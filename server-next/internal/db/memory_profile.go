package db

import "github.com/PorticoMediaServer/portico/server-next/internal/hostlimits"

// memoryProfile sizes SQLite page caches, read pools and per-connection prepared
// statement caches to fit the host or container memory limit without starving Go
// heap, image decoding, reading or streaming on constrained devices.
type memoryProfile struct {
	writeCacheKiB      int
	readConns          int
	readCacheKiB       int
	searchReadConns    int
	searchCacheKiB     int
	guideReadConns     int
	guideWriteCacheKiB int
	guideReadCacheKiB  int
	keptStatements     int
}

func currentMemoryProfile() memoryProfile {
	return memoryProfileFor(hostlimits.EffectiveMemoryBytes())
}

func memoryProfileFor(effectiveBytes int64) memoryProfile {
	if effectiveBytes > 0 && effectiveBytes <= 768<<20 {
		return memoryProfile{
			writeCacheKiB:      16 << 10,
			readConns:          4,
			readCacheKiB:       4 << 10,
			searchReadConns:    2,
			searchCacheKiB:     4 << 10,
			guideReadConns:     2,
			guideWriteCacheKiB: 4 << 10,
			guideReadCacheKiB:  2 << 10,
			keptStatements:     120,
		}
	}
	if effectiveBytes > 0 && effectiveBytes < 2<<30 {
		return memoryProfile{
			writeCacheKiB:      32 << 10,
			readConns:          6,
			readCacheKiB:       8 << 10,
			searchReadConns:    3,
			searchCacheKiB:     6 << 10,
			guideReadConns:     3,
			guideWriteCacheKiB: 6 << 10,
			guideReadCacheKiB:  3 << 10,
			keptStatements:     250,
		}
	}
	return memoryProfile{
		writeCacheKiB:      writeCacheKiB,
		readConns:          8,
		readCacheKiB:       readCacheKiB,
		searchReadConns:    4,
		searchCacheKiB:     8 << 10,
		guideReadConns:     4,
		guideWriteCacheKiB: 8 << 10,
		guideReadCacheKiB:  4 << 10,
		keptStatements:     keptStatements,
	}
}
