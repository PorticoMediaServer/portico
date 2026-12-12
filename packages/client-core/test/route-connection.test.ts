import {test} from 'node:test';
import assert from 'node:assert/strict';
import {discoveredRoutes, gatewayFailure} from '../src/route-connection.ts';

const pin = {serverId: 'srv-1', publicKey: 'A'.repeat(43), fingerprint: 'fp-1'};
const now = Date.now();
const good = {
  baseUrl: 'http://192.168.1.8:32500',
  serverId: 'srv-1',
  fingerprint: 'fp-1',
  port: 32500,
  path: '/',
  expiresAt: now + 60000,
};

test('a single good record yields one LAN candidate', () => {
  assert.deepEqual(discoveredRoutes([good], pin, now), [
    {baseUrl: 'http://192.168.1.8:32500', class: 'lan', insecure: true, quality: 'probe_required', generation: '1'},
  ]);
});

test('more than 64 records yields nothing, however good', () => {
  const many = Array.from({length: 65}, () => ({...good}));
  assert.deepEqual(discoveredRoutes(many, pin, now), []);
});

test('a conflicting group contributes nothing', () => {
  // Another serverId under the same fingerprint poisons the group.
  assert.deepEqual(discoveredRoutes([good, {...good, serverId: 'other'}], pin, now), []);
  // A bad path poisons the group too.
  assert.deepEqual(discoveredRoutes([good, {...good, path: '/other'}], pin, now), []);
  // A bad port poisons the group.
  assert.deepEqual(discoveredRoutes([good, {...good, port: 0}], pin, now), []);
  assert.deepEqual(discoveredRoutes([good, {...good, port: 70000}], pin, now), []);
  // Two distinct port|path combos poison the group (otherwise plausible records included).
  assert.deepEqual(
    discoveredRoutes([good, {...good, baseUrl: 'http://192.168.1.8:32501', port: 32501}], pin, now),
    [],
  );
  // Records under other fingerprints are ignored, not poisoning.
  assert.equal(discoveredRoutes([good, {...good, fingerprint: 'other', serverId: 'other'}], pin, now).length, 1);
});

test('expiry is bounded: finite, future, within two minutes', () => {
  for (const bad of [NaN, Infinity, now, now - 1, now + 120001]) {
    assert.deepEqual(discoveredRoutes([{...good, expiresAt: bad}], pin, now), [], String(bad));
  }
  assert.equal(discoveredRoutes([{...good, expiresAt: now + 1}], pin, now).length, 1);
  assert.equal(discoveredRoutes([{...good, expiresAt: now + 120000}], pin, now).length, 1);
});

test('only private hosts with matching ports survive; duplicates collapse; max eight', () => {
  assert.deepEqual(discoveredRoutes([{...good, baseUrl: 'https://public.example:32500'}], pin, now), []);
  assert.deepEqual(discoveredRoutes([{...good, baseUrl: 'http://192.168.1.8:9999'}], pin, now), []);
  assert.deepEqual(discoveredRoutes([good, {...good}], pin, now).length, 1);
  const eight = Array.from({length: 10}, (_, i) => ({
    ...good,
    baseUrl: `http://192.168.1.${10 + i}:32500`,
    port: 32500,
  }));
  // Same port+path across distinct hosts does not poison (one combo), but output caps at 8.
  // To keep one combo, vary only the host octets while keeping port/path identical:
  // the group check uses port|path only, so 10 records share one combo and survive to the cap.
  const out = discoveredRoutes(eight, pin, now);
  assert.equal(out.length, 8);
});

test('a proxy error page for a down server is a lost route; Portico answers are not', () => {
  const res = (status: number, type?: string) => new Response(status === 204 ? null : 'x', {status, headers: type ? {'content-type': type} : {}});
  assert.equal(gatewayFailure(res(502)), true);
  assert.equal(gatewayFailure(res(503, 'text/html')), true);
  assert.equal(gatewayFailure(res(504, 'text/plain; charset=utf-8')), true);
  // Portico's own 503s (visibility_building, unavailable features) are JSON answers.
  assert.equal(gatewayFailure(res(503, 'application/json')), false);
  assert.equal(gatewayFailure(res(503, 'application/json; charset=utf-8')), false);
  // A proxy's own JSON dialect is still the proxy talking, not the server.
  assert.equal(gatewayFailure(res(503, 'application/problem+json')), true);
  assert.equal(gatewayFailure(res(502, 'application/vnd.proxy.error+json')), true);
  assert.equal(gatewayFailure(res(500)), false);
  assert.equal(gatewayFailure(res(404, 'text/html')), false);
  assert.equal(gatewayFailure(res(200, 'application/json')), false);
});

