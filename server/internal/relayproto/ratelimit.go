package relayproto

import (
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"
)

// ErrQuotaExceeded is returned when a stream transfer exceeds its allowed byte quota.
var ErrQuotaExceeded = errors.New("relayproto: monthly byte quota exceeded")

// RateLimiter is a bursty token-bucket byte rate limiter driven by a bits-per-second ceiling.
// A zero or negative bitrate disables pacing (unlimited).
type RateLimiter struct {
	bps        int64
	bytesPerNs float64
	burst      float64

	mu     sync.Mutex
	tokens float64
	last   time.Time
}

// NewRateLimiter creates a token-bucket limiter for maxBitrateBps bits per second.
// When burstBytes <= 0, a 0.5-second burst clamped between 32 KiB and 512 KiB is used
// so TLS handshakes and HLS media segments transfer smoothly without artificial stalls.
func NewRateLimiter(maxBitrateBps int64, burstBytes int64) *RateLimiter {
	if maxBitrateBps <= 0 {
		return &RateLimiter{}
	}
	bytesPerSec := float64(maxBitrateBps) / 8.0
	if bytesPerSec < 1 {
		bytesPerSec = 1
	}
	burst := float64(burstBytes)
	if burst <= 0 {
		burst = bytesPerSec * 0.5
		if burst < 32*1024 {
			burst = 32 * 1024
		}
		if burst > 512*1024 {
			burst = 512 * 1024
		}
	}
	return &RateLimiter{
		bps:        maxBitrateBps,
		bytesPerNs: bytesPerSec / float64(time.Second),
		burst:      burst,
		tokens:     burst,
		last:       time.Now(),
	}
}

// MaxBitrateBps returns the configured ceiling in bits per second (0 = unlimited).
func (r *RateLimiter) MaxBitrateBps() int64 {
	if r == nil {
		return 0
	}
	return r.bps
}

// BurstBytes returns the bucket capacity in bytes (0 when unlimited).
func (r *RateLimiter) BurstBytes() int {
	if r == nil || r.bps <= 0 {
		return 0
	}
	return int(r.burst)
}

// Wait blocks until n bytes are permitted by the token bucket or ctx is cancelled.
func (r *RateLimiter) Wait(ctx context.Context, n int) error {
	if r == nil || r.bps <= 0 || n <= 0 {
		return nil
	}
	remaining := float64(n)
	for remaining > 0 {
		take := remaining
		if take > r.burst {
			take = r.burst
		}
		wait := r.reserve(take)
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
		remaining -= take
	}
	return nil
}

func (r *RateLimiter) reserve(n float64) time.Duration {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	if elapsed := now.Sub(r.last); elapsed > 0 {
		r.tokens += float64(elapsed) * r.bytesPerNs
		if r.tokens > r.burst {
			r.tokens = r.burst
		}
		r.last = now
	}
	r.tokens -= n
	if r.tokens >= 0 {
		return 0
	}
	deficit := -r.tokens
	return time.Duration(deficit / r.bytesPerNs)
}

// Meter tracks transferred bytes atomically and optionally enforces a quota callback.
type Meter struct {
	total   atomic.Int64
	onBytes func(delta int64) error
}

// NewMeter returns an atomic byte counter with an optional hook invoked on every increment.
// Returning an error from onBytes (such as ErrQuotaExceeded) aborts the wrapped Reader/Writer.
func NewMeter(onBytes func(delta int64) error) *Meter {
	return &Meter{onBytes: onBytes}
}

// Add records n transferred bytes and invokes the meter hook if configured.
func (m *Meter) Add(n int64) error {
	if m == nil || n <= 0 {
		return nil
	}
	m.total.Add(n)
	if m.onBytes != nil {
		return m.onBytes(n)
	}
	return nil
}

// Bytes returns the total bytes recorded by this meter.
func (m *Meter) Bytes() int64 {
	if m == nil {
		return 0
	}
	return m.total.Load()
}

// LimitedReader wraps r with optional token-bucket pacing and atomic byte metering.
type LimitedReader struct {
	R       io.Reader
	Ctx     context.Context
	Limiter *RateLimiter
	Meter   *Meter
}

func (lr *LimitedReader) Read(p []byte) (int, error) {
	if lr.Limiter != nil && lr.Limiter.bps > 0 {
		maxChunk := min(int(lr.Limiter.burst), 32*1024)
		if maxChunk > 0 && len(p) > maxChunk {
			p = p[:maxChunk]
		}
	}
	n, err := lr.R.Read(p)
	if n > 0 {
		if mErr := lr.Meter.Add(int64(n)); mErr != nil {
			return n, mErr
		}
		ctx := lr.Ctx
		if ctx == nil {
			ctx = context.Background()
		}
		if wErr := lr.Limiter.Wait(ctx, n); wErr != nil {
			return n, wErr
		}
	}
	return n, err
}

// LimitedWriter wraps w with optional token-bucket pacing and atomic byte metering.
type LimitedWriter struct {
	W       io.Writer
	Ctx     context.Context
	Limiter *RateLimiter
	Meter   *Meter
}

func (lw *LimitedWriter) Write(p []byte) (int, error) {
	ctx := lw.Ctx
	if ctx == nil {
		ctx = context.Background()
	}
	chunkSize := len(p)
	if lw.Limiter != nil && lw.Limiter.bps > 0 {
		maxChunk := min(int(lw.Limiter.burst), 32*1024)
		if maxChunk > 0 && chunkSize > maxChunk {
			chunkSize = maxChunk
		}
	}
	written := 0
	for written < len(p) {
		end := min(written+chunkSize, len(p))
		chunk := p[written:end]
		if err := lw.Limiter.Wait(ctx, len(chunk)); err != nil {
			return written, err
		}
		n, err := lw.W.Write(chunk)
		if n > 0 {
			written += n
			if mErr := lw.Meter.Add(int64(n)); mErr != nil {
				return written, mErr
			}
		}
		if err != nil {
			return written, err
		}
	}
	return written, nil
}
