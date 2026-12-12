import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {connectPairedServer,parseRememberedServer,raceServerInspect,rememberNativeSession,restoreNativeSession,type RememberedServer,type ServerConnectionStorage} from '../src/server-connections.ts';
import {RouteError} from '../src/route-identity.ts';
import {me} from './next-wire.ts';

const future = '2099-01-01T00:00:00Z';
const horizon = '2099-04-01T00:00:00Z';
const session = (over: Record<string, unknown> = {}) => ({
  accessToken: 't'.repeat(43),
  expiresAt: future,
  viewer: {accountId: 'a', profileId: 'p', serverId: 'srv-1', authority: 'local', role: 'owner'},
  sessionFamilyId: 'fam-1',
  tokenGeneration: '1',
  authorizationHorizon: horizon,
  ...over,
});
const record = (over: Record<string, unknown> = {}) => ({
  version: '1',
  logicalOrigin: 'https://server.example',
  session: session(),
  pin: {serverId: 'srv-1', publicKey: 'A'.repeat(43), fingerprint: 'B'.repeat(43)},
  routes: {paired: ['https://server.example']},
  ...over,
});

test('a saved connection reads back; null stays empty', () => {
  assert.equal(parseRememberedServer(null), undefined);
  assert.equal(parseRememberedServer(undefined), undefined);
  const parsed = parseRememberedServer(record())!;
  assert.equal(parsed.version, '1');
  assert.equal(parsed.logicalOrigin, 'https://server.example');
  assert.equal(parsed.session.sessionFamilyId, 'fam-1');
});

test('empty, wrong-version and incomplete envelopes are refused', () => {
  for (const bad of [{}, [], 'x', 0, {version: '2'}, {version: '1'}]) {
    assert.throws(() => parseRememberedServer(bad), /Saved server connection is incomplete/);
  }
  assert.throws(() => parseRememberedServer(record({logicalOrigin: 'not a url'})));
  assert.throws(() => parseRememberedServer(record({routes: {paired: []}, pin: {serverId: 'other', publicKey: 'A'.repeat(43), fingerprint: 'B'.repeat(43)}})), /Saved server identity is incomplete/);
});

test('a pairing list longer than eight is refused; eight passes', () => {
  const nine = Array.from({length: 9}, (_, i) => `https://s${i}.example`);
  assert.throws(() => parseRememberedServer(record({routes: {paired: nine}})), /incomplete/);
  const eight = Array.from({length: 8}, (_, i) => `https://s${i}.example`);
  assert.equal(parseRememberedServer(record({routes: {paired: eight}}))!.routes.paired.length, 8);
});

test('renewal and selection ids are bounded', () => {
  assert.equal(parseRememberedServer(record({pendingRefresh: 'a'.repeat(128)}))!.pendingRefresh?.length, 128);
  for (const bad of ['', 'bad id!', 'x'.repeat(129)]) {
    assert.throws(() => parseRememberedServer(record({pendingRefresh: bad})), /renewal state is invalid/);
  }
  const selection = 'A'.repeat(32);
  assert.equal(parseRememberedServer(record({selectionId: selection}))!.selectionId, selection);
  for (const bad of ['short', 'x'.repeat(31), 'x'.repeat(33), 'bad id!'.padEnd(32, 'x')]) {
    assert.throws(() => parseRememberedServer(record({selectionId: bad})), /selection identity is invalid/);
  }
});

test('a hosted route source is kept with its account, and must be reached over HTTPS', () => {
  const hosted = {origin: 'https://account.example', accountId: 'a', key: {keyId: 'k', publicKey: 'C'.repeat(43)}};
  assert.equal(parseRememberedServer(record({hosted}))!.hosted?.accountId, 'a');
  assert.throws(() => parseRememberedServer(record({hosted: {origin: 'http://public.example', accountId: 'a', key: {keyId: 'k', publicKey: 'C'}}})));
});

test('signed route evidence is bounded and shaped', () => {
  const good = {payload: 'p'.repeat(10), signature: 's'.repeat(86)};
  assert.deepEqual(parseRememberedServer(record({routes: {paired: [], current: good}}))!.routes.current, good);
  // An empty payload survives the parse and fails later at verify time (routeBytes
  // rejects it); the saved sign-in itself stays readable.
  assert.equal(parseRememberedServer(record({routes: {paired: [], current: {payload: '', signature: 's'.repeat(86)}}}))!.routes.current?.payload, '');
  for (const bad of [
    {payload: 'p', signature: 'short'},
    {payload: 'p'.repeat(50001), signature: 's'.repeat(86)},
    'x',
  ]) {
    assert.throws(() => parseRememberedServer(record({routes: {paired: [], current: bad}})), /route evidence is incomplete/);
  }
});

test('an expired saved session still reads, a damaged one does not', () => {
  const past = session({expiresAt: '2026-01-01T00:00:00Z'});
  assert.equal(parseRememberedServer(record({session: past}))!.session.sessionFamilyId, 'fam-1');
  assert.throws(() => parseRememberedServer(record({session: {...past, sessionFamilyId: 'bad id!'}})));
});

