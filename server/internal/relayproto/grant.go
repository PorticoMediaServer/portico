// Package relayproto defines the wire protocol shared by portico-server and portico-relay
// for blind-TLS SNI relaying: Ed25519-signed grants, tunnel handshakes, binary stream
// multiplexing with per-stream flow control, TLS ClientHello SNI peeking, and bandwidth
// pacing/metering. It uses only the Go standard library.
package relayproto

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"time"
)

const (
	// GrantVersion is the current GrantClaims schema version.
	GrantVersion = 1
	// MaxGrantTokenBytes bounds an encoded relay grant token.
	MaxGrantTokenBytes = 16 * 1024
	// MaxHandshakeMsgBytes bounds a handshake error message.
	MaxHandshakeMsgBytes = 512

	handshakeVersion = 1
)

var handshakeMagic = [4]byte{'P', 'R', 'L', 'Y'}

// HandshakeStatus reports the outcome of a tunnel registration handshake.
type HandshakeStatus uint8

const (
	StatusOK            HandshakeStatus = 0
	StatusInvalidGrant  HandshakeStatus = 1
	StatusExpiredGrant  HandshakeStatus = 2
	StatusWrongNode     HandshakeStatus = 3
	StatusQuotaExceeded HandshakeStatus = 4
	StatusServerError   HandshakeStatus = 5
)

var (
	ErrInvalidGrant    = errors.New("relayproto: invalid relay grant")
	ErrExpiredGrant    = errors.New("relayproto: relay grant expired")
	ErrBadHandshake    = errors.New("relayproto: invalid tunnel handshake")
	ErrHandshakeFailed = errors.New("relayproto: tunnel handshake rejected")
)

var b64 = base64.RawURLEncoding.Strict()

// GrantClaims is the canonical Ed25519-signed payload issued by Portico Services
// authorizing a server to hold a blind-TLS relay tunnel on a specific edge node.
type GrantClaims struct {
	Version             int    `json:"v"`
	ServerID            string `json:"serverId"`
	Namespace           string `json:"namespace"`
	Node                string `json:"node"`
	TunnelAddress       string `json:"tunnelAddress"`
	PublicOrigin        string `json:"publicOrigin"`
	MaxStreamBitrateBps int64  `json:"maxStreamBitrateBps"` // 0 = unlimited
	// MaxConcurrentStreams is how many titles may play at once through the relay, which the
	// server counts and refuses; 0 = unlimited. The edge does not see playback and never
	// applies it.
	MaxConcurrentStreams int `json:"maxConcurrentStreams"`
	// MaxConnections is how many viewer connections the edge holds open for the server at
	// once; 0 leaves the number to the edge. One playing app uses several.
	MaxConnections    int       `json:"maxConnections,omitempty"`
	MonthlyBytesQuota int64     `json:"monthlyBytesQuota"` // 0 = unlimited
	MonthlyBytesUsed  int64     `json:"monthlyBytesUsed"`
	QuotaResetsAt     time.Time `json:"quotaResetsAt,omitempty"`
	IssuedAt          time.Time `json:"issuedAt"`
	ExpiresAt         time.Time `json:"expiresAt"`
}

// SNI returns the lowercase TLS Server Name Indication hostname for this grant.
func (g GrantClaims) SNI() string {
	if g.PublicOrigin != "" {
		if u, err := url.Parse(g.PublicOrigin); err == nil && u.Hostname() != "" {
			return strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		}
	}
	if g.Namespace == "" {
		return ""
	}
	ns := strings.ToLower(strings.TrimSuffix(g.Namespace, "."))
	if strings.Contains(ns, ".") {
		return "relay." + ns
	}
	return "relay." + ns + ".portico.direct"
}

// UsageReport is one server's usage delta reported by a relay edge to Portico Services.
type UsageReport struct {
	// ID stays the same each time the same bytes are sent, because an answer can be lost after
	// the bytes were counted. The receiver counts each ID once.
	ID            string    `json:"id"`
	ServerID      string    `json:"serverId"`
	Bytes         int64     `json:"bytes"`
	ActiveStreams int       `json:"activeStreams"`
	At            time.Time `json:"at"`
}