import {RouteConnection,type RouteProbeFailure} from '../src/route-connection.ts';
import {RouteError} from '../src/route-identity.ts';
// Promotion only ever moves to a secure route (P2-69), so nearby HTTPS stands in for recovered LAN.
const secureGood = {...good, baseUrl: 'https://192.168.1.8:32500'};
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('foreground activity promotes recovered LAN without blanking the ready remote route or asking Hosted', async () => {
  let local = false, hosted = 0, release!: () => void;
  const probes: string[] = [];
  const remote = 'https://remote.example';
  const connection = new RouteConnection({pin, logicalOrigin: remote, memory: {paired: [remote]},
    fresh: async () => { hosted++; throw new Error('unexpected Hosted lookup'); },
    discover: async () => local ? [{...secureGood, expiresAt: Date.now() + 60000}] : [],
    probe: async origin => { probes.push(origin); if (origin === secureGood.baseUrl) await new Promise<void>(resolve => { release = resolve; }); return pin; },
  });
  try {
    assert.equal(await connection.resolve(), remote);
    local = true;
    connection.foregroundActivity(); await tick();
    assert.equal(connection.getSnapshot().phase, 'ready');
    assert.equal(connection.getSnapshot().origin, remote);
    release(); await tick();
    assert.equal(connection.getSnapshot().origin, secureGood.baseUrl);
    assert.equal(connection.getMemory().lastGood, secureGood.baseUrl);
    assert.equal(hosted, 0);
    assert.deepEqual(probes, [remote, secureGood.baseUrl]);
  } finally { connection.dispose(); }
});

test('failed local promotion keeps the remote route and throttles repeated activity', async () => {
  let local = false, attempts = 0;
  const remote = 'https://remote.example';
  const connection = new RouteConnection({pin, logicalOrigin: remote, memory: {paired: [remote]},
    discover: async () => local ? [{...secureGood, expiresAt: Date.now() + 60000}] : [],
    probe: async origin => { if (origin !== remote) { attempts++; throw new Error('LAN still down'); } return pin; },
  });
  try {
    await connection.resolve(); local = true;
    connection.foregroundActivity(); await tick();
    connection.foregroundActivity(); await tick();
    assert.equal(attempts, 1);
    assert.equal(connection.getSnapshot().origin, remote);
    assert.equal(connection.getSnapshot().phase, 'ready');
  } finally { connection.dispose(); }
});

test('a local proof arriving after disposal cannot promote the route', async () => {
  let local = false, release!: () => void;
  const remote = 'https://remote.example';
  const connection = new RouteConnection({pin, logicalOrigin: remote, memory: {paired: [remote]},
    discover: async () => local ? [{...secureGood, expiresAt: Date.now() + 60000}] : [],
    probe: async origin => { if (origin !== remote) await new Promise<void>(resolve => { release = resolve; }); return pin; },
  });
  await connection.resolve(); local = true;
  connection.foregroundActivity(); await tick();
  connection.dispose(); release(); await tick();
  assert.equal(connection.getSnapshot().origin, remote);
});

test('leaving the foreground cancels a held LAN promotion and keeps the working route', async () => {
  let local = false, release!: () => void;
  const remote = 'https://remote.example';
  const connection = new RouteConnection({pin, logicalOrigin: remote, memory: {paired: [remote]},
    discover: async () => local ? [{...secureGood, expiresAt: Date.now() + 60000}] : [],
    probe: async origin => { if (origin !== remote) await new Promise<void>(resolve => { release = resolve; }); return pin; },
  });
  try {
    await connection.resolve(); local = true;
    connection.foregroundActivity(); await tick();
    connection.setForeground(false); release(); await tick();
    assert.equal(connection.getSnapshot().origin, remote);
    assert.equal(connection.getSnapshot().phase, 'ready');
  } finally { connection.dispose(); }
});

test('probe diagnostics keep only closed categories before the ordinary race failure', async () => {
  const failures: RouteProbeFailure[] = [], origin = 'https://remote.example';
  const error = Object.assign(new SyntaxError('private proof body'), {code: 'https://private.example/secret', stack: 'private stack'});
  const connection = new RouteConnection({pin, logicalOrigin: origin, memory: {paired: [origin]},
    probe: async () => {throw error;}, onProbeFailure: failure => failures.push(failure)});
  try {
    await assert.rejects(connection.resolve(), (failure: unknown) => failure instanceof RouteError && failure.code === 'route_unavailable');
    assert.deepEqual(failures, [{code: 'other', name: 'SyntaxError'}]);
    assert.equal(Object.isFrozen(failures[0]), true);
    assert.equal(JSON.stringify(failures).includes('private'), false);
    assert.deepEqual(Object.keys(failures[0]!).sort(), ['code', 'name']);
  } finally {connection.dispose();}
});

