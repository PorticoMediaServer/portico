import {sha256} from '@noble/hashes/sha2';
import {hasCapturedAccessToken} from '../../../../packages/client-core/src/session-authority';
import {base64Url, concat, fromBase64Url, hex, utf8} from './encoding';
import {failure} from './events';

/** The SDK owns redirects. These checks contain exposure after it reports the final URL. */
type Session = {accessToken: string; refreshToken?: string; hosted: boolean};
export type Exposure = {origin: string; origins?: readonly string[]; sessions: readonly Session[]};
const bindings = new Map<string, Set<string>>();
const retired = new Set<string>();
const sessions = new Map<string, Map<string, Session>>();
const listeners = new Set<(exposure: Exposure) => void>();
const MAX_BINDINGS = 2048;
/**
 * The grants in media addresses, the one used longest ago first. Every title, subtitle and
 * channel opened brings new ones and each lives for one playback, so they are kept apart from the
 * sign-ins: a television left on for weeks forgets old grants instead of refusing new requests.
 */
const grants = new Map<string, Set<string>>();
const MAX_GRANTS = 256;
const verified = new Map<string, string>();
const verifiedAt = new Map<string, number>();
const proofs = new Map<string, {nonce: string; at: number}>();
const hash = (value: string) => hex(sha256(utf8(value)));
const secretNames = /^(accessToken|refreshToken|trustToken|profileProof|deviceCode|pairingToken)$/i;
const proofNoncePattern = /^[A-Za-z0-9_-]{43}$/;
const serverIdentityPrefix = utf8('portico.server.identity.v1\0');

function identityProofNonce(parsed: URL, origin: string, body: string | null, parsedBody: unknown): string | undefined {
  if (parsed.pathname !== '/v1/system/identity-proof') return undefined;
  if (body === null) {
    const keys = [...parsed.searchParams.keys()];
    if (!keys.length || keys.some(key => key !== 'nonce' && key !== 'baseUrl')) return undefined;
    const nonces = parsed.searchParams.getAll('nonce');
    if (nonces.length !== 1 || !proofNoncePattern.test(nonces[0]!)) return undefined;
    const baseUrls = parsed.searchParams.getAll('baseUrl');
    if (baseUrls.length > 1 || (baseUrls.length === 1 && baseUrls[0] !== origin)) return undefined;
    return nonces[0]!;
  }
  if ([...parsed.searchParams.keys()].length > 0) return undefined;
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return undefined;
  const proof = parsedBody as Record<string, unknown>;
  if (Object.keys(proof).length !== 2 || proof.baseUrl !== origin || typeof proof.nonce !== 'string' || !proofNoncePattern.test(proof.nonce)) return undefined;
  return proof.nonce;
}

export function originOf(url: string): string {
  let target: URL;
  try { target = new URL(url); } catch { throw failure('credential_origin', 'Invalid credential destination.'); }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) throw failure('credential_origin', 'Invalid credential destination.');
  return target.origin;
}

function secrets(value: unknown, found: string[] = [], depth = 0): string[] {
  if (!value || typeof value !== 'object' || depth > 12 || found.length >= 128) return found;
  for (const [name, entry] of Object.entries(value)) {
    if (secretNames.test(name) && typeof entry === 'string' && entry) found.push(entry);
    else if (entry && typeof entry === 'object') secrets(entry, found, depth + 1);
    if (found.length >= 128) break;
  }
  return found;
}
export function jsonValue(body: string | null): unknown {
  try { return body ? JSON.parse(body) : undefined; } catch { return undefined; }
}
function bind(origin: string, token: string, grant = false): void {
  const key = hash(token), existing = bindings.get(key) ?? grants.get(key);
  if (existing && !existing.has(origin) && Date.now() - (verifiedAt.get(origin) ?? 0) <= 120000 && verified.get(origin) && [...existing].some(issuer => verified.get(issuer) === verified.get(origin))) existing.add(origin);
  if (retired.has(key) || (existing && !existing.has(origin))) throw failure('credential_origin', 'The credential belongs to another connection.');
  if (grant && !bindings.has(key)) {
    grants.delete(key); // set again below, as the newest
    if (grants.size >= MAX_GRANTS) grants.delete(grants.keys().next().value!);
    grants.set(key, existing ?? new Set([origin]));
    return;
  }
  if (!bindings.has(key) && bindings.size >= MAX_BINDINGS) throw failure('credential_limit', 'Too many credentials are held by this connection.');
  bindings.set(key, existing ?? new Set([origin]));
  grants.delete(key);
}

