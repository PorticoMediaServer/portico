package api

import (
	"crypto/ed25519"
	"sync"

	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

// identity is the key this server proves itself with. An app remembers the public key the
// first time it connects, and from then on sends its sign-in to an address only after that
// address has signed a fresh question with the same key. So a different machine that takes
// over the address, or a wrong address that happens to answer, is never sent a password or
// a token. The server's id is made from the public key, so the two cannot be told apart.
type identity struct {
	key         ed25519.PrivateKey
	codeOnce    *sync.Once
	codeValue   string
	id          string
	publicKey   string
	fingerprint string
}

func newIdentity(seed string) (identity, error) {
	raw, err := base64.RawURLEncoding.DecodeString(seed)
	if err != nil || len(raw) != ed25519.SeedSize {
		return identity{}, errors.New("the stored identity key is damaged")
	}
	key := ed25519.NewKeyFromSeed(raw)
	public := []byte(key.Public().(ed25519.PublicKey))
	id := sha256.Sum256(append([]byte("portico.server.identity.v1\x00"), public...))
	digest := sha256.Sum256(public)
	enc := base64.RawURLEncoding.EncodeToString
	return identity{key: key, codeOnce: &sync.Once{}, id: "srv_" + enc(id[:]), publicKey: enc(public), fingerprint: enc(digest[:])}, nil
}

// identityCode is the server's identity in twelve characters a person can read out, such as
// "JJWY-C8J8-J26F". The owner reads it in Remote access; an app that meets this server away
// from home through the owner's own certificate, with nothing else to vouch for it, asks for
// it once. It is derived from the first 8 bytes of the canonical serverId SHA-256 digest
// (`SHA-256("portico.server.identity.v1\x00" || publicKey)`), taken modulo 31^12 and written in
// the code alphabet, matching client-core's `identityCode(serverId)` bit-for-bit.
func identityCode(publicKey []byte) string {
	sum := sha256.Sum256(append([]byte("portico.server.identity.v1\x00"), publicKey...))
	n := new(big.Int).SetUint64(binary.BigEndian.Uint64(sum[:8]))
	radix := big.NewInt(int64(len(auth.CodeAlphabet)))
	n.Mod(n, new(big.Int).Exp(radix, big.NewInt(12), nil))
	out := make([]byte, 12)
	digit := new(big.Int)
	for i := 11; i >= 0; i-- {
		n.DivMod(n, radix, digit)
		out[i] = auth.CodeAlphabet[digit.Int64()]
	}
	return string(out[:4]) + "-" + string(out[4:8]) + "-" + string(out[8:])
}

// code is this server's identity code, worked out once, when first asked for.
func (i *identity) code() string {
	i.codeOnce.Do(func() { i.codeValue = identityCode(i.key.Public().(ed25519.PublicKey)) })
	return i.codeValue
}

// IdentityQuestion is what an app asks an address before trusting it: the address it used
// and a random value it has just made, 43 letters, digits, "_" or "-".
type IdentityQuestion struct {
	BaseURL string `json:"baseUrl"`
	Nonce   string `json:"nonce"`
}

// IdentityProofConnection carries advisory connection hints observed for this request.
// Like GET /v1/system's atHome, it is advisory only and never proves identity or network locality.
type IdentityProofConnection struct {
	AtHome            bool   `json:"atHome"`
	SecureConnections string `json:"secureConnections"`
}

// IdentityProof is the answer. Payload is JSON in base64url: the question's two values with
// this server's id, public key, the key's fingerprint and the fingerprints of the certificates
// it serves itself. Signature is the server's Ed25519 signature of the payload's bytes, in
// base64url.
//
// A proof alone can be relayed: an impostor in the path can pass the question to the real
// server and return its answer. What defeats that is the app comparing the certificate of the
// connection it is actually on with the fingerprints the proof lists; over plain HTTP the proof
// shows only that the real server can be reached from there. And "a first meeting at home asks
// nothing" must rest on the app's own evidence (it found the server by its announcement, on its
// own private network), never on atHome from GET /v1/system, which an impostor can set.
type IdentityProof struct {
	Payload    string                   `json:"payload"`
	Signature  string                   `json:"signature"`
	Connection *IdentityProofConnection `json:"connection,omitempty"`
}

func (s *Server) signIdentityProof(baseURL, nonce string) (IdentityProof, error) {
	if !auth.ValidToken(nonce, 43) || len(nonce) != 43 {
		return IdentityProof{}, ErrField("nonce", "Send a new random value of 43 letters, digits, _ or -.")
	}
	if len(baseURL) == 0 || len(baseURL) > 300 {
		return IdentityProof{}, ErrField("baseUrl", "Send the address this request was made to.")
	}
	payload, _ := json.Marshal(struct {
		Kind        string `json:"kind"`
		Version     string `json:"version"`
		BaseURL     string `json:"baseUrl"`
		Nonce       string `json:"nonce"`
		ServerID    string `json:"serverId"`
		PublicKey   string `json:"publicKey"`
		Fingerprint string `json:"fingerprint"`
		// Certificates are the SHA-256 fingerprints, base64url, of the certificates this
		// server serves itself (the owner's own), so an app that met one over HTTPS knows
		// the server's identity key vouches for it, and a renewal asks nothing.
		Certificates []string `json:"certificates,omitempty"`
	}{"portico.route-proof", "1", baseURL, nonce, s.identity.id, s.identity.publicKey, s.identity.fingerprint, s.certs.Fingerprints()})
	enc := base64.RawURLEncoding.EncodeToString
	return IdentityProof{Payload: enc(payload), Signature: enc(ed25519.Sign(s.identity.key, payload))}, nil
}

// canonicalRequestOrigin derives the canonical scheme://host[:port] origin of r with default ports omitted.
func (s *Server) canonicalRequestOrigin(r *http.Request) string {
	secure := s.secure(r)
	addr := s.requestAddress(r, secure)
	if addr == "" {
		return ""
	}
	scheme, defaultPort := "http", "80"
	if secure {
		scheme, defaultPort = "https", "443"
	}
	if host, port, err := net.SplitHostPort(addr); err == nil {
		if port == defaultPort {
			if strings.Contains(host, ":") {
				return scheme + "://[" + host + "]"
			}
			return scheme + "://" + host
		}
		return scheme + "://" + net.JoinHostPort(host, port)
	}
	return scheme + "://" + addr
}

func (s *Server) identityRoutes() {
	Handle(s, "GET /v1/system/identity-proof", Public, func(r *http.Request, _ None) (IdentityProof, error) {
		q := r.URL.Query()
		nonce := ""
		if nonces := q["nonce"]; len(nonces) == 1 {
			nonce = nonces[0]
		}
		baseURL := ""
		if vals, has := q["baseUrl"]; has {
			if len(vals) != 1 {
				return IdentityProof{}, ErrField("baseUrl", "Send the address this request was made to.")
			}
			baseURL = vals[0]
		} else {
			baseURL = s.canonicalRequestOrigin(r)
		}
		proof, err := s.signIdentityProof(baseURL, nonce)
		if err != nil {
			return IdentityProof{}, err
		}
		v, _ := s.access.current()
		proof.Connection = &IdentityProofConnection{
			AtHome:            s.fromHome(r),
			SecureConnections: v.SecureConnections,
		}
		return proof, nil
	})
	Handle(s, "POST /v1/system/identity-proof", Public, func(r *http.Request, req IdentityQuestion) (IdentityProof, error) {
		return s.signIdentityProof(req.BaseURL, req.Nonce)
	})
}