test('throwing diagnostic observers cannot replace identity refusal or authorize lastGood', async () => {
  const origin = 'https://remote.example', failures: RouteProbeFailure[] = [];
  const connection = new RouteConnection({pin, logicalOrigin: origin, memory: {paired: [origin], lastGood: origin},
    probe: async () => {throw new RouteError('identity_mismatch', 'private pin details');},
    onProbeFailure: failure => {failures.push(failure);throw new Error('sink failed');}});
  try {
    await assert.rejects(connection.resolve(), (failure: unknown) => failure instanceof RouteError && failure.code === 'identity_mismatch');
    assert.deepEqual(failures, [{code: 'identity_mismatch', name: 'RouteError'}]);
    assert.equal(connection.getSnapshot().origin, null);
  } finally {connection.dispose();}
});

test('late failure from a retired probe is not published to diagnostics', async () => {
  const failures: RouteProbeFailure[] = [], origin = 'https://remote.example';
  let rejectProbe!: (error: Error) => void;
  const connection = new RouteConnection({pin, logicalOrigin: origin, memory: {paired: [origin]},
    probe: () => new Promise((_resolve, reject) => {rejectProbe = reject;}), onProbeFailure: failure => failures.push(failure)});
  const running = connection.resolve();
  const stopped = assert.rejects(running, (failure: unknown) => failure instanceof RouteError && failure.code === 'cancelled');
  try {
    connection.dispose();rejectProbe(new SyntaxError('private late response'));
    await stopped;await tick();
    assert.deepEqual(failures, []);
  } finally {connection.dispose();}
});

test('non-destructive networkChanged keeps a healthy ready route alive without bumping revision or entering probing', async () => {
  const remote = 'https://remote.example';
  const phases: string[] = [];
  let probes = 0;
  const connection = new RouteConnection({
    pin, logicalOrigin: remote, memory: {paired: [remote]},
    probe: async () => { probes++; return pin; },
  });
  try {
    assert.equal(await connection.resolve(), remote);
    const readyRevision = connection.getSnapshot().revision;
    const off = connection.subscribe(() => phases.push(connection.getSnapshot().phase));
    connection.networkChanged('cell-2', {transport: 'cellular'});
    assert.equal(connection.getSnapshot().phase, 'ready');
    assert.equal(connection.getSnapshot().origin, remote);
    assert.equal(await connection.resolve(), remote);
    off();
    assert.equal(probes, 2, 'active origin was non-destructively verified once');
    assert.deepEqual(phases, [], 'healthy route never transitions to probing or bumps revision');
    assert.equal(connection.getSnapshot().revision, readyRevision);
  } finally { connection.dispose(); }
});

test('networkChanged fails over only when active origin fails liveness, and promotes LAN in parallel when moving to wifi', async () => {
  const remote = 'https://remote.example';
  const lan = 'https://192.168.1.10:32500';
  let lanUp = false, remoteUp = true;
  const seenPhases: string[] = [];
  const connection = new RouteConnection({
    pin, logicalOrigin: remote, memory: {paired: [lan, remote]},
    policy: () => ({insecure: 'never', platform: 'native'}),
    probe: async origin => {
      if (origin === lan) { if (!lanUp) throw new RouteError('route_unavailable', 'lan down'); return pin; }
      if (!remoteUp) throw new RouteError('route_unavailable', 'remote down');
      return pin;
    },
  });
  try {
    assert.equal(await connection.resolve(), remote);
    const off = connection.subscribe(() => seenPhases.push(`${connection.getSnapshot().phase}:${connection.getSnapshot().origin}`));
    // Arrive home on Wi-Fi: both remote (hairpin) and LAN are reachable; LAN promotes seamlessly.
    lanUp = true;
    connection.networkChanged('home-wifi', {transport: 'wifi'});
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('timed out waiting for wifi LAN promotion')), 2000);
      const check = () => { if (connection.getSnapshot().origin === lan) { clearTimeout(deadline); resolve(); } };
      const unsub = connection.subscribe(() => { check(); if (connection.getSnapshot().origin === lan) unsub(); });
      check();
    });
    assert.ok(!seenPhases.some(s => s.startsWith('probing:')), 'never dropped to probing while promoting to LAN');
    assert.equal(connection.getSnapshot().origin, lan);

    // Leave home to cellular: LAN fails liveness -> invalidates and fails over to remote.
    lanUp = false; remoteUp = true;
    connection.networkChanged('cellular-1', {transport: 'cellular'});
    assert.equal(await connection.resolve(), remote);
    assert.ok(seenPhases.some(s => s.startsWith('probing:')), 'dead active origin triggers failover');
    off();
  } finally { connection.dispose(); }
});

