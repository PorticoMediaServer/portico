package jobs

import (
	"context"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// ending is how a job ended, kept in memory while it could not be written. A full disk often
// fails a job and the write that records it together, and a row left saying "running" for a
// job nobody runs would have every later request join work that never happens.
type ending struct {
	state   string // db.JobWaiting for a job paused by a server that is stopping
	problem string
}

// endingRetry is the wait before an ending that could not be written is tried again; it
// doubles each time, up to endingRetryMost.
const (
	endingRetry     = time.Second
	endingRetryMost = time.Minute
	// endingLast is how long a stopping server goes on trying.
	endingLast = 2 * time.Second
)

// end records how a job ended, now or as soon as it can be written. The caller holds opMu.
func (r *Runner) end(id int64, e ending) {
	err := r.writeEnding(r.ctx, id, e)
	if err == nil {
		return
	}
	r.log.Warn("how a job ended could not be saved yet", "error", err)
	r.keepEnding(id, e)
}

// keepEnding keeps an ending that could not be written, and has it tried again. The caller
// holds opMu.
func (r *Runner) keepEnding(id int64, e ending) {
	if r.endings == nil {
		r.endings = map[int64]ending{}
	}
	r.endings[id] = e
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.retrying {
		r.retrying = true
		r.began()
		go r.retryEndings()
	}
}

func (r *Runner) writeEnding(ctx context.Context, id int64, e ending) error {
	switch e.state {
	case db.JobWaiting:
		ctx, done := context.WithTimeout(context.WithoutCancel(ctx), endingLast)
		defer done()
		return r.db.PauseJob(ctx, id)
	case db.JobCancelled:
		return r.db.CancelJob(ctx, id)
	}
	return r.db.FinishJob(ctx, id, e.state, e.problem)
}

// saveEndings writes the endings still kept. The caller holds opMu.
func (r *Runner) saveEndings(ctx context.Context) error {
	for id, e := range r.endings {
		if err := r.writeEnding(ctx, id, e); err != nil {
			return err
		}
		delete(r.endings, id)
	}
	return nil
}

// retryEndings writes the endings kept, waiting longer each time, until all are written. It
// counts as a worker, so a stopping server gives it a last chance before the database closes.
func (r *Runner) retryEndings() {
	pause := endingRetry
	var last <-chan time.Time
	stopping := r.ctx.Done()
	for {
		select {
		case <-stopping:
			stopping, last, pause = nil, time.After(endingLast), 100*time.Millisecond
		case <-last:
			r.mu.Lock()
			r.retrying = false
			r.ended()
			r.mu.Unlock()
			return
		case <-time.After(pause):
			if last == nil {
				pause = min(2*pause, endingRetryMost)
			}
		}
		r.opMu.Lock()
		if r.saveEndings(r.ctx) == nil {
			r.mu.Lock()
			r.retrying = false
			r.ended()
			r.mu.Unlock()
			r.opMu.Unlock()
			return
		}
		r.opMu.Unlock()
	}
}

// owned reports whether a lane has a job, running it or with it in its queue.
func (r *Runner) owned(id int64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, l := range r.lanes {
		if l.current == id && !l.cancelled {
			return true
		}
		for _, queued := range l.queue {
			if queued.ID == id {
				return true
			}
		}
	}
	return false
}

// began and ended count the runner's goroutines, for Wait. The caller holds mu.
func (r *Runner) began() {
	if r.active == 0 {
		r.idle = make(chan struct{})
	}
	r.active++
}

func (r *Runner) ended() {
	r.active--
	if r.active == 0 && r.idle != nil {
		close(r.idle)
		r.idle = nil
	}
}