/** Called on an accepted issuer response or a remembered record, never a redirected response. */
export function rememberCredentials(url: string, value: unknown): void {
  const origin = originOf(url);
  for (const token of secrets(value)) bind(origin, token);
  const visit = (entry: unknown, depth = 0) => {
    if (!entry || typeof entry !== 'object' || depth > 12) return;
    const record = entry as Record<string, unknown>;
    const {accessToken} = record;
    if (typeof accessToken === 'string' && accessToken) {
      const family = record.sessionFamilyId ?? record.familyId;
      const held = sessions.get(origin) ?? new Map<string, Session>();
      const key = typeof family === 'string' ? family : 'wire';
      if (!held.has(key) && held.size >= 8) throw failure('credential_limit', 'Too many sign-ins are held by this connection.');
      if (key !== 'wire' && hasCapturedAccessToken(held.get('wire'), accessToken)) held.delete('wire');
      held.set(key, {accessToken, ...(typeof record.refreshToken === 'string' ? {refreshToken: record.refreshToken} : {}), hosted: typeof record.familyId === 'string'});
      sessions.set(origin, held);
    }
    for (const child of Object.values(record)) if (child && typeof child === 'object') visit(child, depth + 1);
  };
  visit(value);
}

export function requestCredentials(url: string, headers: unknown, body: string | null): boolean {
  const origin = originOf(url);
  const parsedBody = jsonValue(body);
  const tokens = secrets(parsedBody), mediaGrants: string[] = [];
  const parsed = new URL(url), media = parsed.pathname.startsWith('/v1/media/');
  const proofNonce = identityProofNonce(parsed, origin, body, parsedBody);
  let sensitive = body !== null && proofNonce === undefined;
  if (headers && typeof headers === 'object') for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue;
    if (/^(cookie|cookie2)$/i.test(name)) throw failure('credential_origin', 'Cookies are not used by this connection.');
    if (/^(authorization|x-profile-proof)$/i.test(name)) {
      const token = value.replace(/^Bearer\s+/i, '').trim();
      sensitive = true;
      if (token) {
        tokens.push(token);
        if (/^authorization$/i.test(name) && ![...(sessions.get(origin)?.values() ?? [])].some(session => hasCapturedAccessToken(session, token))) rememberCredentials(url, {accessToken: token});
      }
    }
  }
  // Media URLs already carry short-lived playback/resource grants, never the account bearer.
  if (media) {
    sensitive = true;
    const parts = parsed.pathname.split('/');
    const grant = parts[3] === 'subtitles' ? parts[4] : parts[3] === 'linear' ? parts[6] : parts[3];
    if (grant) mediaGrants.push(grant);
  }
  for (const [name, value] of parsed.searchParams) if (/token|grant|proof|key/i.test(name)) { sensitive = true; if (value) (media ? mediaGrants : tokens).push(value); }
  for (const token of tokens) bind(origin, token);
  for (const grant of mediaGrants) bind(origin, grant, true);
  if (proofNonce !== undefined && !sensitive) {
    if (proofs.size >= 64) proofs.delete(proofs.keys().next().value!);
    proofs.set(origin, {nonce: proofNonce, at: Date.now()});
  }
  return sensitive;
}

