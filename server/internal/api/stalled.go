package api

import (
	"io"
	"net/http"
	"time"
)

// The server has no limit on how long a reply takes: a film, a download and the change feed
// all last as long as they last. What it limits is a client that has stopped. One that takes
// nothing of what it is being sent, or sends nothing of the body it announced, is let go
// after a while; without that, a phone that lost its network or a program that never reads
// holds a connection, its goroutine and often an open file for as long as it likes. The time
// starts again with every piece that gets through, so a slow client is never cut off.
var (
	// stalledAfter is how long a client may take over one piece.
	stalledAfter = time.Minute
	// pausedAfter is the same for something being played. A player that is paused with its
	// buffer full reads nothing until it goes on. Cut off, it asks again from where it was,
	// so this only has to be longer than an ordinary pause.
	pausedAfter = 15 * time.Minute
)

const (
	// sentPiece is how much is written under one time limit: small enough that a client which
	// is merely slow gets it in time.
	sentPiece = 64 << 10
	// sentFilePiece is the same for a file the system copies to the connection by itself.
	sentFilePiece = 256 << 10
)

// stallWriter limits how long the client may take over each piece of a reply.
type stallWriter struct {
	http.ResponseWriter
	control *http.ResponseController
	patient time.Duration
	// clears says the limit has to be taken away after each piece: over HTTP/2 it ends the
	// reply when it passes, although nothing was waiting to be sent.
	clears bool
	// off is set for a connection that takes no limits, and for a handler that sets its own.
	off bool
	set time.Time
}

// limitStalls gives a request and its reply their limits. done is called when the handler has
// returned: what is still held back to be sent has a limit too.
func limitStalls(w http.ResponseWriter, r *http.Request) (limited *stallWriter, done func()) {
	limited = &stallWriter{ResponseWriter: w, control: http.NewResponseController(w), patient: stalledAfter, clears: r.ProtoMajor >= 2}
	limited.off = limited.control.SetWriteDeadline(time.Time{}) != nil
	var body *stallBody
	if r.Body != nil && r.Body != http.NoBody && !limited.off {
		body = &stallBody{ReadCloser: r.Body, control: limited.control}
		r.Body = body
	}
	return limited, func() {
		if limited.off {
			return
		}
		// A handler that refused the request may have left its body unread, and the server
		// reads what is left before it answers: the answer has its own time after that.
		now := time.Now()
		rest := now
		if body != nil && !body.stopped {
			rest = now.Add(stalledAfter)
			_ = limited.control.SetReadDeadline(rest)
		}
		_ = limited.control.SetWriteDeadline(rest.Add(limited.patient))
	}
}

// allowPauses gives a reply that is played the longer limit of a player that may be paused.
func allowPauses(w http.ResponseWriter) {
	for w != nil {
		if limited, ok := w.(*stallWriter); ok {
			limited.patient = pausedAfter
			return
		}
		inner, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return
		}
		w = inner.Unwrap()
	}
}

func (w *stallWriter) begin() {
	// Over HTTP/1 the limit stays until the next piece moves it on, so many small pieces need
	// not each set it.
	if now := time.Now(); !w.off && now.Sub(w.set) >= w.patient/60 {
		w.set = now
		_ = w.control.SetWriteDeadline(now.Add(w.patient))
	}
}

func (w *stallWriter) end() {
	if w.clears && !w.off {
		w.set = time.Time{}
		_ = w.control.SetWriteDeadline(time.Time{})
	}
}

func (w *stallWriter) Write(p []byte) (int, error) {
	defer w.end()
	written := 0
	for {
		piece := p[written:min(len(p), written+sentPiece)]
		w.begin()
		n, err := w.ResponseWriter.Write(piece)
		written += n
		if err != nil || written >= len(p) {
			return written, err
		}
	}
}

// Flush passes a flush through, for a reply that is sent as it is made.
func (w *stallWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		w.begin()
		f.Flush()
		w.end()
	}
}

// ReadFrom keeps the file copy the system makes without passing through this process's memory.
func (w *stallWriter) ReadFrom(src io.Reader) (int64, error) {
	to, ok := w.ResponseWriter.(io.ReaderFrom)
	if !ok {
		return io.Copy(struct{ io.Writer }{w}, src)
	}
	defer w.end()
	// The system copies from a file, or from one that is limited once, but not twice.
	left := int64(-1)
	if limited, ok := src.(*io.LimitedReader); ok {
		src, left = limited.R, limited.N
		defer func() { limited.N = left }()
	}
	var written int64
	for left != 0 {
		piece := int64(sentFilePiece)
		if left > 0 {
			piece = min(piece, left)
		}
		w.begin()
		n, err := to.ReadFrom(&io.LimitedReader{R: src, N: piece})
		written += n
		if left > 0 {
			left -= n
		}
		if err != nil || n < piece {
			return written, err
		}
	}
	return written, nil
}

// SetWriteDeadline is for a handler that knows better: its own limit stands.
func (w *stallWriter) SetWriteDeadline(limit time.Time) error {
	w.off = true
	return w.control.SetWriteDeadline(limit)
}

// Unwrap lets http.ResponseController reach the connection beneath.
func (w *stallWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// stallBody limits how long the client may take over each piece of a request's body. The
// limit is there only while the server waits for one, so it never ends a request whose body
// has been read. Once a client has let it pass, it stays passed.
type stallBody struct {
	io.ReadCloser
	control *http.ResponseController
	stopped bool
}

func (b *stallBody) Read(p []byte) (int, error) {
	_ = b.control.SetReadDeadline(time.Now().Add(stalledAfter))
	n, err := b.ReadCloser.Read(p)
	if b.stopped = err != nil && err != io.EOF; !b.stopped {
		_ = b.control.SetReadDeadline(time.Time{})
	}
	return n, err
}
