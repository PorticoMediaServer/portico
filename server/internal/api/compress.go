package api

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"github.com/klauspost/compress/zstd"
)

const compressMinBytes = 1024

var gzipWriterPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return w
	},
}

var zstdEncoderPool = sync.Pool{
	New: func() any {
		w, _ := zstd.NewWriter(
			nil,
			zstd.WithEncoderLevel(zstd.SpeedFastest),
			zstd.WithEncoderConcurrency(1),
			zstd.WithWindowSize(128<<10),
		)
		return w
	},
}

var jsonBufPool = sync.Pool{
	New: func() any {
		return new(bytes.Buffer)
	},
}

// addVary appends token to the Vary header if not already present (case-insensitively).
func addVary(h http.Header, token string) {
	for _, existing := range h.Values("Vary") {
		for _, part := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return
			}
		}
	}
	h.Add("Vary", token)
}

// negotiateEncoding picks "zstd" or "gzip" from Accept-Encoding per RFC 9110 §12.5.3,
// preferring zstd over gzip on equal quality weights. A q=0 weight disables a coding.
func negotiateEncoding(values []string) string {
	var (
		hasZstd, hasGzip, hasStar bool
		zstdQ, gzipQ, starQ       float64
	)
	for _, header := range values {
		for _, raw := range strings.Split(header, ",") {
			raw = strings.TrimSpace(raw)
			if raw == "" {
				continue
			}
			coding, rest, hasParams := strings.Cut(raw, ";")
			coding = strings.ToLower(strings.TrimSpace(coding))
			if coding == "" {
				continue
			}
			q := 1.0
			if hasParams {
				parsed, ok := parseQuality(rest)
				if !ok {
					continue
				}
				q = parsed
			}
			switch coding {
			case "zstd":
				if !hasZstd || (zstdQ != 0 && (q == 0 || q > zstdQ)) {
					zstdQ = q
				}
				hasZstd = true
			case "gzip", "x-gzip":
				if !hasGzip || (gzipQ != 0 && (q == 0 || q > gzipQ)) {
					gzipQ = q
				}
				hasGzip = true
			case "*":
				if !hasStar || (starQ != 0 && (q == 0 || q > starQ)) {
					starQ = q
				}
				hasStar = true
			}
		}
	}
	var effZstd, effGzip float64
	if hasZstd {
		effZstd = zstdQ
	}
	if hasGzip {
		effGzip = gzipQ
	} else if hasStar {
		effGzip = starQ
	}
	if effZstd > 0 && effZstd >= effGzip {
		return "zstd"
	}
	if effGzip > 0 {
		return "gzip"
	}
	return ""
}

func parseQuality(params string) (float64, bool) {
	q := 1.0
	for _, param := range strings.Split(params, ";") {
		k, v, ok := strings.Cut(param, "=")
		if !ok {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(k), "q") {
			continue
		}
		val, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || val < 0 || val > 1 {
			return 0, false
		}
		q = val
	}
	return q, true
}

// isCompressibleContentType reports whether ct is a JSON, text, or XML API response suitable
// for on-the-fly compression. Streaming (text/event-stream) and binary/already-compressed media
// types are always excluded.
func isCompressibleContentType(ct string) bool {
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	mediaType = strings.ToLower(mediaType)
	if mediaType == "text/event-stream" {
		return false
	}
	if strings.HasPrefix(mediaType, "text/") {
		return true
	}
	if mediaType == "application/json" || strings.HasSuffix(mediaType, "+json") {
		return true
	}
	if mediaType == "application/xml" || mediaType == "application/javascript" {
		return true
	}
	if strings.HasPrefix(mediaType, "application/") && strings.HasSuffix(mediaType, "+xml") {
		return true
	}
	return false
}

type compressState uint8

const (
	compressPending compressState = iota
	compressBypass
	compressActive
)

type compressResponseWriter struct {
	w           http.ResponseWriter
	encoding    string
	state       compressState
	wroteHeader bool
	status      int
	buf         []byte
	gz          *gzip.Writer
	zs          *zstd.Encoder
	writeErr    bool
}

