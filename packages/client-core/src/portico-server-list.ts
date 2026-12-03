/** A Portico Account's servers as Portico Services signs them (`portico.server-list`), checked here
 * the way `server-next/internal/hosted/trust` checks it: the envelope's certificate against the root
 * this app was built with, the list's signature against the certified key, the account, a version no
 * lower than the one held, and every server's id against the digest of its key. */
import type {RouteCrypto} from './route-identity.ts';
import type {HostedServer, HostedServerAddressDescriptor, HostedServerRelay} from './http.ts';
import {isRelayHost} from './network-locality.ts';
import {porticoAccount} from './portico-account.ts';
import {heldFor} from './portico-services-native.ts';

/** `trust/hosted-root-public-key.pem` (a test keeps the two equal): the raw Ed25519 key is the
 * last 32 bytes of its SubjectPublicKeyInfo. */
export const PORTICO_ROOT_PUBLIC_KEY = 'MCowBQYDK2VwAyEAmD0kQgS+0iEk+ZToKZmpGWNWmoT9Z7EzkIipPtvJ1O0=';
const rootKey = (spki = PORTICO_ROOT_PUBLIC_KEY) => bytes(atob(spki)).slice(-32);

export type Certificate = Readonly<{keyId: string; publicKey: string; purpose: string; notBefore: string; notAfter: string; revision: number; revoked: readonly string[]; signature: string}>;
export type Envelope = Readonly<{payload: string; signature: string; keyId: string; certificate?: Certificate}>;
export type ServerRelayInfo = HostedServerRelay;
export type ServerAddressDescriptor = HostedServerAddressDescriptor;
export type ListedServer = Readonly<{serverId: string; publicKey: string; name: string; role: string; owner: boolean; addresses: readonly string[]; relay?: ServerRelayInfo; addressDescriptors?: readonly ServerAddressDescriptor[]}>;
export type ServerList = Readonly<{kind: 'portico.server-list'; accountId: string; version: number; servers: readonly ListedServer[]; issuedAt: string}>;

export class ServerListRefused extends Error {
  readonly code = 'invalid_response';
  constructor() { super('This server list is not signed by Portico Services.'); }
}
const refuse = (): never => { throw new ServerListRefused(); };
const bytes = (binary: string) => Uint8Array.from(binary, c => c.charCodeAt(0));
const utf8 = (text: string) => new TextEncoder().encode(text);
/** Strict unpadded base64url, as Go's `base64.RawURLEncoding.Strict()` reads it. */
function base64url(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return refuse();
  const out = bytes(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)));
  if (encode(out) !== value) return refuse();
  return out;
}
const encode = (raw: Uint8Array) => btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (raw: Uint8Array) => Array.from(raw, b => b.toString(16).padStart(2, '0')).join('');
const concat = (a: Uint8Array, b: Uint8Array) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

const MAXIMUM_CERTIFICATE_LIFETIME_MS = 400 * 86400000;
const certificateLabel = 'portico.hosted.signing-certificate.v1\x00';
/** The bytes the root signed: the label, then the certificate as Go marshals it with an empty
 * signature (its fields in order; every value here is plain ASCII, so JSON.stringify writes the
 * same bytes as Go's encoder). */
const signedBytes = (c: Certificate) => utf8(certificateLabel + JSON.stringify({keyId: c.keyId, publicKey: c.publicKey, purpose: c.purpose,
  notBefore: c.notBefore, notAfter: c.notAfter, revision: c.revision, revoked: c.revoked, signature: ''}));