// UsageRollup is the batch payload posted by portico-relay to POST /v1/relay/usage.
type UsageRollup struct {
	Node    string        `json:"node"`
	Reports []UsageReport `json:"reports"`
}

// SignGrant encodes claims as JSON and returns `<base64url(json)>.<base64url(ed25519_sig)>`.
func SignGrant(key ed25519.PrivateKey, claims GrantClaims) (string, error) {
	if len(key) != ed25519.PrivateKeySize {
		return "", fmt.Errorf("%w: invalid signing key length", ErrInvalidGrant)
	}
	if claims.Version == 0 {
		claims.Version = GrantVersion
	}
	if err := validateClaims(claims); err != nil {
		return "", err
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidGrant, err)
	}
	sig := ed25519.Sign(key, raw)
	token := b64.EncodeToString(raw) + "." + b64.EncodeToString(sig)
	if len(token) > MaxGrantTokenBytes {
		return "", fmt.Errorf("%w: token exceeds maximum size", ErrInvalidGrant)
	}
	return token, nil
}

// VerifyGrant validates an Ed25519-signed relay grant token against pub at time now.
func VerifyGrant(token string, pub ed25519.PublicKey, now time.Time) (GrantClaims, error) {
	if len(pub) != ed25519.PublicKeySize {
		return GrantClaims{}, fmt.Errorf("%w: invalid public key length", ErrInvalidGrant)
	}
	if len(token) == 0 || len(token) > MaxGrantTokenBytes {
		return GrantClaims{}, ErrInvalidGrant
	}
	payloadB64, sigB64, ok := strings.Cut(token, ".")
	if !ok || strings.Contains(sigB64, ".") || payloadB64 == "" || sigB64 == "" {
		return GrantClaims{}, ErrInvalidGrant
	}
	raw, err := b64.DecodeString(payloadB64)
	if err != nil {
		return GrantClaims{}, ErrInvalidGrant
	}
	sig, err := b64.DecodeString(sigB64)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return GrantClaims{}, ErrInvalidGrant
	}
	if !ed25519.Verify(pub, raw, sig) {
		return GrantClaims{}, ErrInvalidGrant
	}
	var claims GrantClaims
	if err := json.Unmarshal(raw, &claims); err != nil {
		return GrantClaims{}, ErrInvalidGrant
	}
	if err := validateClaims(claims); err != nil {
		return GrantClaims{}, err
	}
	if now.IsZero() {
		now = time.Now()
	}
	if !now.Before(claims.ExpiresAt) {
		return GrantClaims{}, ErrExpiredGrant
	}
	// Allow up to 2 minutes of clock skew before IssuedAt.
	if now.Add(2 * time.Minute).Before(claims.IssuedAt) {
		return GrantClaims{}, ErrInvalidGrant
	}
	return claims, nil
}

func validateClaims(c GrantClaims) error {
	switch {
	case c.Version != GrantVersion:
		return fmt.Errorf("%w: unsupported version %d", ErrInvalidGrant, c.Version)
	case strings.TrimSpace(c.ServerID) == "":
		return fmt.Errorf("%w: missing serverId", ErrInvalidGrant)
	case strings.TrimSpace(c.Namespace) == "":
		return fmt.Errorf("%w: missing namespace", ErrInvalidGrant)
	case strings.TrimSpace(c.TunnelAddress) == "":
		return fmt.Errorf("%w: missing tunnelAddress", ErrInvalidGrant)
	case strings.TrimSpace(c.PublicOrigin) == "":
		return fmt.Errorf("%w: missing publicOrigin", ErrInvalidGrant)
	case c.MaxStreamBitrateBps < 0 || c.MaxConcurrentStreams < 0 || c.MaxConnections < 0 || c.MonthlyBytesQuota < 0 || c.MonthlyBytesUsed < 0:
		return fmt.Errorf("%w: negative limit or usage", ErrInvalidGrant)
	case c.IssuedAt.IsZero() || c.ExpiresAt.IsZero() || !c.ExpiresAt.After(c.IssuedAt):
		return fmt.Errorf("%w: invalid validity window", ErrInvalidGrant)
	case c.SNI() == "":
		return fmt.Errorf("%w: cannot determine SNI", ErrInvalidGrant)
	}
	return nil
}