func (s *Server) serveCompressed(w http.ResponseWriter, r *http.Request, next func(http.ResponseWriter, *http.Request)) {
	var encoding string
	if r.Method != http.MethodHead && r.Header.Get("Range") == "" {
		encoding = negotiateEncoding(r.Header.Values("Accept-Encoding"))
	}
	cw := &compressResponseWriter{w: w, encoding: encoding}
	defer cw.close()
	next(cw, r)
}

func (cw *compressResponseWriter) Header() http.Header {
	return cw.w.Header()
}

func (cw *compressResponseWriter) varyIfCompressible() {
	if isCompressibleContentType(cw.w.Header().Get("Content-Type")) {
		addVary(cw.w.Header(), "Accept-Encoding")
	}
}

func (cw *compressResponseWriter) WriteHeader(code int) {
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		cw.w.WriteHeader(code)
		return
	}
	if cw.wroteHeader {
		return
	}
	cw.wroteHeader = true
	cw.status = code
	if cw.encoding == "" || cw.shouldBypass(code) {
		cw.state = compressBypass
		cw.varyIfCompressible()
		cw.w.WriteHeader(code)
	}
}

func (cw *compressResponseWriter) shouldBypass(code int) bool {
	if code < 200 || code == http.StatusNoContent || code == http.StatusNotModified || code == http.StatusPartialContent {
		return true
	}
	h := cw.w.Header()
	if h.Get("Content-Encoding") != "" || h.Get("Content-Range") != "" {
		return true
	}
	if cl := h.Get("Content-Length"); cl != "" {
		if n, err := strconv.ParseInt(cl, 10, 64); err == nil && n >= 0 && n < compressMinBytes {
			return true
		}
	}
	if ct := h.Get("Content-Type"); ct != "" && !isCompressibleContentType(ct) {
		return true
	}
	return false
}

func (cw *compressResponseWriter) Write(p []byte) (int, error) {
	if !cw.wroteHeader {
		if cw.w.Header().Get("Content-Type") == "" && len(p) > 0 {
			cw.w.Header().Set("Content-Type", http.DetectContentType(p))
		}
		cw.WriteHeader(http.StatusOK)
	}
	switch cw.state {
	case compressBypass:
		return cw.w.Write(p)
	case compressActive:
		return cw.writeEncoded(p)
	default:
		if len(cw.buf)+len(p) < compressMinBytes {
			cw.buf = append(cw.buf, p...)
			return len(p), nil
		}
		if !isCompressibleContentType(cw.w.Header().Get("Content-Type")) {
			return cw.bypassAndWrite(p)
		}
		if err := cw.startCompression(); err != nil {
			cw.writeErr = true
			return 0, err
		}
		return cw.writeEncoded(p)
	}
}

func (cw *compressResponseWriter) bypassAndWrite(p []byte) (int, error) {
	cw.state = compressBypass
	cw.varyIfCompressible()
	cw.w.WriteHeader(cw.status)
	if len(cw.buf) > 0 {
		if _, err := cw.w.Write(cw.buf); err != nil {
			cw.buf = nil
			return 0, err
		}
		cw.buf = nil
	}
	return cw.w.Write(p)
}

func (cw *compressResponseWriter) startCompression() error {
	cw.state = compressActive
	h := cw.w.Header()
	h.Del("Content-Length")
	h.Set("Content-Encoding", cw.encoding)
	addVary(h, "Accept-Encoding")
	cw.w.WriteHeader(cw.status)
	switch cw.encoding {
	case "zstd":
		cw.zs = zstdEncoderPool.Get().(*zstd.Encoder)
		cw.zs.Reset(cw.w)
	default:
		cw.gz = gzipWriterPool.Get().(*gzip.Writer)
		cw.gz.Reset(cw.w)
	}
	if len(cw.buf) > 0 {
		buf := cw.buf
		cw.buf = nil
		_, err := cw.writeEncoded(buf)
		return err
	}
	return nil
}

func (cw *compressResponseWriter) writeEncoded(p []byte) (int, error) {
	var (
		n   int
		err error
	)
	if cw.zs != nil {
		n, err = cw.zs.Write(p)
	} else {
		n, err = cw.gz.Write(p)
	}
	if err != nil {
		cw.writeErr = true
	}
	return n, err
}