test('promoteLocal races LAN candidates in parallel and applies per-generation exponential backoff to dead routes', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const remote = 'https://remote.example';
  const dead1 = 'https://192.168.1.11:32500';
  const dead2 = 'https://192.168.1.12:32500';
  const live = 'https://192.168.1.13:32500';

  // 1. Parallel racing: two dead/hanging LAN candidates do not block a fast live 3rd LAN candidate.
  let liveUp = false;
  const startedInPromo: string[] = [];
  let inPromo = false;
  const conn1 = new RouteConnection({
    pin, logicalOrigin: remote, memory: {paired: [dead1, dead2, live, remote]},
    policy: () => ({insecure: 'never', platform: 'native'}),
    probe: async (origin, _pin, opts) => {
      if (origin === remote) return pin;
      if (inPromo) startedInPromo.push(origin);
      if (origin === live && liveUp) return pin;
      if (inPromo) {
        // Hanging dead candidates wait until aborted by parallel winner or 1.8s candidate timeout.
        await new Promise<void>((_, reject) => opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true}));
      }
      throw new RouteError('route_unavailable', 'dead');
    },
  });
  try {
    const resolving = conn1.resolve();
    for (let i = 0; i < 6; i++) { await tick(); t.mock.timers.tick(200); }
    assert.equal(await resolving, remote);
    liveUp = true; inPromo = true;
    conn1.foregroundActivity();
    await tick();
    // All 3 LAN candidates started concurrently in the same tick, and live won immediately.
    assert.equal(startedInPromo.length, 3);
    assert.equal(conn1.getSnapshot().origin, live);
  } finally { conn1.dispose(); }

  // 2. Per-generation exponential backoff for dead LAN routes away from home, reset on networkChanged.
  let lanProbes = 0;
  let allowLan = false;
  const conn2 = new RouteConnection({
    pin, logicalOrigin: remote, memory: {paired: [dead1, remote]},
    policy: () => ({insecure: 'never', platform: 'native'}),
    probe: async (origin, _pin, opts) => {
      if (origin === remote) return pin;
      lanProbes++;
      if (allowLan) return pin;
      // Hang until per-candidate timeout (~1.8s) fires.
      await new Promise<void>((_, reject) => opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'timed out')), {once: true}));
      throw new RouteError('route_unavailable', 'dead');
    },
  });
  try {
    const resolving = conn2.resolve();
    await tick();
    t.mock.timers.tick(200);
    await tick();
    assert.equal(await resolving, remote);
    lanProbes = 0;

    // Attempt 1: dead1 times out at 1.8s -> backed off for 120s.
    conn2.foregroundActivity();
    await tick();
    assert.equal(lanProbes, 1);
    t.mock.timers.tick(1800);
    await tick();

    // At +65s (past 60s promotion throttle, still inside 120s backoff): dead1 must NOT be probed.
    t.mock.timers.tick(65_000);
    conn2.foregroundActivity();
    await tick();
    assert.equal(lanProbes, 1, 'dead LAN route stays skipped inside 120s backoff');

    // At +125s total (past 120s backoff): attempt 2 runs and fails -> backed off for 240s.
    t.mock.timers.tick(60_000);
    conn2.foregroundActivity();
    await tick();
    assert.equal(lanProbes, 2, 'dead LAN route retried once backoff elapsed');
    t.mock.timers.tick(1800);
    await tick();

    // At +130s after attempt 2 (past 60s throttle & old 120s interval, inside doubled 240s backoff): skipped.
    t.mock.timers.tick(130_000);
    conn2.foregroundActivity();
    await tick();
    assert.equal(lanProbes, 2, 'exponential backoff doubled to 240s after second failure');

    // Genuine network change clears silentRoutes immediately and promotes LAN.
    allowLan = true;
    conn2.networkChanged('home-wifi-new', {transport: 'wifi'});
    await tick();
    assert.equal(lanProbes, 3, 'network change resets dead-route backoff immediately');
    assert.equal(conn2.getSnapshot().origin, dead1);
  } finally { conn2.dispose(); }
});

test('freshly refreshed Hosted routes get a guaranteed >=4s probe window instead of starving at 8.5s race deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const stale = 'https://198-51-100-7.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const freshOrigin = 'https://203-0-113-42.ptc-234567abcdefghijkmnp.portico.direct:32500';
  let freshProbeStartedAt: number | undefined;
  let freshProbeResolved = false;

  const connection = new RouteConnection({
    pin, logicalOrigin: stale, memory: {paired: [stale]},
    policy: () => ({insecure: 'never', platform: 'native'}),
    freshAfterMs: 3000,
    fresh: async signal => {
      // Hosted refresh takes 4.5s (arrives at t=7500ms, only 1s before the original 8.5s race deadline).
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 4500);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, {once: true});
      });
      return [freshOrigin];
    },
    probe: async (origin, _pin, opts) => {
      if (origin === stale) {
        await new Promise<void>((_, reject) => opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'stale')), {once: true}));
        throw new RouteError('route_unavailable', 'stale');
      }
      freshProbeStartedAt = Date.now();
      // Fresh route probe takes 3s (finishes at t=10.5s, well past original 8.5s deadline, within >=4s window).
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 3000);
        opts?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new RouteError('cancelled', 'aborted')); }, {once: true});
      });
      freshProbeResolved = true;
      return pin;
    },
  });
  try {
    const resolving = connection.resolve();
    await tick();
    // Advance to t=3000ms: triggers fresh().
    t.mock.timers.tick(3000); await tick();
    // Advance to t=7500ms: fresh() resolves with freshOrigin, extending deadline >= 4s.
    t.mock.timers.tick(4500); await tick();
    assert.ok(freshProbeStartedAt !== undefined, 'fresh Hosted route started probing immediately');
    // Pass the original 8500ms mark (t=9000ms): must NOT have starved!
    t.mock.timers.tick(1500); await tick();
    assert.equal(freshProbeResolved, false);
    // Complete fresh route probe at t=10500ms.
    t.mock.timers.tick(1500); await tick();
    assert.equal(await resolving, freshOrigin);
    assert.equal(freshProbeResolved, true);
  } finally { connection.dispose(); }
});