async function certifiedKey(c: Certificate | undefined, root: Uint8Array, now: number, crypto: RouteCrypto): Promise<Uint8Array> {
  if (!c || typeof c !== 'object' || typeof c.keyId !== 'string' || !c.keyId || c.keyId.length > 128 || !Array.isArray(c.revoked) || c.revoked.length > 4096
    || c.revoked.some(id => typeof id !== 'string') || !Number.isSafeInteger(c.revision) || c.revision < 1 || c.purpose !== 'documents'
    || typeof c.publicKey !== 'string' || typeof c.notBefore !== 'string' || typeof c.notAfter !== 'string') return refuse();
  const from = Date.parse(c.notBefore), until = Date.parse(c.notAfter);
  if (!Number.isFinite(from) || !Number.isFinite(until) || now < from || now >= until || until - from > MAXIMUM_CERTIFICATE_LIFETIME_MS) return refuse();
  if (!await crypto.verify(root, base64url(c.signature), signedBytes(c))) return refuse();
  if (c.revoked.includes(c.keyId)) return refuse();
  const key = base64url(c.publicKey);
  return key.length === 32 ? key : refuse();
}

/** The envelope's payload bytes, once its certificate and signature hold (`Envelope.Verify`). */
export async function openEnvelope(e: Envelope, crypto: RouteCrypto, now = Date.now(), withdrawn: readonly string[] = [], root: Uint8Array = rootKey()): Promise<Uint8Array> {
  if (!e || typeof e !== 'object') return refuse();
  const key = await certifiedKey(e.certificate, root, now, crypto);
  if (e.keyId !== e.certificate!.keyId || withdrawn.includes(e.keyId)) return refuse();
  const payload = base64url(e.payload);
  if (payload.length > 1 << 20) return refuse();
  if (!await crypto.verify(key, base64url(e.signature), payload)) return refuse();
  return payload;
}

/** A server's id is the digest of its key (`trust.ServerID`). */
export async function serverIdOf(publicKey: Uint8Array, crypto: RouteCrypto): Promise<string> {
  if (publicKey.length !== 32) return refuse();
  return 'srv_' + encode(await crypto.sha256(concat(utf8('portico.server.identity.v1\x00'), publicKey)));
}

function urlIsRelay(raw: string): boolean {
  try { return isRelayHost(new URL(raw).hostname); } catch { return false; }
}

function parseAddressEntry(raw: unknown): ServerAddressDescriptor {
  if (typeof raw === 'string') {
    const kind = urlIsRelay(raw) ? 'relay' : undefined;
    return Object.freeze(kind ? {url: raw, kind} : {url: raw});
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse();
  const obj = raw as Record<string, unknown>;
  const url = typeof obj.url === 'string' ? obj.url : typeof obj.baseUrl === 'string' ? obj.baseUrl : typeof obj.address === 'string' ? obj.address : undefined;
  if (url === undefined) return refuse();
  if (obj.kind !== undefined && typeof obj.kind !== 'string') return refuse();
  if (obj.maxBitrateBps !== undefined && (typeof obj.maxBitrateBps !== 'number' || !Number.isFinite(obj.maxBitrateBps) || obj.maxBitrateBps < 0)) return refuse();
  const isRelay = obj.kind === 'relay' || urlIsRelay(url);
  return Object.freeze({url, ...(isRelay ? {kind: 'relay' as const} : {}), ...(typeof obj.maxBitrateBps === 'number' ? {maxBitrateBps: obj.maxBitrateBps} : {})});
}

function parseServerRelay(raw: unknown): ServerRelayInfo | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return refuse();
  const obj = raw as Record<string, unknown>;
  if (typeof obj.origin !== 'string' || !obj.origin) return refuse();
  if (obj.maxBitrateBps !== undefined && (typeof obj.maxBitrateBps !== 'number' || !Number.isFinite(obj.maxBitrateBps) || obj.maxBitrateBps < 0)) return refuse();
  return Object.freeze({origin: obj.origin, ...(typeof obj.maxBitrateBps === 'number' ? {maxBitrateBps: obj.maxBitrateBps} : {})});
}