test('raceServerInspect probes WAN concurrently past hanging LAN addresses instead of hanging sequentially', async () => {
  const lans = [
    'https://192-168-1-10.ptc-234567abcdefghijkmnp.portico.direct:32500',
    'https://192-168-1-11.ptc-234567abcdefghijkmnp.portico.direct:32500',
    'https://192-168-1-12.ptc-234567abcdefghijkmnp.portico.direct:32500',
    'https://192-168-1-13.ptc-234567abcdefghijkmnp.portico.direct:32500',
  ];
  const wan = 'https://203-0-113-9.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const startedAt = Date.now();
  const aborted: string[] = [];
  const winner = await raceServerInspect([...lans, wan], (address, signal) => {
    if (address === wan) return Promise.resolve('wan-ok');
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted.push(address); reject(new RouteError('cancelled', 'aborted')); }, {once: true});
    });
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(winner.address, wan);
  assert.equal(winner.value, 'wan-ok');
  assert.ok(elapsed < 1500, `expected fast concurrent WAN failover, took ${elapsed}ms`);
  assert.ok(aborted.length >= 1, 'hanging LAN probes were aborted once WAN won');
});

test('connectPairedServer persists all server addresses and restoreNativeSession refreshes Portico Account routes without legacy key', async () => {
  const keys = generateKeyPairSync('ed25519');
  const rawKey = keys.publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  const publicKey = rawKey.toString('base64url');
  const pin = {
    publicKey,
    serverId: 'srv_' + createHash('sha256').update('portico.server.identity.v1\0').update(rawKey).digest('base64url'),
    fingerprint: createHash('sha256').update(rawKey).digest('base64url'),
  };
  const lan = 'https://192-168-1-20.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const oldWan = 'https://198-51-100-7.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const newWan = 'https://203-0-113-55.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const signedProof = (q: {baseUrl: string; nonce: string}) => {
    const payload = Buffer.from(JSON.stringify({kind: 'portico.route-proof', version: '1', ...pin, ...q}));
    return {payload: payload.toString('base64url'), signature: sign(null, payload, keys.privateKey).toString('base64url')};
  };
  let liveOrigin = oldWan;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== liveOrigin) throw new TypeError('unreachable');
    if (url.pathname === '/v1/system/identity-proof') {
      const q = (init?.method ?? 'GET').toUpperCase() === 'GET'
        ? {baseUrl: url.searchParams.get('baseUrl') ?? url.origin, nonce: url.searchParams.get('nonce') ?? ''}
        : JSON.parse(String(init?.body));
      return new Response(JSON.stringify(signedProof(q)), {headers: {'Content-Type': 'application/json'}});
    }
    if (url.pathname === '/v1/me') {
      return new Response(JSON.stringify(me({accountId: 'a', profileId: 'p', serverId: pin.serverId, authority: 'local', role: 'owner'})), {headers: {'Content-Type': 'application/json'}});
    }
    return new Response(JSON.stringify({remote: true}), {headers: {'Content-Type': 'application/json'}});
  };
  let saved: RememberedServer | undefined;
  const storage: ServerConnectionStorage = {
    read: async () => structuredClone(saved),
    change: async update => { saved = structuredClone(update(structuredClone(saved))); },
  };
  const env = {storage, fetcher, policy: () => ({insecure: 'never' as const, platform: 'native' as const})};
  const connected = await connectPairedServer(oldWan, pin, env, new AbortController().signal, {paired: [lan, oldWan]});
  try {
    assert.deepEqual(connected.connection.getMemory().paired, [oldWan, lan]);
    const sess = session({viewer: {accountId: 'a', profileId: 'p', serverId: pin.serverId, authority: 'local', role: 'owner'}});
    await rememberNativeSession(connected.api, sess, env, {origin: 'https://web.getportico.tv', accountId: 'acc_1'});
    assert.deepEqual(saved?.routes.paired, [oldWan, lan]);
    assert.equal(saved?.hosted?.key, undefined);
  } finally {
    connected.connection.dispose();
  }

  // Server IP changes from oldWan to newWan: restoreNativeSession refreshes via Portico Services without a legacy key.
  liveOrigin = newWan;
  let refreshed = 0;
  const restored = await restoreNativeSession(env, rec => rec.hosted ? {
    origin: rec.hosted.origin,
    accountId: rec.hosted.accountId,
    request: async () => { throw new Error('serverAddresses used'); },
    serverAddresses: async () => { refreshed++; return [lan, newWan]; },
  } : undefined);
  try {
    assert.ok(restored);
    assert.equal(refreshed, 1);
    assert.equal(restored.api.getRouteConnection()?.getSnapshot().origin, newWan);
    assert.deepEqual(restored.api.getRouteConnection()?.getMemory().paired, [lan, newWan]);
  } finally {
    restored?.api.getRouteConnection()?.dispose();
  }
});
