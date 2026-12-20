package api

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

// An app sends its sign-in only to an address that signs a fresh question with the key the
// app remembered. The proof must verify, name the id that comes from that key, and be the
// same server after a restart.
func TestIdentityProof(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "main.db")
	s := openTestServer(t, path)
	var system System
	call(t, s, "GET", "/v1/system", "", nil, &system)
	nonce := strings.Repeat("n", 43)
	var proof IdentityProof
	if w := call(t, s, "POST", "/v1/system/identity-proof", "", IdentityQuestion{BaseURL: "http://portico.test", Nonce: nonce}, &proof); w.Code != 200 {
		t.Fatalf("the proof answered %d: %s", w.Code, w.Body)
	}
	dec := base64.RawURLEncoding.DecodeString
	payload, _ := dec(proof.Payload)
	signature, _ := dec(proof.Signature)
	var said struct{ Kind, BaseURL, Nonce, ServerID, PublicKey, Fingerprint string }
	if err := json.Unmarshal(payload, &said); err != nil {
		t.Fatal(err)
	}
	public, _ := dec(said.PublicKey)
	if len(public) != ed25519.PublicKeySize || !ed25519.Verify(public, payload, signature) {
		t.Fatal("the proof is not signed by the key it names")
	}
	id := sha256.Sum256(append([]byte("portico.server.identity.v1\x00"), public...))
	if want := "srv_" + base64.RawURLEncoding.EncodeToString(id[:]); said.ServerID != want || system.ID != want {
		t.Errorf("the server id is %q and the proof says %q; the key gives %q", system.ID, said.ServerID, want)
	}
	if said.Kind != "portico.route-proof" || said.BaseURL != "http://portico.test" || said.Nonce != nonce {
		t.Errorf("the proof does not answer the question asked: %+v", said)
	}
	if w := call(t, s, "POST", "/v1/system/identity-proof", "", IdentityQuestion{BaseURL: "http://portico.test", Nonce: "short"}, nil); w.Code != 400 {
		t.Errorf("a short nonce answered %d", w.Code)
	}
	var again System
	call(t, openTestServer(t, path), "GET", "/v1/system", "", nil, &again)
	if again.ID != system.ID {
		t.Errorf("the server id changed across a restart: %q then %q", system.ID, again.ID)
	}
}

// The identity code is worked out exactly as the apps work it out (from the canonical SHA-256
// serverId digest), so the code the owner reads out is the one an app accepts. This golden vector
// is also verified in packages/client-core/test/route-identity.test.ts.
func TestIdentityCode(t *testing.T) {
	t.Parallel()
	public := make([]byte, 32)
	for i := range public {
		public[i] = byte(i)
	}
	if code := identityCode(public); code != "JJWY-C8J8-J26F" {
		t.Fatalf("the identity code is %s, want JJWY-C8J8-J26F", code)
	}
}

// With the owner's own certificate served, the identity proof vouches for it, so an app that
// met it over HTTPS can trust it, and a renewal asks nothing.
func TestIdentityProofVouchesForTheOwnCertificate(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	leaf := writeTestCertificate(t, filepath.Join(filepath.Dir(s.setupFile), "Keys"), "media.example.com")
	saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
		v.OwnAddress = OwnAddress{Enabled: true, Domain: "media.example.com", CertificateFile: "cert.pem", KeyFile: "key.pem"}
	})
	var proof IdentityProof
	// Asked from home: with the certificate loaded, Enhanced is in force for outside connections.
	jsonInto(reach(s, "POST", "/v1/system/identity-proof", "", "127.0.0.1", "localhost", false,
		IdentityQuestion{BaseURL: "https://media.example.com", Nonce: strings.Repeat("n", 43)}), &proof)
	payload, _ := base64.RawURLEncoding.DecodeString(proof.Payload)
	var said struct{ Certificates []string }
	json.Unmarshal(payload, &said)
	sum := sha256.Sum256(leaf)
	if len(said.Certificates) != 1 || said.Certificates[0] != base64.RawURLEncoding.EncodeToString(sum[:]) {
		t.Fatalf("the proof lists %q", said.Certificates)
	}
	var status RemoteAccessStatus
	jsonInto(reach(s, "GET", "/v1/admin/remote-access", owner, "127.0.0.1", "localhost", false, nil), &status)
	if status.IdentityCode != s.identity.code() || len(status.IdentityCode) != 14 {
		t.Fatalf("the owner is shown the identity code %q", status.IdentityCode)
	}
}
