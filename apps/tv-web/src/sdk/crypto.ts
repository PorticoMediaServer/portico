/**
 * `@amazon-devices/keplercrypto`. The Fire TV bridge reads the system's random source from it
 * when the runtime has no `crypto` (`bridge/random.ts`); every TV browser has one, so this is the
 * browser's own. The PIN key derivation (`bridge/kdf.ts`) is replaced in this build
 * (`overrides/vega/bridge/kdf.ts`), so the SDK's native derivation API is not offered.
 */
export class WebCrypto {
  readonly crypto: Crypto = globalThis.crypto;
}

export class Crypto {
  constructor() {
    throw new Error('The native crypto service is not available in a TV browser.');
  }
}

export const DigestAlgorithm = Object.freeze({SHA256: 'SHA-256'});
export const KeyPurpose = Object.freeze({DERIVE: 'derive'});