// ParsePublicKey parses an Ed25519 public key from PEM (PKIX), raw base64url, or standard base64.
func ParsePublicKey(raw []byte) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, errors.New("relayproto: empty public key")
	}
	if strings.Contains(trimmed, "BEGIN PUBLIC KEY") {
		block, _ := pem.Decode([]byte(trimmed))
		if block == nil {
			return nil, errors.New("relayproto: invalid PEM public key")
		}
		parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		pub, ok := parsed.(ed25519.PublicKey)
		if !ok {
			return nil, errors.New("relayproto: PEM key is not Ed25519")
		}
		return pub, nil
	}
	for _, enc := range []*base64.Encoding{base64.RawURLEncoding, base64.StdEncoding, base64.RawStdEncoding} {
		decoded, err := enc.DecodeString(trimmed)
		if err != nil {
			continue
		}
		if len(decoded) == ed25519.PublicKeySize {
			return ed25519.PublicKey(decoded), nil
		}
		if parsed, err := x509.ParsePKIXPublicKey(decoded); err == nil {
			if pub, ok := parsed.(ed25519.PublicKey); ok {
				return pub, nil
			}
		}
	}
	return nil, errors.New("relayproto: unrecognized Ed25519 public key format")
}

// WriteHandshake sends the client tunnel registration handshake carrying a signed grant token.
func WriteHandshake(w io.Writer, grantToken string) error {
	if len(grantToken) == 0 || len(grantToken) > MaxGrantTokenBytes {
		return ErrInvalidGrant
	}
	buf := make([]byte, 7+len(grantToken))
	copy(buf[0:4], handshakeMagic[:])
	buf[4] = handshakeVersion
	binary.BigEndian.PutUint16(buf[5:7], uint16(len(grantToken)))
	copy(buf[7:], grantToken)
	_, err := w.Write(buf)
	return err
}

// ReadHandshake reads a tunnel registration handshake and returns the grant token.
func ReadHandshake(r io.Reader) (string, error) {
	var hdr [7]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return "", err
	}
	if [4]byte(hdr[0:4]) != handshakeMagic || hdr[4] != handshakeVersion {
		return "", ErrBadHandshake
	}
	n := int(binary.BigEndian.Uint16(hdr[5:7]))
	if n == 0 || n > MaxGrantTokenBytes {
		return "", ErrBadHandshake
	}
	tok := make([]byte, n)
	if _, err := io.ReadFull(r, tok); err != nil {
		return "", err
	}
	return string(tok), nil
}

// WriteHandshakeReply sends the edge server's response to a tunnel registration handshake.
func WriteHandshakeReply(w io.Writer, status HandshakeStatus, msg string) error {
	if len(msg) > MaxHandshakeMsgBytes {
		msg = msg[:MaxHandshakeMsgBytes]
	}
	buf := make([]byte, 7+len(msg))
	copy(buf[0:4], handshakeMagic[:])
	buf[4] = byte(status)
	binary.BigEndian.PutUint16(buf[5:7], uint16(len(msg)))
	copy(buf[7:], msg)
	_, err := w.Write(buf)
	return err
}

// ReadHandshakeReply reads the edge server's response to a tunnel registration handshake.
func ReadHandshakeReply(r io.Reader) (HandshakeStatus, string, error) {
	var hdr [7]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, "", err
	}
	if [4]byte(hdr[0:4]) != handshakeMagic {
		return 0, "", ErrBadHandshake
	}
	status := HandshakeStatus(hdr[4])
	n := int(binary.BigEndian.Uint16(hdr[5:7]))
	if n > MaxHandshakeMsgBytes {
		return 0, "", ErrBadHandshake
	}
	var msg []byte
	if n > 0 {
		msg = make([]byte, n)
		if _, err := io.ReadFull(r, msg); err != nil {
			return 0, "", err
		}
	}
	return status, string(msg), nil
}
