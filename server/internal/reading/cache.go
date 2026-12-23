package reading

import (
	"container/list"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// lruCache is a bounded least-recently-used map. Callers hold their own lock.
type lruCache[K comparable, V any] struct {
	capacity int
	order    *list.List
	items    map[K]*list.Element
	onEvict  func(K, V)
}

type lruEntry[K comparable, V any] struct {
	key   K
	value V
}

func newLRU[K comparable, V any](capacity int, onEvict func(K, V)) *lruCache[K, V] {
	return &lruCache[K, V]{
		capacity: max(1, capacity),
		order:    list.New(),
		items:    make(map[K]*list.Element, capacity),
		onEvict:  onEvict,
	}
}

func (c *lruCache[K, V]) get(key K) (V, bool) {
	if elem, ok := c.items[key]; ok {
		c.order.MoveToFront(elem)
		return elem.Value.(*lruEntry[K, V]).value, true
	}
	var zero V
	return zero, false
}

func (c *lruCache[K, V]) put(key K, value V) {
	if elem, ok := c.items[key]; ok {
		c.order.MoveToFront(elem)
		elem.Value.(*lruEntry[K, V]).value = value
		return
	}
	elem := c.order.PushFront(&lruEntry[K, V]{key: key, value: value})
	c.items[key] = elem
	for c.order.Len() > c.capacity {
		oldest := c.order.Back()
		c.removeElement(oldest)
	}
}

func (c *lruCache[K, V]) delete(key K) {
	if elem, ok := c.items[key]; ok {
		c.removeElement(elem)
	}
}

func (c *lruCache[K, V]) len() int {
	return c.order.Len()
}

func (c *lruCache[K, V]) removeElement(elem *list.Element) {
	if elem == nil {
		return
	}
	c.order.Remove(elem)
	entry := elem.Value.(*lruEntry[K, V])
	delete(c.items, entry.key)
	if c.onEvict != nil {
		c.onEvict(entry.key, entry.value)
	}
}

// classicCBZCache unpacks a CBR or CB7 into a temporary stored CBZ once per (fileID, fingerprint)
// and serves subsequent opens and page turns directly from that zip without copying the source
// archive or forking worker subprocesses on every page.
const (
	defaultClassicMaxEntries = 8
	defaultClassicMaxBytes   = 2 << 30 // 2 GiB bounded disk footprint
	// classicFolder and classicPrefix name the unpacked comics, beside the download copies.
	classicFolder = "classic-cache"
	classicPrefix = "comic-"
	// classicBuildLimit is how long unpacking one comic may take.
	classicBuildLimit = 90 * time.Second
)

type classicCBZEntry struct {
	key     string
	path    string
	size    int64
	refs    int
	evicted bool
}

type classicBuild struct {
	done  chan struct{}
	entry *classicCBZEntry
	err   error
}

type classicCBZCache struct {
	mu         sync.Mutex
	maxEntries int
	maxBytes   int64
	totalBytes int64
	order      *list.List
	items      map[string]*list.Element
	inflight   map[string]*classicBuild
	tempDir    string
	// emptied is done once the folder holds nothing from an earlier run of the server.
	emptied sync.Once
	// convert is comicCopy by default; tests may wrap it to count invocations.
	convert func(ctx context.Context, f *bookFile, format string, out *os.File) error
}

func newClassicCBZCache(maxEntries int, maxBytes int64) *classicCBZCache {
	if maxEntries <= 0 {
		maxEntries = defaultClassicMaxEntries
	}
	if maxBytes <= 0 {
		maxBytes = defaultClassicMaxBytes
	}
	return &classicCBZCache{
		maxEntries: maxEntries,
		maxBytes:   maxBytes,
		order:      list.New(),
		items:      map[string]*list.Element{},
		inflight:   map[string]*classicBuild{},
		convert: func(ctx context.Context, f *bookFile, format string, out *os.File) error {
			return comicCopy(ctx, f, format, out)
		},
	}
}

func (c *classicCBZCache) dir(copies string) (string, error) {
	if copies != "" {
		dir := filepath.Join(copies, classicFolder)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", err
		}
		c.empty(copies)
		return dir, nil
	}
	c.mu.Lock()
	dir := c.tempDir
	c.mu.Unlock()
	if dir != "" {
		if _, err := os.Stat(dir); err == nil {
			return dir, nil
		}
	}
	created, err := os.MkdirTemp("", "portico-classic-*")
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	if c.tempDir == "" {
		c.tempDir = created
		dir = created
	} else {
		dir = c.tempDir
		os.RemoveAll(created)
	}
	c.mu.Unlock()
	return dir, nil
}

// empty removes, once, the comics an earlier run of the server unpacked. Which comic each one
// is was known only to that run, so nothing would ever use them or count them again.
func (c *classicCBZCache) empty(copies string) {
	c.emptied.Do(func() {
		dir := filepath.Join(copies, classicFolder)
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), classicPrefix) && !e.IsDir() {
				os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	})
}

