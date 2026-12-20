package mediaengine

import (
	"container/list"
	"context"
	"sync"
	"time"
)

const (
	burnCacheMaxEntries    = 16
	burnCacheMaxBytes      = 64 << 20
	burnExtractMaxParallel = 2
)

var burnExtractTimeout = 10 * time.Minute

// burnExtractKey uniquely identifies an embedded picture subtitle track inside one file revision.
type burnExtractKey struct {
	fileID     int64
	size       int64
	modifiedNS int64
	trackIndex int
	path       string // populated only when fileID == 0
}

type burnExtractEntry struct {
	key  burnExtractKey
	data []byte
}

type burnExtractJob struct {
	done chan struct{}
	data []byte
	err  error
}

// burnExtractCache decouples embedded picture-subtitle extraction from any single caller
// context so retries attach to the in-flight extraction or hit the warm cache instead of
// restarting a full-file read from byte 0.
type burnExtractCache struct {
	mu       sync.Mutex
	order    *list.List
	byKey    map[burnExtractKey]*list.Element
	bytes    int64
	inflight map[burnExtractKey]*burnExtractJob
	sem      chan struct{}
}

func (c *burnExtractCache) initLocked() {
	if c.order == nil {
		c.order = list.New()
		c.byKey = map[burnExtractKey]*list.Element{}
		c.inflight = map[burnExtractKey]*burnExtractJob{}
		c.sem = make(chan struct{}, burnExtractMaxParallel)
	}
}

func (c *burnExtractCache) getOrExtract(
	ctx context.Context,
	parentCtx context.Context,
	key burnExtractKey,
	extract func(context.Context) ([]byte, error),
) ([]byte, error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	c.mu.Lock()
	c.initLocked()
	if elem, ok := c.byKey[key]; ok {
		c.order.MoveToFront(elem)
		data := elem.Value.(burnExtractEntry).data
		c.mu.Unlock()
		return data, nil
	}
	job := c.inflight[key]
	if job == nil {
		job = &burnExtractJob{done: make(chan struct{})}
		c.inflight[key] = job
		go c.runJob(parentCtx, key, job, extract)
	}
	c.mu.Unlock()

	select {
	case <-job.done:
		return job.data, job.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *burnExtractCache) runJob(
	parentCtx context.Context,
	key burnExtractKey,
	job *burnExtractJob,
	extract func(context.Context) ([]byte, error),
) {
	jobCtx, cancel := context.WithTimeout(parentCtx, burnExtractTimeout)
	defer cancel()
	var (
		data []byte
		err  error
	)
	select {
	case c.sem <- struct{}{}:
		defer func() { <-c.sem }()
		data, err = extract(jobCtx)
	case <-jobCtx.Done():
		err = jobCtx.Err()
	}

	c.mu.Lock()
	job.data, job.err = data, err
	delete(c.inflight, key)
	if err == nil && len(data) > 0 && int64(len(data)) <= burnCacheMaxBytes {
		c.putLocked(key, data)
	}
	close(job.done)
	c.mu.Unlock()
}

func (c *burnExtractCache) putLocked(key burnExtractKey, data []byte) {
	if elem, ok := c.byKey[key]; ok {
		old := elem.Value.(burnExtractEntry)
		c.bytes -= int64(len(old.data))
		elem.Value = burnExtractEntry{key: key, data: data}
		c.bytes += int64(len(data))
		c.order.MoveToFront(elem)
	} else {
		c.byKey[key] = c.order.PushFront(burnExtractEntry{key: key, data: data})
		c.bytes += int64(len(data))
	}
	for c.order.Len() > burnCacheMaxEntries || (c.order.Len() > 1 && c.bytes > burnCacheMaxBytes) {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		entry := oldest.Value.(burnExtractEntry)
		c.order.Remove(oldest)
		delete(c.byKey, entry.key)
		c.bytes -= int64(len(entry.data))
	}
}