test('advisory connection hints from identity-proof seed RouteConnection facts and skip extra readConnection RTT', async () => {
  const remote = 'https://remote.example';
  let readConnectionCalls = 0;
  const conn = new RouteConnection({
    pin, logicalOrigin: remote, memory: {paired: [remote]},
    readConnection: async () => { readConnectionCalls++; return {remote: false}; },
    probe: async () => ({...pin, connection: {atHome: true, secureConnections: 'preferred'}}),
  });
  try {
    assert.equal(await conn.resolve(), remote);
    await tick();
    assert.equal(readConnectionCalls, 0, 'advisory hints from proof must skip extra readConnection RTT');
    assert.equal(conn.getSnapshot().remote, false);
    assert.equal(conn.getMemory().policy?.secureConnections, 'preferred');
  } finally { conn.dispose(); }

  // Plain-HTTP nearby LAN route also skips confirmLocal when proof reports atHome: true.
  let lanReads = 0;
  const lanConn = new RouteConnection({
    pin, logicalOrigin: good.baseUrl,
    policy: () => ({insecure: 'local', platform: 'native'}),
    discover: async () => [{...good, expiresAt: Date.now() + 60000}],
    readConnection: async () => { lanReads++; return {remote: false}; },
    probe: async () => ({...pin, connection: {atHome: true, secureConnections: 'preferred'}}),
  });
  try {
    assert.equal(await lanConn.resolve(), good.baseUrl);
    await tick();
    assert.equal(lanReads, 0, 'plain-HTTP LAN confirmation uses advisory atHome hint without extra RTT');
    assert.equal(lanConn.getSnapshot().remote, false);
  } finally { lanConn.dispose(); }

  // Advisory secureConnections: required rejects plain-HTTP routes immediately without extra RTT.
  let reqReads = 0;
  const reqConn = new RouteConnection({
    pin, logicalOrigin: good.baseUrl, memory: {paired: [good.baseUrl]},
    policy: () => ({insecure: 'local', platform: 'native'}),
    readConnection: async () => { reqReads++; return {remote: false}; },
    probe: async () => ({...pin, connection: {atHome: false, secureConnections: 'required'}}),
  });
  try {
    await assert.rejects(reqConn.resolve(), (e: unknown) => e instanceof RouteError && e.code === 'secure_connection_required');
    assert.equal(reqReads, 0);
    assert.equal(reqConn.getMemory().policy?.secureConnections, 'required');
  } finally { reqConn.dispose(); }
});

