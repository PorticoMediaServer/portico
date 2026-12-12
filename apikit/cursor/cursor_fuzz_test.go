package cursor

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/apikit/apierror"
)

func assertCursorErrCode(t testing.TB, err error, want string) {
	t.Helper()
	var api *apierror.Error
	if !errors.As(err, &api) || api.Code != want {
		t.Fatalf("err = %v, want apierror code %q", err, want)
	}
}

func FuzzCursorOpen(f *testing.F) {
	key := bytes.Repeat([]byte{0x4b}, 32)
	otherKey := bytes.Repeat([]byte{0x7a}, 32)
	ttl := 10 * time.Minute
	baseNow := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

	signer, err := New(key, ttl)
	if err != nil {
		f.Fatal(err)
	}
	signer.now = func() time.Time { return baseNow }

	otherSigner, err := New(otherKey, ttl)
	if err != nil {
		f.Fatal(err)
	}
	otherSigner.now = func() time.Time { return baseNow }

	baseBinding := Binding{
		Principal: "profile:abc",
		Filter:    "kind=movie",
		Sort:      "title:asc",
		Snapshot:  "snap-42",
		Authority: "auth-7",
	}
	type cursorPos struct {
		Offset int    `json:"offset"`
		Key    string `json:"key"`
	}
	wantPos := cursorPos{Offset: 120, Key: "item-120"}
	validToken, err := signer.Seal(baseBinding, wantPos)
	if err != nil {
		f.Fatal(err)
	}

	validParts := strings.Split(validToken, ".")
	validRaw, err := base64.RawURLEncoding.DecodeString(validParts[0])
	if err != nil {
		f.Fatal(err)
	}
	validSig, err := base64.RawURLEncoding.DecodeString(validParts[1])
	if err != nil {
		f.Fatal(err)
	}

	// Build an expired token signed with the same key.
	expiredSigner, _ := New(key, time.Second)
	expiredSigner.now = func() time.Time { return baseNow.Add(-5 * time.Minute) }
	expiredToken, err := expiredSigner.Seal(baseBinding, wantPos)
	if err != nil {
		f.Fatal(err)
	}

	f.Add(validToken, uint16(0), byte(0x01), uint8(0), int64(0), "alt")
	f.Add(expiredToken, uint16(3), byte(0x80), uint8(1), int64(601), "other")
	f.Add("", uint16(0), byte(0x01), uint8(2), int64(-10), "")
	f.Add("not-a-cursor", uint16(1), byte(0x02), uint8(3), int64(600), "x")
	f.Add("a.b.c", uint16(2), byte(0x04), uint8(4), int64(1000), "y")
	f.Add(strings.Repeat("A", 4097), uint16(5), byte(0x10), uint8(0), int64(0), "z")
	f.Add(validParts[0]+"."+validParts[0], uint16(7), byte(0xff), uint8(2), int64(599), "swap")

	f.Fuzz(func(t *testing.T, rawToken string, flipIdx uint16, flipMask byte, fieldIdx uint8, skewSec int64, swapVal string) {
		if flipMask == 0 {
			flipMask = 1
		}

		// Local signer instance per fuzz execution so clock mutations stay race-free.
		now := baseNow
		s, err := New(key, ttl)
		if err != nil {
			t.Fatal(err)
		}
		s.now = func() time.Time { return now }

		// 1. Arbitrary fuzzed token: may only open if it decodes to the exact valid sealed
		// payload & MAC (HMAC-SHA256 unforgeability).
		var got cursorPos
		if err := s.Open(rawToken, baseBinding, &got); err == nil {
			parts := strings.Split(rawToken, ".")
			if len(parts) != 2 {
				t.Fatalf("Open accepted malformed token %q", rawToken)
			}
			dRaw, e1 := base64.RawURLEncoding.DecodeString(parts[0])
			dSig, e2 := base64.RawURLEncoding.DecodeString(parts[1])
			if e1 != nil || e2 != nil || !bytes.Equal(dRaw, validRaw) || !bytes.Equal(dSig, validSig) {
				t.Fatalf("Open accepted forged token %q", rawToken)
			}
			if got != wantPos {
				t.Fatalf("Open returned altered position %+v, want %+v", got, wantPos)
			}
		}

		// 2. Bit-flip in decoded payload bytes MUST fail Open with invalid_cursor.
		mutRaw := append([]byte(nil), validRaw...)
		mutRaw[int(flipIdx)%len(mutRaw)] ^= flipMask
		tamperedPayloadTok := base64.RawURLEncoding.EncodeToString(mutRaw) + "." + validParts[1]
		assertCursorErrCode(t, s.Open(tamperedPayloadTok, baseBinding, &got), "invalid_cursor")

		// 3. Bit-flip in decoded HMAC signature bytes MUST fail Open with invalid_cursor.
		mutSig := append([]byte(nil), validSig...)
		mutSig[int(flipIdx)%len(mutSig)] ^= flipMask
		tamperedSigTok := validParts[0] + "." + base64.RawURLEncoding.EncodeToString(mutSig)
		assertCursorErrCode(t, s.Open(tamperedSigTok, baseBinding, &got), "invalid_cursor")

		// 4. Swapping ANY single Binding field MUST fail Open with invalid_cursor.
		swapped := baseBinding
		switch fieldIdx % 5 {
		case 0:
			if swapVal == swapped.Principal {
				swapVal += "-diff"
			}
			swapped.Principal = swapVal
		case 1:
			if swapVal == swapped.Filter {
				swapVal += "-diff"
			}
			swapped.Filter = swapVal
		case 2:
			if swapVal == swapped.Sort {
				swapVal += "-diff"
			}
			swapped.Sort = swapVal
		case 3:
			if swapVal == swapped.Snapshot {
				swapVal += "-diff"
			}
			swapped.Snapshot = swapVal
		case 4:
			if swapVal == swapped.Authority {
				swapVal += "-diff"
			}
			swapped.Authority = swapVal
		}
		assertCursorErrCode(t, s.Open(validToken, swapped, &got), "invalid_cursor")

		// 5. Wrong signing key MUST fail Open with invalid_cursor.
		assertCursorErrCode(t, otherSigner.Open(validToken, baseBinding, &got), "invalid_cursor")

		// 6. Expiry enforcement across arbitrary clock offsets.
		expiresUnix := baseNow.Add(ttl).Unix()
		offset := skewSec % 7200
		now = baseNow.Add(time.Duration(offset) * time.Second)
		err = s.Open(validToken, baseBinding, &got)
		if expiresUnix <= now.Unix() {
			assertCursorErrCode(t, err, "cursor_expired")
		} else if err != nil || got != wantPos {
			t.Fatalf("unexpired valid token rejected at %v: err=%v got=%+v", now, err, got)
		}

		// 7. Mutated envelope version or forged timestamp without valid MAC MUST fail.
		var env envelope
		if json.Unmarshal(validRaw, &env) == nil {
			env.Expires = now.Add(time.Hour).Unix()
			if raw2, err := json.Marshal(env); err == nil {
				forged := base64.RawURLEncoding.EncodeToString(raw2) + "." + validParts[1]
				if forged != validToken {
					assertCursorErrCode(t, s.Open(forged, baseBinding, &got), "invalid_cursor")
				}
			}
		}
	})
}