function normalizeServerAddresses(rawAddresses: readonly unknown[], rawRelay: unknown): {addresses: readonly string[]; relay?: ServerRelayInfo; addressDescriptors?: readonly ServerAddressDescriptor[]} {
  const relayObj = parseServerRelay(rawRelay);
  const descriptors: ServerAddressDescriptor[] = [];
  const byUrl = new Map<string, number>();
  for (const item of rawAddresses) {
    const parsed = parseAddressEntry(item);
    if (!parsed.url) {
      descriptors.push(parsed);
      continue;
    }
    const existing = byUrl.get(parsed.url);
    if (existing !== undefined) {
      const prev = descriptors[existing]!;
      const kind = prev.kind ?? parsed.kind;
      const maxBitrateBps = prev.maxBitrateBps ?? parsed.maxBitrateBps;
      descriptors[existing] = Object.freeze({url: parsed.url, ...(kind ? {kind} : {}), ...(maxBitrateBps !== undefined ? {maxBitrateBps} : {})});
    } else {
      byUrl.set(parsed.url, descriptors.length);
      descriptors.push(parsed);
    }
  }
  if (relayObj) {
    const existing = byUrl.get(relayObj.origin);
    if (existing !== undefined) {
      const prev = descriptors[existing]!;
      const maxBitrateBps = relayObj.maxBitrateBps ?? prev.maxBitrateBps;
      descriptors[existing] = Object.freeze({url: relayObj.origin, kind: 'relay', ...(maxBitrateBps !== undefined ? {maxBitrateBps} : {})});
    } else {
      byUrl.set(relayObj.origin, descriptors.length);
      descriptors.push(Object.freeze({url: relayObj.origin, kind: 'relay', ...(relayObj.maxBitrateBps !== undefined ? {maxBitrateBps: relayObj.maxBitrateBps} : {})}));
    }
  }
  const firstRelay = descriptors.find(d => d.kind === 'relay' && d.url.length > 0);
  const relay = relayObj ?? (firstRelay ? Object.freeze({origin: firstRelay.url, ...(firstRelay.maxBitrateBps !== undefined ? {maxBitrateBps: firstRelay.maxBitrateBps} : {})}) : undefined);
  const hasRelayMeta = !!relay || descriptors.some(d => d.kind === 'relay' || d.maxBitrateBps !== undefined);
  const addresses = Object.freeze(descriptors.map(d => d.url));
  return {addresses, ...(relay ? {relay} : {}), ...(hasRelayMeta ? {addressDescriptors: Object.freeze(descriptors)} : {})};
}

/** `trust.Verifier.OpenServerList`: `held` is the version of the list this device already holds. */
export async function openServerList(e: Envelope, accountId: string, held: number, crypto: RouteCrypto, now = Date.now(), root?: Uint8Array): Promise<ServerList> {
  let raw: {kind?: unknown; accountId?: unknown; version?: unknown; servers?: unknown; issuedAt?: unknown};
  try { raw = JSON.parse(new TextDecoder().decode(await openEnvelope(e, crypto, now, [], root))) as typeof raw; } catch (error) { if (error instanceof ServerListRefused) throw error; return refuse(); }
  if (!raw || raw.kind !== 'portico.server-list' || raw.accountId !== accountId || !Number.isSafeInteger(raw.version) || (raw.version as number) < 1 || (raw.version as number) < held
    || !Array.isArray(raw.servers)) return refuse();
  const servers: ListedServer[] = [];
  for (const entry of raw.servers) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return refuse();
    const server = entry as Record<string, unknown>;
    if (typeof server.serverId !== 'string' || typeof server.name !== 'string' || !Array.isArray(server.addresses)) return refuse();
    if (await serverIdOf(base64url(server.publicKey), crypto) !== server.serverId) return refuse();
    const normalized = normalizeServerAddresses(server.addresses, server.relay);
    servers.push(Object.freeze({
      serverId: server.serverId,
      publicKey: server.publicKey as string,
      name: server.name,
      role: typeof server.role === 'string' ? server.role : '',
      owner: Boolean(server.owner),
      addresses: normalized.addresses,
      ...(normalized.relay ? {relay: normalized.relay} : {}),
      ...(normalized.addressDescriptors ? {addressDescriptors: normalized.addressDescriptors} : {}),
    }));
  }
  return Object.freeze({kind: 'portico.server-list', accountId: raw.accountId as string, version: raw.version as number, servers: Object.freeze(servers), issuedAt: String(raw.issuedAt ?? '')});
}