test('P0-1: fresh() array refresh tags refreshed routes as listed across follow-up races and promotions', async () => {
  const initialHttps = 'https://203-0-113-1.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const freshHttps = 'https://203-0-113-2.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const listedLanHttp = 'http://192.168.1.44:32500';
  const listedWanHttp = 'http://203.0.113.44:32500';
  const probedNever: string[] = [];
  let freshHttpsUp = true;

  const neverConn = new RouteConnection({
    pin,
    logicalOrigin: initialHttps,
    memory: {paired: [initialHttps], pairedSource: 'listed'},
    policy: () => ({insecure: 'never', platform: 'native'}),
    fresh: async () => [listedLanHttp, listedWanHttp, freshHttps],
    probe: async origin => {
      probedNever.push(origin);
      if (origin === freshHttps && freshHttpsUp) return pin;
      throw new RouteError('route_unavailable', 'down');
    },
  });
  try {
    assert.equal(await neverConn.resolve(), freshHttps);
    assert.ok(!probedNever.some(o => o.startsWith('http:')), 'fresh() array refresh must never probe listed HTTP under insecure=never');
    // Follow-up promotion check must also treat remembered list as listed, never typed.
    neverConn.foregroundActivity();
    await tick();
    assert.ok(!probedNever.some(o => o.startsWith('http:')), 'probeBetterCandidates must never probe listed HTTP under insecure=never');
    // Follow-up recovery race after freshHttps goes down must still refuse listed HTTP origins.
    freshHttpsUp = false;
    await assert.rejects(neverConn.recover(), (e: unknown) => e instanceof RouteError && e.code === 'route_unavailable');
    assert.ok(!probedNever.some(o => o.startsWith('http:')), 'subsequent recover() must not promote rememberPairedList origins to typed');
  } finally {
    neverConn.dispose();
  }

  // Under insecure=local, a refreshed listed LAN HTTP route requires local confirmation on subsequent races.
  let confirmRemote = true;
  const localProbed: string[] = [];
  const localConn = new RouteConnection({
    pin,
    logicalOrigin: initialHttps,
    memory: {paired: [initialHttps], pairedSource: 'listed'},
    policy: () => ({insecure: 'local', platform: 'native'}),
    readConnection: async () => ({remote: confirmRemote}),
    fresh: async () => [listedWanHttp, listedLanHttp],
    probe: async origin => {
      localProbed.push(origin);
      if (origin === initialHttps) throw new RouteError('route_unavailable', 'old down');
      return pin;
    },
  });
  try {
    await assert.rejects(localConn.resolve(), (e: unknown) => e instanceof RouteError && e.code === 'insecure_route_unconfirmed');
    assert.ok(!localProbed.includes(listedWanHttp), 'listed WAN HTTP must never be probed under insecure=local');
    // Subsequent recover() after rememberPairedList must still require local confirmation.
    await assert.rejects(localConn.recover(), (e: unknown) => e instanceof RouteError && e.code === 'insecure_route_unconfirmed');
    confirmRemote = false;
    assert.equal(await localConn.recover(), listedLanHttp);
    assert.equal(localConn.getSnapshot().remote, false);
  } finally {
    localConn.dispose();
  }
});