func TestCursorRotationAndBindingProperty(t *testing.T) {
	rng := rand.New(rand.NewPCG(0xc00501, 0x707a7e))
	ttl := 5 * time.Minute
	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)

	s, err := NewStateSigner(t.TempDir(), ttl, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return now }

	for iter := range 40 {
		b := Binding{
			Principal: "p-" + string(rune('a'+rng.IntN(26))),
			Filter:    "f-" + string(rune('0'+rng.IntN(10))),
			Sort:      "s-" + string(rune('0'+rng.IntN(10))),
			Snapshot:  "snap-" + string(rune('a'+rng.IntN(26))),
			Authority: "auth-" + string(rune('0'+rng.IntN(10))),
		}
		tok, err := s.Seal(b, iter)
		if err != nil {
			t.Fatalf("iter %d Seal: %v", iter, err)
		}
		var out int
		if err := s.Open(tok, b, &out); err != nil || out != iter {
			t.Fatalf("iter %d Open: out=%d err=%v", iter, out, err)
		}
		// Rotate once on iter 0 and assert pre-rotation token expires past previousUntil.
		if iter == 0 {
			if err := s.Rotate(); err != nil {
				t.Fatalf("Rotate: %v", err)
			}
			if err := s.Open(tok, b, &out); err != nil || out != 0 {
				t.Fatalf("rotated live cursor failed: %v", err)
			}
			now = now.Add(ttl + time.Second)
			assertCursorErrCode(t, s.Open(tok, b, &out), "invalid_cursor")
		}
	}
}
