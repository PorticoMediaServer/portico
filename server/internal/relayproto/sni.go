package relayproto

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"time"
)

const (
	tlsRecordTypeHandshake  = 0x16
	tlsHandshakeClientHello = 0x01
	tlsExtServerName        = 0x0000
	tlsSNIHostName          = 0x00
	maxClientHelloBytes     = 16 * 1024
)

var (
	ErrNotTLSClientHello = errors.New("relayproto: connection does not start with a TLS ClientHello")
	ErrNoSNI             = errors.New("relayproto: TLS ClientHello has no SNI hostname")
	ErrClientHelloTooBig = errors.New("relayproto: TLS ClientHello exceeds maximum size")
)

// PeekClientHelloSNI reads the initial TLS ClientHello record(s) from conn without
// terminating TLS, extracts the lowercase SNI hostname, and returns a net.Conn that
// replays every peeked byte verbatim before continuing to read from conn.
func PeekClientHelloSNI(conn net.Conn, timeout time.Duration) (string, net.Conn, error) {
	if timeout > 0 {
		_ = conn.SetReadDeadline(time.Now().Add(timeout))
		defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	}
	sni, peeked, err := PeekSNI(conn)
	if err != nil {
		return "", nil, err
	}
	return sni, ReplayConn(conn, peeked), nil
}

// PeekSNI reads a TLS ClientHello from r and returns the extracted lowercase SNI
// hostname alongside the exact raw bytes read from r so they can be replayed.
func PeekSNI(r io.Reader) (string, []byte, error) {
	var raw bytes.Buffer
	var handshake bytes.Buffer
	expectedHandshakeLen := -1

	for {
		var recHdr [5]byte
		if _, err := io.ReadFull(r, recHdr[:]); err != nil {
			return "", raw.Bytes(), err
		}
		if recHdr[0] != tlsRecordTypeHandshake || recHdr[1] != 0x03 {
			return "", raw.Bytes(), ErrNotTLSClientHello
		}
		recLen := int(binary.BigEndian.Uint16(recHdr[3:5]))
		if recLen == 0 || raw.Len()+5+recLen > maxClientHelloBytes {
			return "", raw.Bytes(), ErrClientHelloTooBig
		}
		raw.Write(recHdr[:])
		payload := make([]byte, recLen)
		if _, err := io.ReadFull(r, payload); err != nil {
			return "", raw.Bytes(), err
		}
		raw.Write(payload)
		handshake.Write(payload)

		if expectedHandshakeLen < 0 && handshake.Len() >= 4 {
			b := handshake.Bytes()
			if b[0] != tlsHandshakeClientHello {
				return "", raw.Bytes(), ErrNotTLSClientHello
			}
			expectedHandshakeLen = int(b[1])<<16 | int(b[2])<<8 | int(b[3])
			if expectedHandshakeLen <= 0 || expectedHandshakeLen > maxClientHelloBytes {
				return "", raw.Bytes(), ErrClientHelloTooBig
			}
		}
		if expectedHandshakeLen >= 0 && handshake.Len() >= 4+expectedHandshakeLen {
			body := handshake.Bytes()[4 : 4+expectedHandshakeLen]
			sni, err := parseClientHelloSNI(body)
			if err != nil {
				return "", raw.Bytes(), err
			}
			return sni, raw.Bytes(), nil
		}
	}
}

func parseClientHelloSNI(b []byte) (string, error) {
	// ClientVersion (2) + Random (32)
	if len(b) < 34 {
		return "", ErrNotTLSClientHello
	}
	i := 34
	// SessionID (1-byte length + bytes)
	if i >= len(b) {
		return "", ErrNotTLSClientHello
	}
	sessLen := int(b[i])
	i += 1 + sessLen
	if i+2 > len(b) {
		return "", ErrNotTLSClientHello
	}
	// CipherSuites (2-byte length + bytes)
	csLen := int(binary.BigEndian.Uint16(b[i : i+2]))
	i += 2 + csLen
	if i >= len(b) {
		return "", ErrNotTLSClientHello
	}
	// CompressionMethods (1-byte length + bytes)
	compLen := int(b[i])
	i += 1 + compLen
	if i == len(b) {
		return "", ErrNoSNI
	}
	if i+2 > len(b) {
		return "", ErrNotTLSClientHello
	}
	// Extensions (2-byte length)
	extTotal := int(binary.BigEndian.Uint16(b[i : i+2]))
	i += 2
	if i+extTotal > len(b) {
		return "", ErrNotTLSClientHello
	}
	extEnd := i + extTotal
	for i+4 <= extEnd {
		extType := binary.BigEndian.Uint16(b[i : i+2])
		extLen := int(binary.BigEndian.Uint16(b[i+2 : i+4]))
		i += 4
		if i+extLen > extEnd {
			return "", ErrNotTLSClientHello
		}
		if extType == tlsExtServerName {
			return parseSNIExtension(b[i : i+extLen])
		}
		i += extLen
	}
	return "", ErrNoSNI
}

func parseSNIExtension(b []byte) (string, error) {
	if len(b) < 2 {
		return "", ErrNoSNI
	}
	listLen := int(binary.BigEndian.Uint16(b[0:2]))
	if 2+listLen > len(b) {
		return "", ErrNotTLSClientHello
	}
	i := 2
	end := 2 + listLen
	for i+3 <= end {
		nameType := b[i]
		nameLen := int(binary.BigEndian.Uint16(b[i+1 : i+3]))
		i += 3
		if i+nameLen > end {
			return "", ErrNotTLSClientHello
		}
		if nameType == tlsSNIHostName {
			host := strings.ToLower(strings.TrimSuffix(string(b[i:i+nameLen]), "."))
			if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n\x00/:@") {
				return "", ErrNoSNI
			}
			return host, nil
		}
		i += nameLen
	}
	return "", ErrNoSNI
}

// ReplayConn wraps conn so reads return prefix bytes first before reading from conn.
func ReplayConn(conn net.Conn, prefix []byte) net.Conn {
	if len(prefix) == 0 {
		return conn
	}
	cp := make([]byte, len(prefix))
	copy(cp, prefix)
	return &replayConn{Conn: conn, buf: cp}
}

type replayConn struct {
	net.Conn
	buf []byte
}

func (c *replayConn) Read(p []byte) (int, error) {
	if len(c.buf) > 0 {
		n := copy(p, c.buf)
		c.buf = c.buf[n:]
		if len(c.buf) == 0 {
			c.buf = nil
		}
		return n, nil
	}
	return c.Conn.Read(p)
}

func (c *replayConn) NetConn() net.Conn { return c.Conn }
func (c *replayConn) Unwrap() net.Conn  { return c.Conn }