test('A4 Live Bug #1: fresh() array refresh prunes revoked held, relayHeld, and derived HTTP origins', async () => {
  // 1. Revoked held insecure origin must not survive when fresh() returns an array without it.
  const revokedHttp = 'http://192.168.1.91:32500';
  const slowHttps = 'https://198-51-100-91.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const freshHttps = 'https://203-0-113-91.ptc-234567abcdefghijkmnp.portico.direct:32500';
  let releaseFresh!: () => void;
  let releaseSlow!: () => void;
  let freshFails = true;
  const runHeldCase = async (shouldFreshFail: boolean) => {
    freshFails = shouldFreshFail;
    const conn = new RouteConnection({
      pin,
      logicalOrigin: slowHttps,
      memory: {paired: [revokedHttp, slowHttps], pairedSource: 'listed'},
      freshAfterMs: 20,
      policy: () => ({insecure: 'local', platform: 'native'}),
      readConnection: async () => ({remote: false}),
      fresh: () => new Promise<readonly string[]>(resolve => { releaseFresh = () => resolve([freshHttps]); }),
      probe: async (origin, _pin, opts) => {
        if (origin === revokedHttp) return pin;
        if (origin === slowHttps) {
          await new Promise<void>((_, reject) => {
            releaseSlow = () => reject(new RouteError('route_unavailable', 'slow failed'));
            opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
          });
        }
        if (origin === freshHttps) {
          if (freshFails) throw new RouteError('route_unavailable', 'fresh failed');
          return pin;
        }
        throw new RouteError('route_unavailable', 'unexpected ' + origin);
      },
    });
    try {
      const resolving = conn.resolve();
      await new Promise(r => setTimeout(r, 70));
      releaseFresh();
      releaseSlow?.();
      if (shouldFreshFail) {
        await assert.rejects(resolving, (e: unknown) => e instanceof RouteError && e.code === 'route_unavailable');
      } else {
        assert.equal(await resolving, freshHttps);
      }
    } finally {
      conn.dispose();
    }
  };
  await runHeldCase(true);
  await runHeldCase(false);

  // 2. Revoked relayHeld origin must not survive when fresh() returns an array without it.
  const revokedRelay = 'https://relay.ptc-234567abcdefghijkmnp.portico.direct';
  const nearbyDirect = 'https://192.168.1.92:32500';
  const freshDirect = 'https://203-0-113-92.ptc-234567abcdefghijkmnp.portico.direct:32500';
  let releaseDiscover!: () => void;
  let releaseRelayFresh!: () => void;
  let releaseRelayProbe!: () => void;
  let releaseNearbyProbe!: () => void;
  const relayConn = new RouteConnection({
    pin,
    logicalOrigin: revokedRelay,
    memory: {paired: [revokedRelay], pairedSource: 'listed'},
    freshAfterMs: 25,
    policy: () => ({insecure: 'never', platform: 'native'}),
    discover: () => new Promise(resolve => {
      releaseDiscover = () => resolve([{...good, baseUrl: nearbyDirect, expiresAt: Date.now() + 60000}]);
    }),
    fresh: () => new Promise<readonly string[]>(resolve => {
      releaseRelayFresh = () => resolve([freshDirect]);
    }),
    probe: async (origin, _pin, opts) => {
      if (origin === revokedRelay) {
        await new Promise<void>(resolve => { releaseRelayProbe = resolve; });
        return pin;
      }
      if (origin === nearbyDirect) {
        await new Promise<void>((_, reject) => {
          releaseNearbyProbe = () => reject(new RouteError('route_unavailable', 'nearby failed'));
          opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
        });
      }
      if (origin === freshDirect) throw new RouteError('route_unavailable', 'fresh direct failed');
      throw new RouteError('route_unavailable', 'unexpected ' + origin);
    },
  });
  try {
    const resolving = relayConn.resolve();
    await tick();
    // Relay starts because no direct candidate is queued yet; then nearby direct arrives before relay resolves,
    // so relay completion lands in relayHeld instead of finishing immediately.
    releaseDiscover();
    await new Promise(r => setTimeout(r, 40));
    releaseRelayProbe();
    await tick();
    // Now fresh() revokes revokedRelay, and both freshDirect and nearbyDirect fail: revokedRelay must NOT win!
    releaseRelayFresh();
    await tick();
    releaseNearbyProbe();
    await assert.rejects(resolving, (e: unknown) => e instanceof RouteError && e.code === 'route_unavailable');
  } finally {
    relayConn.dispose();
  }

  // 3. Revoked derived plain-HTTP twin of an old LAN portico.direct name must not survive fresh() array refresh.
  const oldLanDirect = 'https://192-168-1-93.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const derivedOldLan = 'http://192.168.1.93:32500';
  const slowWan = 'https://198-51-100-93.ptc-234567abcdefghijkmnp.portico.direct:32500';
  const newWanOnly = 'https://203-0-113-93.ptc-234567abcdefghijkmnp.portico.direct:32500';
  let releaseDerivedFresh!: () => void;
  let releaseSlowWan!: () => void;
  const derivedConn = new RouteConnection({
    pin,
    logicalOrigin: slowWan,
    memory: {paired: [oldLanDirect, slowWan], pairedSource: 'listed'},
    freshAfterMs: 20,
    policy: () => ({insecure: 'local', platform: 'native'}),
    readConnection: async () => ({remote: false}),
    fresh: () => new Promise<readonly string[]>(resolve => { releaseDerivedFresh = () => resolve([newWanOnly]); }),
    probe: async (origin, _pin, opts) => {
      if (origin === oldLanDirect) throw new RouteError('route_unavailable', 'dns rebind');
      if (origin === derivedOldLan) return pin;
      if (origin === slowWan) {
        await new Promise<void>((_, reject) => {
          releaseSlowWan = () => reject(new RouteError('route_unavailable', 'slow wan failed'));
          opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
        });
      }
      if (origin === newWanOnly) throw new RouteError('route_unavailable', 'new wan failed');
      throw new RouteError('route_unavailable', 'unexpected ' + origin);
    },
  });
  try {
    const resolving = derivedConn.resolve();
    await new Promise(r => setTimeout(r, 70));
    releaseDerivedFresh();
    releaseSlowWan?.();
    await assert.rejects(resolving, (e: unknown) => e instanceof RouteError && e.code === 'route_unavailable');
  } finally {
    derivedConn.dispose();
  }
});