/** A checked list's servers in the shape the apps' server lists read. All listed addresses are
 * preserved in order (`addresses`), with the first non-relay address as `baseUrl` for callers
 * that read one address; signing in to a listed server is its own step. */
export function listedServers(list: ServerList): HostedServer[] {
  return list.servers.map(server => {
    const normalized = normalizeServerAddresses(server.addresses as readonly unknown[], server.relay);
    const descriptors = server.addressDescriptors ?? normalized.addressDescriptors;
    const relay = server.relay ?? normalized.relay;
    const addresses = Object.freeze([...new Set(normalized.addresses.filter(address => address.length > 0))]);
    const relaySet = new Set<string>(descriptors?.filter(d => d.kind === 'relay').map(d => d.url) ?? []);
    if (relay?.origin) relaySet.add(relay.origin);
    const primary = addresses.find(a => !relaySet.has(a) && !urlIsRelay(a)) ?? addresses[0] ?? '';
    return {id: server.serverId, name: server.name, baseUrl: primary, addresses, publicKey: server.publicKey,
      policyRevision: 0, ...(['owner', 'admin', 'member'].includes(server.role) ? {role: server.role as 'owner' | 'admin' | 'member', ownedByMe: server.owner} : {}),
      ...(relay ? {relay} : {}), ...(descriptors ? {addressDescriptors: descriptors} : {})};
  });
}

/** Ordered, deduplicated addresses for a listed server: direct addresses first, relay addresses last. */
export function listedServerAddresses(server: Pick<HostedServer, 'baseUrl' | 'addresses' | 'relay' | 'addressDescriptors'>): string[] {
  const relaySet = new Set<string>(server.addressDescriptors?.filter(d => d.kind === 'relay').map(d => d.url) ?? []);
  if (server.relay?.origin) relaySet.add(server.relay.origin);
  const all = [...new Set([server.baseUrl, ...(server.addresses ?? []), ...(server.relay?.origin ? [server.relay.origin] : [])].filter((value): value is string => typeof value === 'string' && value.length > 0))];
  const direct = all.filter(url => !relaySet.has(url) && !urlIsRelay(url));
  const relayed = all.filter(url => relaySet.has(url) || urlIsRelay(url));
  return [...direct, ...relayed];
}

/** `GET /v1/servers` with the person's access token, checked. */
export async function readPorticoServerList(origin: string, accessToken: string, accountId: string, crypto: RouteCrypto,
  options: Readonly<{held?: number; fetcher?: typeof fetch; signal?: AbortSignal; now?: number}> = {}): Promise<{items: HostedServer[]; version: number; listToken: string}> {
  const answer = await porticoAccount(heldFor(accessToken), origin, {fetcher: options.fetcher}).serverList(options.signal);
  const list = await openServerList(answer.list as Envelope, accountId, options.held ?? 0, crypto, options.now);
  return {items: listedServers(list), version: list.version, listToken: answer.listToken};
}

/** The same for a page that holds the account's sign-in in a `porticoAccount` (the account pages at
 * web.getportico.tv): the account it names, then its checked list. */
export async function openAccountServerList(account: Pick<ReturnType<typeof porticoAccount>, 'account' | 'serverList'>, crypto: RouteCrypto,
  options: Readonly<{held?: number; signal?: AbortSignal; now?: number}> = {}): Promise<{accountId: string; items: HostedServer[]; version: number; listToken: string}> {
  const [me, answer] = await Promise.all([account.account(options.signal), account.serverList(options.signal)]);
  const list = await openServerList(answer.list as Envelope, me.id, options.held ?? 0, crypto, options.now);
  return {accountId: me.id, items: listedServers(list), version: list.version, listToken: answer.listToken};
}
