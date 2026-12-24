package updates

import (
	"crypto/ed25519"
	_ "embed"
)

// embeddedReleasePublicKey is the pinned Ed25519 release signing key synced from
// trust/release-public-key.bin at the repository root.
//
//go:embed release-public-key.bin
var embeddedReleasePublicKey []byte

func defaultReleasePublicKey() ed25519.PublicKey {
	if len(embeddedReleasePublicKey) != ed25519.PublicKeySize {
		return nil
	}
	key := make(ed25519.PublicKey, ed25519.PublicKeySize)
	copy(key, embeddedReleasePublicKey)
	return key
}