// open returns a zip *archive backed by a cached temporary CBZ for key. source opens the comic,
// and is asked only when it must be unpacked. Everyone who wants the same comic meanwhile waits
// for the one unpacking, which therefore does not end with the request that began it.
func (c *classicCBZCache) open(ctx context.Context, copies, key string, source func(context.Context) (*bookFile, error), format string) (*archive, error) {
	for {
		c.mu.Lock()
		if elem, ok := c.items[key]; ok {
			c.order.MoveToFront(elem)
			entry := elem.Value.(*classicCBZEntry)
			entry.refs++
			c.mu.Unlock()
			a, err := c.openEntry(entry)
			if err == nil {
				return a, nil
			}
			// Cached file disappeared or was corrupted on disk: evict and rebuild once.
			c.release(entry, true)
			continue
		}
		if build, ok := c.inflight[key]; ok {
			c.mu.Unlock()
			select {
			case <-build.done:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if build.err != nil {
				return nil, build.err
			}
			// Loop to re-acquire from cache with refcount.
			continue
		}
		build := &classicBuild{done: make(chan struct{})}
		c.inflight[key] = build
		c.mu.Unlock()

		entry, err := c.build(ctx, copies, key, source, format)

		c.mu.Lock()
		delete(c.inflight, key)
		build.entry, build.err = entry, err
		if err == nil {
			entry.refs = 1
			elem := c.order.PushFront(entry)
			c.items[key] = elem
			c.totalBytes += entry.size
			c.evictLocked(entry)
		}
		close(build.done)
		c.mu.Unlock()

		if err != nil {
			return nil, err
		}
		a, openErr := c.openEntry(entry)
		if openErr != nil {
			c.release(entry, true)
			return nil, openErr
		}
		return a, nil
	}
}

func (c *classicCBZCache) build(ctx context.Context, copies, key string, source func(context.Context) (*bookFile, error), format string) (*classicCBZEntry, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), classicBuildLimit)
	defer cancel()
	f, err := source(ctx)
	if err != nil {
		return nil, err
	}
	defer f.close()
	entry, err := c.buildEntry(ctx, copies, key, f, format)
	return entry, f.explain(err)
}

func (c *classicCBZCache) buildEntry(ctx context.Context, copies, key string, f *bookFile, format string) (*classicCBZEntry, error) {
	if !comicFormat(format) {
		return nil, ErrFormatLater
	}
	if f.size <= 0 || f.size > maxArchiveSize {
		return nil, errDamaged
	}
	dir, err := c.dir(copies)
	if err != nil {
		return nil, errDamaged
	}
	tmp, err := os.CreateTemp(dir, classicPrefix+"*.cbz")
	if err != nil {
		return nil, errDamaged
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			tmp.Close()
			os.Remove(tmpPath)
		}
	}()
	if err := c.convert(ctx, f, format, tmp); err != nil {
		return nil, err
	}
	info, err := tmp.Stat()
	if err != nil || info.Size() <= 0 {
		return nil, errDamaged
	}
	if err := tmp.Close(); err != nil {
		return nil, errDamaged
	}
	ok = true
	return &classicCBZEntry{key: key, path: tmpPath, size: info.Size()}, nil
}

func (c *classicCBZCache) openEntry(entry *classicCBZEntry) (*archive, error) {
	file, err := os.Open(entry.path)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	a, err := openArchive(file, info.Size())
	if err != nil {
		file.Close()
		return nil, err
	}
	prevClose := a.close
	var once sync.Once
	a.close = func() {
		once.Do(func() {
			if prevClose != nil {
				prevClose()
			}
			file.Close()
			c.release(entry, false)
		})
	}
	return a, nil
}

func (c *classicCBZCache) release(entry *classicCBZEntry, drop bool) {
	var removePath string
	c.mu.Lock()
	if drop {
		if elem, ok := c.items[entry.key]; ok && elem.Value.(*classicCBZEntry) == entry {
			c.order.Remove(elem)
			delete(c.items, entry.key)
			c.totalBytes -= entry.size
		}
		entry.evicted = true
	}
	if entry.refs > 0 {
		entry.refs--
	}
	if entry.evicted && entry.refs == 0 {
		removePath = entry.path
	}
	c.mu.Unlock()
	if removePath != "" {
		os.Remove(removePath)
	}
}

func (c *classicCBZCache) evictLocked(keep *classicCBZEntry) {
	var toRemove []string
	for (c.order.Len() > c.maxEntries || c.totalBytes > c.maxBytes) && c.order.Len() > 1 {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		entry := oldest.Value.(*classicCBZEntry)
		if entry == keep {
			break
		}
		c.order.Remove(oldest)
		delete(c.items, entry.key)
		c.totalBytes -= entry.size
		entry.evicted = true
		if entry.refs == 0 {
			toRemove = append(toRemove, entry.path)
		}
	}
	if len(toRemove) > 0 {
		for _, p := range toRemove {
			os.Remove(p)
		}
	}
}