export function onCredentialExposure(listener: (exposure: Exposure) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function exposeCredentials(url: string): void {
  const origin = originOf(url);
  const identity = verified.get(origin);
  const origins = new Set([origin, ...[...verified].filter(([, fingerprint]) => identity && fingerprint === identity).map(([address]) => address)]);
  const held = [...new Map([...origins].flatMap(address => [...(sessions.get(address)?.values() ?? [])]).map(session => [session.accessToken, session])).values()];
  for (const address of origins) sessions.delete(address);
  let changed = false;
  for (const ledger of [bindings, grants]) for (const [key, issuers] of ledger) if ([...issuers].some(address => origins.has(address))) {
    if (!retired.has(key)) { retired.add(key); changed = true; }
    ledger.delete(key);
  }
  // Also notify for password/pairing/media-only requests, which may not have issued a session.
  if (!changed && !held.length && exposed.has(origin)) return;
  exposed.add(origin);
  for (const listener of [...listeners]) { try { listener({origin, origins: [...origins], sessions: held}); } catch { /* containment still runs */ } }
}
const exposed = new Set<string>();

/** No response bytes are accepted before this check, including errors and streamed chunks. */
export function checkResponse(url: string, answered: string | undefined | null, status: number, sensitive: boolean): void {
  if (status === 0 && !answered) throw failure('request_transport', 'The connection did not return a response.');
  const asked = new URL(url);
  let final: URL | undefined;
  try { if (answered) final = new URL(answered); } catch { /* invalid final address */ }
  const differentOrigin = !final || final.origin !== asked.origin || !!final.username || !!final.password;
  if (differentOrigin && sensitive) exposeCredentials(url);
  if (!final || final.href !== asked.href || (status >= 300 && status < 400 && status !== 304)) {
    throw failure(differentOrigin && sensitive ? 'credential_exposed' : 'request_redirect', 'The response came from a different address.');
  }
}

/** Only the crypto bridge calls this after verifying the signed, client-nonce-bound proof.
 * The shared route owner still validates the pin, identity, clock and route before dispatch.
 */
export function verifiedCredentialOrigin(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const proof = value as Record<string, unknown>;
  if (proof.kind !== 'portico.route-proof' || (proof.version !== '1' && proof.version !== '2')) return;
  const certificateField = proof.version === '1' ? 'certificates' : 'tlsCertificateFingerprints';
  const allowedKeys = new Set(['kind', 'version', 'baseUrl', 'nonce', 'serverId', 'publicKey', 'fingerprint', certificateField]);
  if (Object.keys(proof).some(key => !allowedKeys.has(key))) return;
  if (typeof proof.baseUrl !== 'string' || typeof proof.fingerprint !== 'string' || !proof.fingerprint) return;
  if (typeof proof.nonce !== 'string' || !proofNoncePattern.test(proof.nonce)) return;
  let origin: string;
  try { origin = originOf(proof.baseUrl); } catch { return; }
  if (proof.baseUrl !== origin) return;
  if (proof[certificateField] !== undefined) {
    const certs = proof[certificateField];
    if (!Array.isArray(certs) || certs.length < 1 || certs.length > 8 || new Set(certs).size !== certs.length) return;
    try {
      for (const cert of certs) {
        if (typeof cert !== 'string' || base64Url(fromBase64Url(cert, 32)) !== cert) return;
      }
    } catch { return; }
  }
  if (proof.publicKey !== undefined) {
    let rawKey: Uint8Array;
    try {
      if (typeof proof.publicKey !== 'string') return;
      rawKey = fromBase64Url(proof.publicKey, 32);
      if (base64Url(rawKey) !== proof.publicKey) return;
    } catch { return; }
    if (base64Url(sha256(rawKey)) !== proof.fingerprint) return;
    if (proof.serverId !== undefined && proof.serverId !== 'srv_' + base64Url(sha256(concat(serverIdentityPrefix, rawKey)))) return;
  } else if (proof.serverId !== undefined && (typeof proof.serverId !== 'string' || !proof.serverId)) {
    return;
  }
  const held = proofs.get(origin);
  if (!held || held.nonce !== proof.nonce || Date.now() - held.at > 120000) return;
  proofs.delete(origin);
  if (verified.size >= 64 && !verified.has(origin)) {
    const oldest = verified.keys().next().value!; verified.delete(oldest); verifiedAt.delete(oldest);
  }
  verified.set(origin, proof.fingerprint);
  verifiedAt.set(origin, Date.now());
}

/** Successful sign-out releases the retired family from the small containment inventory. */
export function forgetSession(url: string, headers: Record<string, string>): void {
  originOf(url);
  const token = Object.entries(headers).find(([name]) => /^authorization$/i.test(name))?.[1].replace(/^Bearer\s+/i, '').trim();
  if (!token) return;
  for (const [address, held] of sessions) for (const [family, session] of held) {
    if (!hasCapturedAccessToken(session, token)) continue;
    const accessKey = hash(session.accessToken);
    retired.add(accessKey);
    bindings.delete(accessKey);
    if (session.refreshToken) {
      const refreshKey = hash(session.refreshToken);
      retired.add(refreshKey);
      bindings.delete(refreshKey);
    }
    held.delete(family);
    if (!held.size) sessions.delete(address);
  }
}
