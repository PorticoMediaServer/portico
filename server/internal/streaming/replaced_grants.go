package streaming

import (
	"container/list"
	"errors"
	"time"
)

const (
	replacedGrantTTL = 2 * time.Minute
	replacedGrantCap = 512
)

// ErrGrantReplaced answers a media request for a grant superseded by a newer generation
// of the same session. Clients reload the session instead of treating it as a decode fault.
var ErrGrantReplaced = errors.New("This stream has been replaced. Reload the session.")

// GrantReplacedError carries the session and replacement generation for a superseded grant.
type GrantReplacedError struct {
	SessionID     string
	NewGeneration int
}

func (e *GrantReplacedError) Error() string { return ErrGrantReplaced.Error() }

func (e *GrantReplacedError) Is(target error) bool { return target == ErrGrantReplaced }

type replacedGrant struct {
	grant         string
	sessionID     string
	newGeneration int
	replacedAt    time.Time
}

// replacedGrantCache is a bounded 2-minute LRU mapping superseded grants to their replacement.
// Guarded by HLS.mu.
type replacedGrantCache struct {
	order *list.List
	byKey map[string]*list.Element
}

func (c *replacedGrantCache) init() {
	if c.order == nil {
		c.order = list.New()
		c.byKey = map[string]*list.Element{}
	}
}

func (c *replacedGrantCache) prune(now time.Time) {
	if c.order == nil {
		return
	}
	for elem := c.order.Back(); elem != nil; {
		prev := elem.Prev()
		entry := elem.Value.(replacedGrant)
		if now.Sub(entry.replacedAt) > replacedGrantTTL {
			c.order.Remove(elem)
			delete(c.byKey, entry.grant)
		} else {
			break
		}
		elem = prev
	}
}

func (c *replacedGrantCache) record(grant, sessionID string, newGeneration int, now time.Time) {
	if grant == "" {
		return
	}
	c.init()
	c.prune(now)
	entry := replacedGrant{
		grant:         grant,
		sessionID:     sessionID,
		newGeneration: newGeneration,
		replacedAt:    now,
	}
	if elem, ok := c.byKey[grant]; ok {
		elem.Value = entry
		c.order.MoveToFront(elem)
		return
	}
	for c.order.Len() >= replacedGrantCap {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		old := oldest.Value.(replacedGrant)
		c.order.Remove(oldest)
		delete(c.byKey, old.grant)
	}
	c.byKey[grant] = c.order.PushFront(entry)
}

func (c *replacedGrantCache) lookup(grant string, now time.Time) (replacedGrant, bool) {
	if c.order == nil {
		return replacedGrant{}, false
	}
	elem, ok := c.byKey[grant]
	if !ok {
		return replacedGrant{}, false
	}
	entry := elem.Value.(replacedGrant)
	if now.Sub(entry.replacedAt) > replacedGrantTTL {
		c.order.Remove(elem)
		delete(c.byKey, grant)
		return replacedGrant{}, false
	}
	c.order.MoveToFront(elem)
	return entry, true
}