func (cw *compressResponseWriter) Flush() {
	switch cw.state {
	case compressPending:
		// An explicit Flush before reaching the threshold means the handler is streaming:
		// release buffered bytes uncompressed right away so callers never stall.
		cw.state = compressBypass
		if cw.wroteHeader {
			cw.varyIfCompressible()
			cw.w.WriteHeader(cw.status)
		}
		if len(cw.buf) > 0 {
			_, _ = cw.w.Write(cw.buf)
			cw.buf = nil
		}
	case compressActive:
		if cw.zs != nil {
			if err := cw.zs.Flush(); err != nil {
				cw.writeErr = true
			}
		} else if cw.gz != nil {
			if err := cw.gz.Flush(); err != nil {
				cw.writeErr = true
			}
		}
	}
	if f, ok := cw.w.(http.Flusher); ok {
		f.Flush()
	}
}

func (cw *compressResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := cw.w.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijack: %w", http.ErrNotSupported)
}

// Unwrap exposes the underlying http.ResponseWriter for http.ResponseController.
func (cw *compressResponseWriter) Unwrap() http.ResponseWriter {
	return cw.w
}

func (cw *compressResponseWriter) close() {
	switch cw.state {
	case compressPending:
		cw.state = compressBypass
		if cw.wroteHeader {
			cw.varyIfCompressible()
			cw.w.WriteHeader(cw.status)
		}
		if len(cw.buf) > 0 {
			_, _ = cw.w.Write(cw.buf)
			cw.buf = nil
		}
	case compressActive:
		if cw.zs != nil {
			err := cw.zs.Close()
			if err == nil && !cw.writeErr {
				cw.zs.Reset(io.Discard)
				zstdEncoderPool.Put(cw.zs)
			}
			cw.zs = nil
		}
		if cw.gz != nil {
			err := cw.gz.Close()
			if err == nil && !cw.writeErr {
				cw.gz.Reset(io.Discard)
				gzipWriterPool.Put(cw.gz)
			}
			cw.gz = nil
		}
	}
}

// maxPooledJSONBuf caps buffers returned to jsonBufPool so a single large reply never pins RAM.
const maxPooledJSONBuf = 256 << 10

func getJSONBuf() *bytes.Buffer {
	buf := jsonBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	return buf
}

func putJSONBuf(buf *bytes.Buffer) {
	if buf.Cap() <= maxPooledJSONBuf {
		buf.Reset()
		jsonBufPool.Put(buf)
	}
}

// weakETag computes a weak entity tag over semantic JSON bytes prior to transport encoding.
func weakETag(body []byte) string {
	sum := sha256.Sum256(body)
	return `W/"` + hex.EncodeToString(sum[:16]) + `"`
}

// matchIfNoneMatch evaluates RFC 9110 §13.1.2 If-None-Match weak comparison across one or more
// header values, handling "*", weak/strong tags, and comma-separated lists (including quoted commas).
func matchIfNoneMatch(values []string, current string) bool {
	targetOpaque, ok := etagOpaque(current)
	if !ok {
		return false
	}
	for _, header := range values {
		if matchIfNoneMatchValue(header, targetOpaque) {
			return true
		}
	}
	return false
}

func matchIfNoneMatchValue(s, targetOpaque string) bool {
	for {
		s = strings.TrimLeft(s, " \t,")
		if s == "" {
			return false
		}
		if s[0] == '*' {
			rest := strings.TrimLeft(s[1:], " \t")
			if rest == "" || rest[0] == ',' {
				return true
			}
			// Malformed token after '*'; skip to next comma.
			if idx := strings.IndexByte(rest, ','); idx >= 0 {
				s = rest[idx+1:]
				continue
			}
			return false
		}
		if strings.HasPrefix(s, "W/") {
			s = s[2:]
		}
		if len(s) == 0 || s[0] != '"' {
			if idx := strings.IndexByte(s, ','); idx >= 0 {
				s = s[idx+1:]
				continue
			}
			return false
		}
		end := strings.IndexByte(s[1:], '"')
		if end < 0 {
			return false
		}
		opaque := s[:end+2]
		if opaque == targetOpaque {
			return true
		}
		s = s[end+2:]
	}
}

func etagOpaque(tag string) (string, bool) {
	tag = strings.TrimSpace(tag)
	if strings.HasPrefix(tag, "W/") {
		tag = tag[2:]
	}
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return "", false
	}
	return tag, true
}
