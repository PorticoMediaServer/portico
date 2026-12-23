package relayproto

import (
	"sync"
	"sync/atomic"
)

// BufferBudget tracks and bounds total unread stream buffer bytes across one or more sessions.
type BufferBudget struct {
	limit int64
	used  atomic.Int64

	mu       sync.Mutex
	attached map[*Session]struct{} // open sessions drawing on this budget
}

func (b *BufferBudget) attach(s *Session) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.attached == nil {
		b.attached = make(map[*Session]struct{})
	}
	b.attached[s] = struct{}{}
}

func (b *BufferBudget) detach(s *Session) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.attached, s)
}

func (b *BufferBudget) sessions() []*Session {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]*Session, 0, len(b.attached))
	for s := range b.attached {
		out = append(out, s)
	}
	return out
}

// NewBufferBudget returns a BufferBudget enforcing limitBytes across all attached sessions.
// A non-positive limitBytes returns nil (unlimited).
func NewBufferBudget(limitBytes int64) *BufferBudget {
	if limitBytes <= 0 {
		return nil
	}
	return &BufferBudget{limit: limitBytes}
}

// Limit returns the budget's maximum byte capacity.
func (b *BufferBudget) Limit() int64 {
	if b == nil {
		return 0
	}
	return b.limit
}

// Used returns the currently reserved bytes across all sessions sharing this budget.
func (b *BufferBudget) Used() int64 {
	if b == nil {
		return 0
	}
	return b.used.Load()
}

// TryReserve atomically reserves n bytes if doing so stays within the budget limit.
func (b *BufferBudget) TryReserve(n int64) bool {
	if b == nil || n <= 0 {
		return true
	}
	for {
		cur := b.used.Load()
		if cur+n > b.limit {
			return false
		}
		if b.used.CompareAndSwap(cur, cur+n) {
			return true
		}
	}
}

// Release returns n previously reserved bytes back to the budget.
func (b *BufferBudget) Release(n int64) {
	if b == nil || n <= 0 {
		return
	}
	for {
		cur := b.used.Load()
		next := cur - n
		if next < 0 {
			next = 0
		}
		if b.used.CompareAndSwap(cur, next) {
			return
		}
	}
}

// Fixed-size buffer pools eliminate per-frame heap allocations without ever retaining
// oversized buffers or incurring interface boxing allocations on Put.
var (
	writeBufPool = sync.Pool{
		New: func() any { return new([FrameHeaderSize + MaxFramePayload]byte) },
	}
	ctrlWriteBufPool = sync.Pool{
		New: func() any { return new([FrameHeaderSize + MaxPingPayload]byte) },
	}
	largePayloadPool = sync.Pool{
		New: func() any { return new([MaxFramePayload]byte) },
	}
	smallPayloadPool = sync.Pool{
		New: func() any { return new([smallChunkSize]byte) },
	}
)

func getWriteBuf() *[FrameHeaderSize + MaxFramePayload]byte {
	return writeBufPool.Get().(*[FrameHeaderSize + MaxFramePayload]byte)
}

func putWriteBuf(b *[FrameHeaderSize + MaxFramePayload]byte) {
	writeBufPool.Put(b)
}

func getCtrlWriteBuf() *[FrameHeaderSize + MaxPingPayload]byte {
	return ctrlWriteBufPool.Get().(*[FrameHeaderSize + MaxPingPayload]byte)
}

func putCtrlWriteBuf(b *[FrameHeaderSize + MaxPingPayload]byte) {
	ctrlWriteBufPool.Put(b)
}

func getLargePayloadBuf() *[MaxFramePayload]byte {
	return largePayloadPool.Get().(*[MaxFramePayload]byte)
}

func putLargePayloadBuf(b *[MaxFramePayload]byte) {
	largePayloadPool.Put(b)
}

func getSmallPayloadBuf() *[smallChunkSize]byte {
	return smallPayloadPool.Get().(*[smallChunkSize]byte)
}

func putSmallPayloadBuf(b *[smallChunkSize]byte) {
	smallPayloadPool.Put(b)
}

type dataChunk struct {
	large *[MaxFramePayload]byte
	small *[smallChunkSize]byte
	off   int
	end   int
}

func (c *dataChunk) cap() int {
	if c.large != nil {
		return MaxFramePayload
	}
	if c.small != nil {
		return smallChunkSize
	}
	return 0
}

func (c *dataChunk) avail() int { return c.cap() - c.end }

func (c *dataChunk) bytes() []byte {
	if c.large != nil {
		return c.large[c.off:c.end]
	}
	if c.small != nil {
		return c.small[c.off:c.end]
	}
	return nil
}

func (c *dataChunk) appendBytes(p []byte) {
	if c.large != nil {
		copy(c.large[c.end:], p)
	} else {
		copy(c.small[c.end:], p)
	}
	c.end += len(p)
}

func (c *dataChunk) release() {
	if c.large != nil {
		putLargePayloadBuf(c.large)
		c.large = nil
	} else if c.small != nil {
		putSmallPayloadBuf(c.small)
		c.small = nil
	}
	c.off = 0
	c.end = 0
}

type chunkQueue struct {
	items []dataChunk
	head  int
	count int
}

func (q *chunkQueue) len() int { return q.count }

func (q *chunkQueue) front() *dataChunk {
	return &q.items[q.head]
}

func (q *chunkQueue) back() *dataChunk {
	return &q.items[(q.head+q.count-1)%len(q.items)]
}

func (q *chunkQueue) push(c dataChunk) {
	if q.count == len(q.items) {
		newCap := len(q.items) * 2
		if newCap == 0 {
			newCap = 8
		}
		grown := make([]dataChunk, newCap)
		if q.count > 0 {
			first := copy(grown, q.items[q.head:])
			copy(grown[first:], q.items[:q.head])
		}
		q.items = grown
		q.head = 0
	}
	q.items[(q.head+q.count)%len(q.items)] = c
	q.count++
}

func (q *chunkQueue) pop() dataChunk {
	c := q.items[q.head]
	q.items[q.head] = dataChunk{}
	q.head = (q.head + 1) % len(q.items)
	q.count--
	if q.count == 0 {
		q.head = 0
		if len(q.items) > 32 {
			q.items = nil
		}
	}
	return c
}