test('P0-1 property test: randomized listed candidate sets and fresh() array refreshes satisfy security & revocation invariants', async () => {
  // Deterministic Mulberry32 PRNG so failures are reproducible.
  let seed = 0x51a7b1c;
  const nextInt = (max: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % max);
  };
  const shuffle = <T,>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(i + 1);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  };
  const ns = 'ptc-234567abcdefghijkmnp.portico.direct';
  const pool = [
    'http://192.168.1.10:32500',
    'http://192.168.1.11:32500',
    'http://203.0.113.10:32500',
    'http://198.51.100.11:32500',
    `https://192-168-1-10.${ns}:32500`,
    `https://203-0-113-10.${ns}:32500`,
    `https://198-51-100-11.${ns}:32500`,
    `https://relay.${ns}`,
  ];
  const wanHttpSet = new Set(['http://203.0.113.10:32500', 'http://198.51.100.11:32500']);

  for (let trial = 0; trial < 40; trial++) {
    const mode = trial % 3 === 0 ? 'never' : trial % 3 === 1 ? 'local' : 'revoke';
    const initialSet = shuffle(pool).slice(0, 2 + nextInt(4));
    const refreshedSet = shuffle(pool).slice(0, 1 + nextInt(4));
    const reachable = new Set(pool.filter(() => nextInt(2) === 1));
    const confirmMode = nextInt(3); // 0: remote=false, 1: remote=true, 2: unconfirmed {}

    if (mode === 'never') {
      const probed: string[] = [];
      const conn = new RouteConnection({
        pin,
        logicalOrigin: initialSet[0]!,
        memory: {paired: initialSet, pairedSource: 'listed'},
        freshAfterMs: 5,
        policy: () => ({insecure: 'never', platform: 'native'}),
        fresh: async () => refreshedSet,
        probe: async origin => {
          probed.push(origin);
          if (reachable.has(origin)) return pin;
          throw new RouteError('route_unavailable', 'down');
        },
      });
      try {
        const chosen = await conn.resolve().catch(() => null);
        assert.ok(!probed.some(o => o.startsWith('http:')), `trial ${trial}: insecure=never probed HTTP: ${probed.join(', ')}`);
        if (chosen !== null) assert.ok(chosen.startsWith('https:'), `trial ${trial}: insecure=never chose HTTP: ${chosen}`);
        // Second race after rememberPairedList must still probe zero HTTP origins.
        const beforeRecover = probed.length;
        const recovered = await conn.recover().catch(() => null);
        assert.ok(!probed.slice(beforeRecover).some(o => o.startsWith('http:')), `trial ${trial}: post-refresh recover probed HTTP`);
        if (recovered !== null) assert.ok(recovered.startsWith('https:'), `trial ${trial}: post-refresh recover chose HTTP`);
      } finally {
        conn.dispose();
      }
    } else if (mode === 'local') {
      const probed: string[] = [];
      const conn = new RouteConnection({
        pin,
        logicalOrigin: initialSet[0]!,
        memory: {paired: initialSet, pairedSource: 'listed'},
        freshAfterMs: 5,
        policy: () => ({insecure: 'local', platform: 'native'}),
        readConnection: async () => confirmMode === 0 ? {remote: false} : confirmMode === 1 ? {remote: true} : {},
        fresh: async () => refreshedSet,
        probe: async origin => {
          probed.push(origin);
          if (reachable.has(origin)) return pin;
          throw new RouteError('route_unavailable', 'down');
        },
      });
      try {
        const chosen = await conn.resolve().catch(() => null);
        assert.ok(!probed.some(o => wanHttpSet.has(o)), `trial ${trial}: insecure=local probed listed WAN HTTP: ${probed.join(', ')}`);
        if (chosen?.startsWith('http:')) {
          assert.equal(confirmMode, 0, `trial ${trial}: listed HTTP ${chosen} won without local confirmation (mode=${confirmMode})`);
          assert.equal(conn.getSnapshot().remote, false);
        }
      } finally {
        conn.dispose();
      }
    } else {
      // Revocation property: initial has a fast HTTP/relay candidate plus a hanging HTTPS candidate;
      // fresh() revokes the initial candidates and returns a disjoint refreshedSet.
      const revokedCandidates = ['http://192.168.1.10:32500', `https://relay.${ns}`];
      const slowAnchor = `https://198-51-100-11.${ns}:32500`;
      const disjointFresh = shuffle([`https://203-0-113-10.${ns}:32500`, 'http://192.168.1.11:32500']).slice(0, 1 + nextInt(2));
      let releaseFresh!: () => void;
      let releaseSlow!: () => void;
      let freshReleased = false;
      const conn = new RouteConnection({
        pin,
        logicalOrigin: slowAnchor,
        memory: {paired: [...revokedCandidates, slowAnchor], pairedSource: 'listed'},
        freshAfterMs: 5,
        policy: () => ({insecure: 'local', platform: 'native'}),
        readConnection: async () => ({remote: false}),
        fresh: () => new Promise<readonly string[]>(resolve => {
          releaseFresh = () => { freshReleased = true; resolve(disjointFresh); };
        }),
        probe: async (origin, _pin, opts) => {
          if (origin === slowAnchor) {
            await new Promise<void>((_, reject) => {
              releaseSlow = () => reject(new RouteError('route_unavailable', 'slow failed'));
              opts?.signal?.addEventListener('abort', () => reject(new RouteError('cancelled', 'aborted')), {once: true});
            });
          }
          if (revokedCandidates.includes(origin)) return pin;
          if (disjointFresh.includes(origin) && reachable.has(origin)) return pin;
          throw new RouteError('route_unavailable', 'down');
        },
      });
      try {
        const resolving = conn.resolve();
        await new Promise(r => setTimeout(r, 20));
        releaseFresh();
        releaseSlow?.();
        const chosen = await resolving.catch(() => null);
        assert.equal(freshReleased, true);
        if (chosen !== null) {
          assert.ok(disjointFresh.includes(chosen), `trial ${trial}: revoked candidate ${chosen} won instead of ${disjointFresh.join(', ')}`);
        }
      } finally {
        conn.dispose();
      }
    }
  }
});
