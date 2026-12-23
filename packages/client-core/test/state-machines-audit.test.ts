import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpLocalApi, type LocalSession} from '../src/http.ts';
import {Outbox, OutboxWaiting, type OutboxEntry, type OutboxScope} from '../src/outbox.ts';
import {RouteConnection} from '../src/route-connection.ts';
import {RouteError, type VerifiedRoutes} from '../src/route-identity.ts';
import {LocalSessionRefresher} from '../src/session-refresh.ts';
import {ViewerService} from '../src/viewer-service.ts';
import {parseLocalSession} from '../src/local-session.ts';
import {DownloadsService, downloadPreparation, downloadedBundle} from '../src/downloads-service.ts';
import {askForDownload, keepDownloadsInStep, type DownloadHoldings} from '../src/device-downloads.ts';
import {defaultSelection} from '../src/playback-v1/options.ts';
import type {PlaybackOptions} from '../src/playback-v1/types.ts';
import {RoomFollower, RoomSessionService, type RoomPlayer} from '../src/room-session.ts';
import {HOUR_MS, SLOT_MS, localDayStart, rulerTicks, zoneOffset} from '../src/guide/time.ts';
import {nextChange, nowNext} from '../src/guide/now-next.ts';
import {readPlayerGuide} from '../src/guide/player-guide.ts';
import {nowNextProgrammes} from '../src/presentation/mini-guide.ts';
import {SearchService, searchQueryProblem} from '../src/search.ts';
import {searchChipOffered, searchGroupLabel} from '../src/presentation/search-model.ts';
import {channelArtMark, channelMonograms} from '../src/presentation/kit-model/channels.ts';
import {SearchOnNowController} from '../src/search-on-now.ts';
import {createLocalDeviceApprovalTransport} from '../src/query/connection-operations.ts';
import {readPlaybackCatalogueItem} from '../src/query/catalogue-reads.ts';
import {readPlaybackItemBounded} from '../src/query/playback-item.ts';
import {OwnerAppLogsSource} from '../src/server-admin/owner-app-logs.ts';
import {createAttachmentDownloadPort} from '../src/attachment-download.ts';
import {capacityRetryHttp} from '../src/playback-v1/web-capacity-retry.ts';
import {upNextCountdown, upNextOffer} from '../src/up-next.ts';
import {downloaded, request as makeDownloadRequest} from './helpers/downloads-next.ts';

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const pin = {serverId: 'srv-1', publicKey: 'A'.repeat(43), fingerprint: 'fp-1'};

// ── Area 1: Connection, Session, Transport & Outbox ──────────────────────────────────────────────────

test('HttpLocalApi.request forwards Idempotency-Key and protocol headers on outbox routes', async () => {
  const captured: {url: string; method: string; headers: Record<string, string>}[] = [];
  const api = new HttpLocalApi('https://portico.test', 'tok_1', async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    captured.push({url: String(input), method: init?.method ?? 'GET', headers});
    return new Response(JSON.stringify({id: 'dl_1'}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  const stored = new Map<string, OutboxEntry>();
  const outbox = api.configureOutbox({
    list: async () => [...stored.values()],
    put: async entry => { stored.set(entry.id, entry); },
    delete: async id => { stored.delete(id); },
  });
  api.setOutboxSession({
    accessToken: 'tok_1',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    authorizationHorizon: new Date(Date.now() + 86_400_000).toISOString(),
    sessionFamilyId: 'fam_1',
    tokenGeneration: '1',
    viewer: {accountId: 'a1', profileId: 'p1', serverId: 'srv_1', authority: 'local', role: 'owner'},
  } as LocalSession);
  try {
    await api.request('/v1/downloads', 'POST', {itemId: 'itm_1', quality: 'original'}, undefined, {
      headers: {'Idempotency-Key': 'caller-key-123', 'If-Match': '"etag-7"'},
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.headers['idempotency-key'], 'caller-key-123');
    assert.equal(captured[0]!.headers['if-match'], '"etag-7"');
  } finally {
    outbox.dispose();
  }
});

test('RouteConnection clears revoked held and relayHeld candidates when fresh() installs newer VerifiedRoutes', async () => {
  const revokedHttp = 'http://192.168.1.50:32500';
  const slowHttps = 'https://slow.example:32500';
  const freshHttps = 'https://fresh.example:32500';
  let releaseSlow!: () => void;
  let releaseFresh!: () => void;
  let freshStarted!: () => void;
  const freshReady = new Promise<void>(resolve => { freshStarted = resolve; });
  let revokedProbed!: () => void;
  const revokedReady = new Promise<void>(resolve => { revokedProbed = resolve; });
  const baseMs = Date.now();
  const verified = (generation: string, candidates: VerifiedRoutes['document']['candidates']): VerifiedRoutes => ({
    envelope: {payload: 'p', signature: 's'},
    document: {
      ...pin,
      kind: 'portico.routes',
      version: '1',
      audience: 'app',
      name: 'Home',
      policyRevision: 1,
      claimGeneration: '1',
      credentialGeneration: '1',
      generation,
      candidates,
      issuedAt: new Date(baseMs + Number(generation) * 1000).toISOString(),
      expiresAt: new Date(baseMs + 3_600_000).toISOString(),
      algorithm: 'Ed25519',
      keyId: 'k1',
    },
  });
  const freshDoc = verified('2', [{baseUrl: freshHttps, class: 'public', insecure: false, quality: 'reachable', generation: '2'}]);
  const connection = new RouteConnection({
    pin,
    logicalOrigin: freshHttps,
    memory: {
      paired: [],
      current: verified('1', [
        {baseUrl: revokedHttp, class: 'lan', insecure: true, quality: 'reachable', generation: '1'},
        {baseUrl: slowHttps, class: 'public', insecure: false, quality: 'reachable', generation: '1'},
      ]),
    },
    freshAfterMs: 25,
    policy: () => ({insecure: 'local', platform: 'native'}),
    readConnection: async () => ({remote: false, secureConnections: 'preferred'}),
    fresh: () => new Promise<VerifiedRoutes>(resolve => {
      releaseFresh = () => resolve(freshDoc);
      freshStarted();
    }),
    probe: async (origin, _pin, options) => {
      if (origin === revokedHttp) {
        revokedProbed();
        return pin;
      }
      if (origin === slowHttps) {
        await new Promise<void>((_, reject) => {
          releaseSlow = () => reject(new Error('slow failed'));
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
        });
      }
      if (origin === freshHttps) return pin;
      throw new Error('unexpected origin ' + origin);
    },
  });
  try {
    const resolving = connection.resolve();
    // Wait until revokedHttp succeeds (held while slowHttps is pending) and fresh() starts.
    await Promise.all([revokedReady, freshReady]);
    await new Promise(r => setTimeout(r, 15));
    releaseFresh();
    releaseSlow?.();
    const winner = await resolving;
    assert.equal(winner, freshHttps, 'revoked held HTTP origin must not win after fresh VerifiedRoutes drops it');
  } finally {
    connection.dispose();
  }
});

test('RouteConnection scopes confirmedLocal per race and aborts refreshFacts on invalidate/dispose', async () => {
  const httpA = 'http://192.168.1.10:32500';
  const httpB = 'http://192.168.1.11:32500';
  const httpsLan = 'https://192.168.1.12:32500';
  let releaseHttps!: () => void;
  let httpsStarted!: () => void;
  const httpsReady = new Promise<void>(resolve => { httpsStarted = resolve; });
  const connection = new RouteConnection({
    pin,
    logicalOrigin: httpsLan,
    memory: {paired: [httpA, httpB, httpsLan]},
    policy: () => ({insecure: 'local', platform: 'native'}),
    readConnection: async () => ({remote: false}),
    probe: async (origin, _pin, options) => {
      if (origin === httpA) return pin;
      if (origin === httpB) { await new Promise(r => setTimeout(r, 15)); return pin; }
      httpsStarted();
      await new Promise<void>((_, reject) => {
        releaseHttps = () => reject(new Error('down'));
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
      });
      return pin;
    },
  });
  try {
    const resolving = connection.resolve();
    await httpsReady;
    await new Promise(r => setTimeout(r, 40));
    releaseHttps();
    const winner = await resolving;
    assert.equal(winner, httpA);
    assert.equal(connection.getSnapshot().remote, false, 'httpA stays confirmedLocal even after httpB also confirmed in the same race');
  } finally {
    connection.dispose();
  }

  // Verify refreshFacts aborts on dispose() when reading connection facts for an HTTPS route.
  const httpsRemote = 'https://remote.example:32500';
  const factsAborted: AbortSignal[] = [];
  const conn2 = new RouteConnection({
    pin,
    logicalOrigin: httpsRemote,
    memory: {paired: [httpsRemote]},
    readConnection: async (_origin, signal) => {
      factsAborted.push(signal);
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), {once: true}); });
      return {remote: true};
    },
    probe: async () => pin,
  });
  assert.equal(await conn2.resolve(), httpsRemote);
  assert.equal(factsAborted.length, 1);
  assert.equal(factsAborted[0]!.aborted, false);
  conn2.dispose();
  assert.equal(factsAborted[0]!.aborted, true, 'in-flight refreshFacts request must abort on dispose');
});

test('LocalSessionRefresher clears flight before callbacks and runs one reactive refresh if 401 joined a no-op proactive flight', async () => {
  const clock = Date.parse('2026-10-13T12:00:00.000Z');
  const session: LocalSession = {
    accessToken: 'access_1',
    expiresAt: new Date(clock + 60_000).toISOString(),
    authorizationHorizon: new Date(clock + 86_400_000).toISOString(),
    sessionFamilyId: 'fam',
    tokenGeneration: '1',
    viewer: {accountId: 'a', profileId: 'p', serverId: 'srv', authority: 'local', role: 'member'},
  } as LocalSession;

  let releaseProactive!: (s: LocalSession) => void;
  const calls: (string | undefined)[] = [];
  let sawWaitingInsideErrorListener = false;

  const refresher = new LocalSessionRefresher({
    env: {storage: {} as never},
    session,
    api: {request: async () => { throw new Error('unused'); }, setAccessToken: () => {}, setAuthRecovery: () => {}} as never,
    now: () => clock,
    setTimer: () => 1,
    clearTimer: () => {},
    refresh: async opts => {
      calls.push(opts.rejected);
      if (calls.length === 1) {
        return new Promise<LocalSession>(resolve => { releaseProactive = resolve; });
      }
      return {...session, accessToken: 'access_2', tokenGeneration: '2', expiresAt: new Date(clock + 900_000).toISOString()};
    },
  });
  try {
    // Trigger proactive flight via wake() (expiresIn 60s <= lead 120s).
    refresher.wake();
    assert.deepEqual(calls, [undefined]);
    // Two concurrent 401s join the in-flight proactive refresh.
    const r1 = refresher.recover('access_1');
    const r2 = refresher.recover('access_1');
    // Proactive refresh resolves with the unchanged token (as if store thought it was still fresh).
    releaseProactive({...session});
    const [t1, t2] = await Promise.all([r1, r2]);
    assert.equal(t1, 'access_2');
    assert.equal(t2, 'access_2');
    assert.deepEqual(calls, [undefined, 'access_1'], 'both 401s share a single reactive refresh after proactive no-op');
  } finally {
    refresher.stop();
  }

  // Verify flight is already cleared before failed() publishes retrying, so re-entrant recover() honours waiting().
  let failCalls = 0;
  let retryRefresher!: LocalSessionRefresher;
  retryRefresher = new LocalSessionRefresher({
    env: {storage: {} as never},
    session,
    api: {request: async () => { throw new Error('unused'); }, setAccessToken: () => {}, setAuthRecovery: () => {}} as never,
    now: () => clock,
    random: () => 0,
    setTimer: () => 1,
    clearTimer: () => {},
    refresh: async () => { failCalls++; throw new Error('transient'); },
  });
  retryRefresher.subscribe(() => {
    if (retryRefresher.getSnapshot().phase === 'retrying') {
      void retryRefresher.recover('access_1').then(tok => { sawWaitingInsideErrorListener = tok === undefined; });
    }
  });
  try {
    assert.equal(await retryRefresher.recover('access_1'), undefined);
    await settle();
    assert.equal(failCalls, 1, 're-entrant recover inside retrying listener did not launch a second refresh');
    assert.equal(sawWaitingInsideErrorListener, true);
  } finally {
    retryRefresher.stop();
  }
});

test('Outbox cleans up abort listeners, avoids coalescing resurrection race, and respects madeAgoMs ordering', async () => {
  const scope: OutboxScope = {serverId: 'srv', authority: 'local', accountId: 'a', profileId: 'p'};
  const disk = new Map<string, OutboxEntry>();
  let removedListeners = 0;

  const outbox = new Outbox({
    store: {
      list: async () => [...disk.values()],
      put: async e => { disk.set(e.id, structuredClone(e)); },
      delete: async id => { disk.delete(id); },
    },
    scope: () => scope,
    send: async () => ({status: 200}),
    onDropped: () => {},
  });
  try {
    const controller = new AbortController();
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') removedListeners++;
      return origRemove(type, listener, opts);
    }) as typeof controller.signal.removeEventListener;

    const answer = await outbox.add({id: 'k1', method: 'PUT', path: '/v1/items/m1/personal-state', body: {watched: true}}, controller.signal);
    assert.equal(answer.status, 200);
    assert.equal(removedListeners, 1, 'abort listener is detached after normal settlement');
  } finally {
    outbox.dispose();
  }

  // Backdated offline edit (older effective timestamp via madeAgoMs) must not coalesce away a genuinely newer queued edit.
  const offlineDisk = new Map<string, OutboxEntry>();
  let wall = 100_000;
  const offline = new Outbox({
    store: {
      list: async () => [...offlineDisk.values()],
      put: async e => { offlineDisk.set(e.id, structuredClone(e)); },
      delete: async id => { offlineDisk.delete(id); },
    },
    wallNow: () => wall,
    scope: () => scope,
    send: async () => { throw new TypeError('offline'); },
    onDropped: () => {},
  });
  try {
    await assert.rejects(offline.add({id: 'newer', method: 'PUT', path: '/v1/items/m1/personal-state', body: {watched: true, madeAgoMs: 0}}), OutboxWaiting);
    wall += 1000;
    // Made 60 seconds ago (effective time 41_000 < 100_000): must NOT delete `newer`!
    await assert.rejects(offline.add({id: 'backdated', method: 'PUT', path: '/v1/items/m1/personal-state', body: {watched: false, madeAgoMs: 60_000}}), OutboxWaiting);
    assert.equal(offlineDisk.has('newer'), true, 'newer queued edit survives a backdated write');
    assert.equal(offlineDisk.has('backdated'), true);
  } finally {
    offline.dispose();
  }
});

test('ViewerService.rotate validates tokenGeneration cleanly and rejects conflicting tokens at the same generation', () => {
  const base = parseLocalSession({
    accessToken: 'access_1',
    refreshToken: 'refresh_000000000001',
    deviceId: 'dev_1',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    sessionId: 'fam_1',
    tokenGeneration: '2',
    sessionExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    viewer: {accountId: 'a1', profileId: 'p1', serverId: 'srv_1', role: 'owner'},
  });
  const viewers = new ViewerService();
  viewers.select('https://portico.test', base);

  // Malformed tokenGeneration throws a validation error (not raw BigInt SyntaxError).
  assert.throws(() => viewers.rotate({...base, tokenGeneration: 'not-a-number'}), err => !(err instanceof SyntaxError));
  // Equal generation with a different access token is refused.
  assert.equal(viewers.rotate({...base, accessToken: 'access_different'}), false);
  // Equal generation with the same access token (e.g. role reconciliation) is accepted.
  assert.equal(viewers.rotate({...base, viewer: {...base.viewer, role: 'admin'}}), true);
  assert.equal(viewers.getSnapshot().session?.viewer.role, 'admin');
});

test('Hermes/native runtime without AbortSignal.any works across shared client-core helpers', async t => {
  const origAny = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  const origThrow = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'throwIfAborted');
  Object.defineProperty(AbortSignal, 'any', {configurable: true, value: undefined});
  Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', {configurable: true, value: undefined});
  t.after(() => {
    if (origAny) Object.defineProperty(AbortSignal, 'any', origAny);
    if (origThrow) Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', origThrow);
  });

  // 1. SearchOnNowController
  const life = new AbortController();
  const onNow = new SearchOnNowController({
    api: {
      request: async <T>(path: string): Promise<T> => {
        if (path.startsWith('/v1/live/now')) {
          return {
            items: [{
              channel: {id: 'ch1', name: 'Northwind News', number: '101', kind: 'source', favorite: false, hidden: false},
              now: {id: 'p1', title: 'World', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString()},
            }],
          } as T;
        }
        return {items: []} as T;
      },
    } as never,
    serverId: 'srv',
    timezone: 'UTC',
    isCurrent: () => true,
    signal: life.signal,
  });
  await onNow.load();
  assert.equal(onNow.getSnapshot().phase, 'ready');
  assert.equal(onNow.getSnapshot().cards.length, 1);
  onNow.dispose();

  // 2. createLocalDeviceApprovalTransport
  const callerAbort = new AbortController();
  const transport = createLocalDeviceApprovalTransport(
    async <T>(_path: string, _method?: string, _body?: unknown, signal?: AbortSignal) => ({aborted: signal?.aborted}) as T,
    {signal: life.signal, check: () => {}, retired: () => new Error('retired')},
  );
  assert.deepEqual(await transport.request('/v1/auth/codes/ABCD-EFGH', 'GET', undefined, callerAbort.signal), {aborted: false});

  // 3. readPlaybackCatalogueItem & readPlaybackItemBounded
  const timers = {setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimer: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>)};
  const catItem = await readPlaybackCatalogueItem(
    {request: async () => ({id: 'itm_1'})},
    'itm_1',
    {signal: life.signal, isCurrent: () => true, ...timers},
  );
  assert.equal((catItem as {id: string}).id, 'itm_1');

  const pbItem = await readPlaybackItemBounded(
    {request: async <T>() => ({id: 'itm_1', kind: 'movie', title: 'Film', libraryId: 'lib', images: {}, addedAt: '', state: {positionMs: 0, watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}}) as T},
    'itm_1',
    life.signal,
    () => true,
    timers,
  );
  assert.equal(pbItem.id, 'itm_1');

  // 4. OwnerAppLogsSource
  const logs = new OwnerAppLogsSource(
    {request: async <T>() => ({items: []}) as T},
    'srv',
    'viewer',
    () => true,
  );
  await logs.load();
  assert.equal(logs.getSnapshot().phase, 'ready');
  logs.dispose();

  // 5. createAttachmentDownloadPort
  const port = createAttachmentDownloadPort(
    {
      request: async <T>(path: string) => {
        if (path.includes('download-options')) {
          return {itemId: 'itm_1', kind: 'movie', titles: 1, default: 'original', items: [{quality: 'original', label: 'Original', sizeBytes: 100, estimated: false, prepared: false, available: true}]} as T;
        }
        return {id: 'itm_1', kind: 'movie', title: 'Film', libraryId: 'lib', images: {}, addedAt: '', durationMs: 60_000, state: {positionMs: 0, watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}} as T;
      },
      mediaUrl: p => 'https://portico.test' + p,
    },
    () => true,
    life.signal,
    () => {},
  );
  const opts = await port.options({libraryId: 'lib', itemId: 'itm_1'}, callerAbort.signal, () => true);
  assert.equal(opts.options[0]?.quality, 'original');

  // 6. capacityRetryHttp
  const retryHttp = capacityRetryHttp({
    http: {send: async () => ({status: 201, headers: {}, body: {ok: true}})},
    life: life.signal,
    isCurrent: () => true,
    captureCurrent: () => () => true,
    publish: () => {},
  });
  const res = await retryHttp.send({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k1'}, signal: callerAbort.signal});
  assert.equal(res.status, 201);
});

// ── Area 2: Offline Downloads & Sync Reconciliation ──────────────────────────────────────────────────

test('downloadPreparation preserves leftOut/failed/expired states under pause, fixes unavailable actions, and avoids double-counting waiting', async t => {
  const container = {
    ...makeDownloadRequest('dl_box', ['i1', 'i2', 'i3', 'i4']),
    paused: true,
    counts: {titles: 4, ready: 0, waiting: 1, failed: 1},
    items: [
      {itemId: 'i1', kind: 'episode', title: 'Left out', state: 'leftOut', reason: 'source_unavailable'},
      {itemId: 'i2', kind: 'episode', title: 'Failed', state: 'failed', reason: 'transcode_failed'},
      {itemId: 'i3', kind: 'episode', title: 'Expired', state: 'expired'},
      {itemId: 'i4', kind: 'episode', title: 'Waiting', state: 'waiting'},
    ],
  };
  const leftOut = downloadPreparation(container, container.items[0]!);
  assert.equal(leftOut.state, 'unavailable');
  assert.deepEqual(leftOut.actions, ['remove']);
  assert.equal(downloadPreparation(container, container.items[1]!).state, 'failed');
  assert.equal(downloadPreparation(container, container.items[2]!).state, 'expired');
  assert.equal(downloadPreparation(container, container.items[3]!).state, 'paused');

  // Server-reported paused title state maps to paused even if container.paused is false.
  assert.equal(downloadPreparation({...container, paused: false}, {itemId: 'i5', kind: 'episode', title: 'Paused', state: 'paused'}).state, 'paused');

  // requestFacts must not double-count c.waiting into both paused and queued.
  const service = new DownloadsService({
    request: async <T>(path: string) => (path.includes('usage') ? {copiesBytes: 0} : {items: [container]}) as T,
  });
  t.after(() => service.dispose());
  await service.refresh();
  const req = service.getSnapshot().requests[0]!.request;
  assert.equal(req.paused, 1);
  assert.equal(req.queued, 0);
  assert.equal(req.preparing, 0);
  assert.equal(req.paused + req.queued + req.preparing, container.counts.waiting);
});

test('downloadedBundle preserves audio stream index "0" instead of substituting array index', () => {
  const bundle = downloadedBundle('copy_1', {
    ...downloaded,
    audio: [
      {id: '2', codec: 'aac', channels: 2, language: 'en', title: 'English', default: true},
      {id: '0', codec: 'ac3', channels: 6, language: 'ja', title: 'Japanese', default: false},
    ],
  });
  assert.deepEqual(bundle.audio.map(a => a.index), [2, 0]);
});

test('DownloadsService drops stale usage responses from earlier refreshes and keeps polling unexpanded waiting containers', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let usageResolvers: ((v: {copiesBytes: number}) => void)[] = [];
  let listCalls = 0;
  const unexpanded = {
    ...makeDownloadRequest('dl_smart', []),
    paused: false,
    counts: {titles: 3, ready: 0, waiting: 3, failed: 0},
    items: [],
  };
  const service = new DownloadsService({
    request: async <T>(path: string) => {
      if (path.includes('/usage')) {
        return new Promise<T>(resolve => { usageResolvers.push(resolve as (v: {copiesBytes: number}) => void); });
      }
      listCalls++;
      return {items: [unexpanded]} as T;
    },
  }, undefined, 5000);
  t.after(() => service.dispose());

  service.start();
  await settle();
  assert.equal(listCalls, 1);
  // Trigger a second refresh while the first usage read is still pending.
  await service.refresh();
  assert.equal(usageResolvers.length, 2);
  // Newer usage resolves first (200 bytes), older resolves later (999 bytes).
  usageResolvers[1]!({copiesBytes: 200});
  await settle();
  assert.equal(service.getSnapshot().usage?.profileBytes, 200);
  usageResolvers[0]!({copiesBytes: 999});
  await settle();
  assert.equal(service.getSnapshot().usage?.profileBytes, 200, 'older usage read must not overwrite newer refresh');

  // Unexpanded waiting container keeps polling.
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(listCalls, 3, 'polling continues while an unpaused download has counts.waiting > 0');
});

test('askForDownload sends Idempotency-Key header and keepDownloadsInStep honours AbortSignal between steps', async () => {
  const seenHeaders: (Readonly<Record<string, string>> | undefined)[] = [];
  await askForDownload(
    {
      request: async <T>(_path: string, _method?: string, _body?: unknown, _signal?: AbortSignal, opts?: Readonly<{headers?: Readonly<Record<string, string>>}>) => {
        seenHeaders.push(opts?.headers);
        return makeDownloadRequest() as T;
      },
    },
    {itemId: 'itm_1', quality: 'original', operationId: 'op-id-42'},
  );
  assert.deepEqual(seenHeaders, [{'Idempotency-Key': 'op-id-42'}]);

  // Abort mid-sync (e.g. profile switch during holdings.remove) must stop before fetch and renew.
  const abort = new AbortController();
  let fetched = 0, renewed = 0;
  const holdings: DownloadHoldings = {
    held: async () => [{downloadId: 'dl_1', itemId: 'itm_1'}],
    remove: async () => { abort.abort(Object.assign(new Error('profile switched'), {name: 'AbortError'})); },
    fetch: async () => { fetched++; },
    renew: async () => { renewed++; },
  };
  await assert.rejects(
    keepDownloadsInStep(
      {
        request: async <T>() => ({
          playableUntil: '2026-12-11T06:00:00Z',
          playableForMs: 3600_000,
          remove: [{downloadId: 'dl_1', itemId: 'itm_1', reason: 'no_access'}],
          fetch: [{downloadId: 'dl_2', itemId: 'itm_2'}],
        }) as T,
      },
      holdings,
      () => 1000,
      abort.signal,
    ),
    /profile switched/,
  );
  assert.equal(fetched, 0, 'aborted sync must not fetch for a switched profile');
  assert.equal(renewed, 0, 'aborted sync must not renew permissions for a switched profile');
});

// ── Area 3: Playback Track Selection & Watch Together ────────────────────────────────────────────────

test('defaultSelection avoids commentary/visualImpaired audio and matches forced subtitles via sameLanguage preferring non-SDH', () => {
  const opts: PlaybackOptions = {
    itemId: 'itm_1',
    kind: 'movie',
    versions: [{
      id: 'v1',
      video: [],
      audio: [
        {id: 'a-comm', codec: 'aac', channels: 2, atmos: false, language: 'eng', title: 'Director Commentary', default: true, commentary: true, visualImpaired: false},
        {id: 'a-vi', codec: 'aac', channels: 2, atmos: false, language: 'eng', title: 'Audio Description', default: false, commentary: false, visualImpaired: true},
        {id: 'a-main', codec: 'eac3', channels: 6, atmos: false, language: 'eng', title: 'English 5.1', default: false, commentary: false, visualImpaired: false},
      ],
      subtitles: [
        {id: 's-forced-sdh', format: 'srt', source: 'embedded', language: 'en-US', title: 'Forced SDH', forced: true, sdh: true, default: false},
        {id: 's-forced-clean', format: 'srt', source: 'embedded', language: 'en-US', title: 'Forced', forced: true, sdh: false, default: false},
      ],
    }],
    markers: [],
  };
  const picked = defaultSelection(opts);
  assert.equal(picked.audio?.id, 'a-main', 'commentary and audio-description tracks are skipped when normal audio exists');
  assert.equal(picked.subtitle?.id, 's-forced-clean', 'eng matches en-US via sameLanguage and prefers non-SDH forced');

  // If only commentary tracks exist, fall back cleanly instead of returning undefined.
  const onlyComm = defaultSelection({...opts, versions: [{...opts.versions[0]!, audio: [opts.versions[0]!.audio[0]!]}]});
  assert.equal(onlyComm.audio?.id, 'a-comm');
});

test('upNextOffer and upNextCountdown in client-core reject non-finite inputs cleanly', () => {
  const marker = {id: 'c1', kind: 'credits', startSeconds: 1290, endSeconds: 1380, automaticSafe: true};
  assert.equal(upNextOffer({markers: [marker], positionSeconds: NaN, durationSeconds: 1380, kind: 'episode', mode: 'ask', nextAvailable: true, passoutDue: false}), null);
  const offer = upNextOffer({markers: [marker], positionSeconds: 1300, durationSeconds: 1380, kind: 'episode', mode: 'ask', nextAvailable: true, passoutDue: false})!;
  assert.equal(upNextCountdown({offer, positionSeconds: 1300, durationSeconds: 1380, rate: 1, autoplay: true, countdownSeconds: Infinity, elapsedSeconds: 0}), null);
});

test('RoomSessionService ignores backward wall-clock RTT poison, resets clock on close, and retries failed readiness reports', async () => {
  const T0 = Date.parse('2026-11-16T21:00:00Z');
  let now = T0;
  let serverAt = T0 + 1000; // true offset = +1000ms
  let failNextPut = false;
  let jumpBackwardOnce = true;
  let putCalls = 0;

  const makeRoom = (id: string, at: number) => ({
    id,
    name: 'Movie night',
    control: 'host',
    you: {memberId: 'host', host: true, mayControl: true, mayBecomeHost: false},
    clock: {entryId: 'e1', positionMs: 1000, at: new Date(at).toISOString(), playing: true, waitUntil: new Date(at + 5000).toISOString(), ready: 0, waitingFor: 1},
    host: {present: true},
    members: [{id: 'host', name: 'Alex', host: true, you: true, status: 'buffering'}],
    queue: [{entryId: 'e1', itemId: 'movie', title: 'Movie', available: true}],
    inStepMs: 750,
    jumpMs: 3000,
    reportEveryMs: 10_000,
  });

  const service = new RoomSessionService({
    now: () => now,
    api: {
      requestRaw: async (path, method) => {
        if (method === 'PUT' && path.endsWith('/me')) {
          putCalls++;
          if (failNextPut) {
            failNextPut = false;
            return {status: 503, headers: {}, body: {error: {code: 'unavailable'}}};
          }
        }
        if (path.endsWith('/room-skew') && jumpBackwardOnce) {
          jumpBackwardOnce = false;
          // Simulate NTP backward wall-clock jump during the request (received < sent).
          now -= 5000;
          return {status: 200, headers: {}, body: makeRoom('room-skew', serverAt)};
        }
        const id = path.split('/')[3]!;
        return {status: 200, headers: {}, body: makeRoom(id, serverAt)};
      },
    },
  });
  try {
    await service.open('room-1');
    assert.equal(service.getSnapshot().clockOffsetMs, 1000);

    // Transient PUT /me failure must NOT suppress retrying the same 'ready' transition once retryAt passes.
    failNextPut = true;
    await service.report('ready', 1000);
    const afterFail = putCalls;
    now += 1500; // past the 1s retryAt floor, well before reportEveryMs (10s)
    await service.report('ready', 1000);
    assert.equal(putCalls, afterFail + 1, 'failed readiness transition retries promptly after retryAt');

    // Leaving/dismissing resets clockOffsetMs and clears clockSamples.
    service.dismiss();
    assert.equal(service.getSnapshot().clockOffsetMs, 0);

    // Opening a room during a backward wall-clock step does not poison RTT with a negative value.
    now = T0 + 10_000;
    serverAt = T0 + 11_000;
    await service.open('room-skew');
    const offsetAfterJump = service.getSnapshot().clockOffsetMs;
    // Now take a clean 0ms RTT sample with true offset +1000ms: it must replace the fallback offset cleanly.
    now = T0 + 20_000;
    serverAt = T0 + 21_000;
    await service.refresh();
    assert.ok(Number.isFinite(offsetAfterJump));
    assert.equal(service.getSnapshot().clockOffsetMs, 1000, 'clean RTT sample is not beaten by a negative-RTT backward jump');
  } finally {
    service.dispose();
  }
});

test('RoomFollower reverses rate correction on drift flip, retries failed host advance, and resets state on stop()', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const T0 = Date.parse('2026-11-16T21:00:00Z');
  let now = T0;
  let failTransport = true;
  const transports: unknown[] = [];
  let current = {
    id: 'room',
    name: 'Movie night',
    control: 'host',
    you: {memberId: 'host', host: true, mayControl: true, mayBecomeHost: false},
    clock: {entryId: 'e1', positionMs: 20_000, at: new Date(T0).toISOString(), playing: true, ready: 1, waitingFor: 1},
    host: {present: true},
    members: [{id: 'host', name: 'Alex', host: true, you: true, status: 'in_step'}],
    queue: [
      {entryId: 'e1', itemId: 'movie-1', title: 'Movie 1', available: true},
      {entryId: 'e2', itemId: 'movie-2', title: 'Movie 2', available: true},
    ],
    inStepMs: 750,
    jumpMs: 3000,
    reportEveryMs: 10_000,
  };
  const service = new RoomSessionService({
    now: () => now,
    api: {
      requestRaw: async (path, method, options) => {
        if (path.endsWith('/playback') && method === 'POST') {
          transports.push(options?.body);
          if (failTransport) {
            failTransport = false;
            return {status: 503, headers: {}, body: {error: {code: 'unavailable'}}};
          }
        }
        return {status: 200, headers: {}, body: current};
      },
    },
  });
  const rates: number[] = [];
  let local = {itemId: 'movie-1', positionSeconds: 18.5, playing: true, buffering: false, ready: true, seeking: false, durationSeconds: 100};
  const player: RoomPlayer = {
    state: () => local,
    load: () => {},
    play: () => { local.playing = true; },
    pause: () => { local.playing = false; },
    seek: () => {},
    setRate: r => { rates.push(r); },
  };
  await service.open('room');
  const follower = new RoomFollower(service, player, () => now);
  try {
    follower.start();
    assert.equal(rates.at(-1), 1.05, 'behind by 1.5s speeds up to 1.05x');

    // Inside the 4s hold window, local overshoots to 1.5s ahead -> must immediately switch to 0.95x.
    now += 1000;
    local.positionSeconds = 22.5; // target is 21.0s -> drift = -1.5s
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(rates.at(-1), 0.95, 'overshoot immediately flips correction rate to 0.95x');

    // Reach end of item as host: first transport fails (503), second tick must retry advancing to e2!
    current = {...current, clock: {...current.clock, positionMs: 100_000, at: new Date(T0 + 80_000).toISOString()}};
    now = T0 + 80_000;
    local.positionSeconds = 100;
    local.playing = false;
    await service.refresh();
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(transports.length, 1);
    assert.deepEqual(transports[0], {action: 'watch', entryId: 'e2'});

    await settle(); t.mock.timers.tick(1000); await settle();
    assert.equal(transports.length, 1, 'not before its wait is over');
    now += 1000; t.mock.timers.tick(1000);
    await settle();
    assert.equal(transports.length, 2, 'host retries advancing shared queue after failed transport');
    assert.deepEqual(transports[1], {action: 'watch', entryId: 'e2'});

    // stop() resets internal state cleanly so a subsequent start() works from scratch.
    follower.stop();
    assert.equal(rates.at(-1), 1);
  } finally {
    follower.stop();
    service.dispose();
  }
});

// ── Area 4: Live TV Guide & Search Presentation Models ───────────────────────────────────────────────

test('guide/time: rulerTicks labels midnight spring-forwards as day and re-aligns across 30-minute DST transitions', () => {
  // America/Havana springs forward at 00:00 -> 01:00 on 2026-03-08 (05:00Z).
  const havanaStart = Date.parse('2026-03-08T04:00:00Z');
  const havanaEnd = Date.parse('2026-03-08T07:00:00Z');
  const havanaDay = localDayStart(Date.parse('2026-03-08T05:30:00Z'), 'America/Havana');
  assert.equal(havanaDay, Date.parse('2026-03-08T05:00:00Z'));
  const havanaTicks = rulerTicks(havanaStart, havanaEnd, 1, 'America/Havana', SLOT_MS);
  const dayTick = havanaTicks.find(t => t.atMs === havanaDay);
  assert.equal(dayTick?.kind, 'day', 'skipped midnight (01:00 first instant) gets kind: day');

  // Repeated midnight (America/Havana fall-back 2026-11-01 01:00 -> 00:00): only the first midnight gets kind: day.
  const havanaFallTicks = rulerTicks(Date.parse('2026-11-01T03:30:00Z'), Date.parse('2026-11-01T06:00:00Z'), 1, 'America/Havana', SLOT_MS);
  assert.deepEqual(havanaFallTicks.filter(t => t.kind === 'day').map(t => new Date(t.atMs).toISOString()), ['2026-11-01T04:00:00.000Z']);

  // Australia/Lord_Howe 30-min DST transitions with HOUR_MS slot stay aligned to local whole hours.
  for (const [fromIso, toIso] of [
    ['2026-10-03T13:00:00Z', '2026-10-03T18:00:00Z'],
    ['2026-04-04T13:00:00Z', '2026-04-04T17:00:00Z'],
  ] as const) {
    const ticks = rulerTicks(Date.parse(fromIso), Date.parse(toIso), 1, 'Australia/Lord_Howe', HOUR_MS);
    assert.ok(ticks.length >= 3);
    for (const tk of ticks) {
      const local = tk.atMs + zoneOffset(tk.atMs, 'Australia/Lord_Howe');
      assert.equal(((local % HOUR_MS) + HOUR_MS) % HOUR_MS, 0, `${new Date(tk.atMs).toISOString()} must sit on a local whole hour`);
      assert.notEqual(tk.kind, 'half');
    }
  }
});

test('guide/now-next, mini-guide and readPlayerGuide handle non-finite now, zero-length, unsorted and overlapping programmes', async () => {
  const messy = [
    {id: 'late', channelId: 'c', title: 'Late', start: 2000, end: 3000},
    {id: 'zero', channelId: 'c', title: 'Zero', start: 1500, end: 1500},
    {id: 'overlap', channelId: 'c', title: 'Overlap', start: 1200, end: 2200},
    {id: 'first', channelId: 'c', title: 'First', start: 1000, end: 2000},
    {id: 'bad', channelId: 'c', title: 'Bad', start: NaN, end: 2500},
  ];
  assert.deepEqual(nowNext(messy, NaN), {progress: 0, gap: true});
  assert.equal(nextChange(messy, NaN), undefined);

  const at1500 = nowNext(messy, 1500);
  assert.equal(at1500.now?.id, 'first');
  assert.equal(at1500.progress, 0.5);
  assert.equal(at1500.next?.id, 'overlap');
  assert.equal(nextChange(messy, 1500), 2000);

  // Mini-guide skips zero-length programmes and guards NaN.
  const mini = [
    {id: 'later', title: 'Later', startMs: 300, endMs: 400},
    {id: 'zero', title: 'Zero', startMs: 150, endMs: 150},
    {id: 'next', title: 'Next', startMs: 200, endMs: 300},
    {id: 'now', title: 'Now', startMs: 100, endMs: 200},
  ];
  assert.deepEqual(nowNextProgrammes(mini, NaN), {now: null, next: null});
  const miniResult = nowNextProgrammes(mini, 150);
  assert.equal(miniResult.now?.id, 'now');
  assert.equal(miniResult.next?.id, 'next');

  // readPlayerGuide normalizes overlapping/unsorted programmes.
  const rows = await readPlayerGuide(
    {
      request: async <T>() => ({
        items: [{
          channel: {id: 'c1', name: 'Northwind News', number: '101', kind: 'source', favorite: false, hidden: false},
          programmes: [
            {id: 'b', title: 'Second', startsAt: '2026-11-12T19:00:00Z', endsAt: '2026-11-12T20:00:00Z'},
            {id: 'a', title: 'First', startsAt: '2026-11-12T18:00:00Z', endsAt: '2026-11-12T19:30:00Z'},
          ],
        }],
      }) as T,
    },
    'c1',
    {kind: 'all', sourceId: '', timezone: 'UTC', favorites: false, includeHidden: false},
    undefined,
    {from: new Date('2026-11-12T18:00:00Z'), to: new Date('2026-11-12T20:00:00Z')},
  );
  assert.deepEqual(rows[0]!.programmes.map(p => [p.id, new Date(p.start).toISOString()]), [
    ['a', '2026-11-12T18:00:00.000Z'],
    ['b', '2026-11-12T19:30:00.000Z'],
  ]);
});

test('SearchService preserves Live TV chip capability across cursor pages, matches topResult by kind, and splits hyphenated words', async () => {
  // Punctuation splits words just like server searchtext.Words, while preserving combining marks.
  assert.equal(searchQueryProblem('a-b-c-d-e-f-g-h-i'), 'words');
  assert.equal(searchQueryProblem('Spider-Man'), undefined);
  assert.equal(searchQueryProblem('Cafe\u0301'), undefined);

  // searchGroupLabel maps collections and authors accurately instead of falling back to 'search.chip.all'.
  assert.equal(searchGroupLabel('collections'), 'search.chip.collections');
  assert.equal(searchGroupLabel('authors'), 'search.chip.authors');

  const scope = {serverId: 'server', viewerId: JSON.stringify(['local', 'account', 'profile'])};
  const service = new SearchService({
    scope,
    api: {
      request: async <T>(path: string) => {
        const url = new URL(path, 'https://server.test');
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return {
            groups: [
              {kind: 'movie', total: 2, nextCursor: 'page-2', items: [{id: 'm1', kind: 'movie', title: 'Northwind', libraryId: 'lib'}]},
              {kind: 'person', total: 1, people: [{id: 'm1', name: 'Northwind', images: {}}]},
              {kind: 'channel', total: 1, channels: [{id: 'c1', name: 'Northwind News', number: '101', kind: 'source'}]},
            ],
            // Malformed/mismatched topResult claiming kind: 'person' with only item (no person): must not match movie 'm1'.
            topResult: {kind: 'person', item: {id: 'm1'}},
          } as T;
        }
        // Page 2+ on the server omits the channel summary group when cursor != "".
        return {
          groups: [
            {kind: 'movie', items: [{id: 'm2', kind: 'movie', title: 'Northwind 2', libraryId: 'lib'}]},
          ],
        } as T;
      },
    },
  });
  try {
    await service.select('Northwind');
    assert.equal(service.getSnapshot().data?.topResult, undefined, 'kind: person topResult must not resolve against item.id');
    assert.equal(searchChipOffered('live-tv', service.getSnapshot().data?.capabilities), true, 'Live TV chip offered on page 1');

    await service.next('movies');
    assert.equal(service.getSnapshot().groups[0]?.items[0]?.id, 'm2');
    assert.equal(searchChipOffered('live-tv', service.getSnapshot().data?.capabilities), true, 'Live TV chip stays offered on page 2 continuation');
  } finally {
    service.dispose();
  }
});

test('channelMonograms and channelArtMark disambiguate Northwind 24 vs Northwind News and trim whitespace numbers', () => {
  const index = channelMonograms({
    kind: 'complete-authorized',
    channels: [
      {sourceId: 's', id: 'nw24', name: 'Northwind 24', number: ' 101 '},
      {sourceId: 's', id: 'nwn', name: 'Northwind News', number: '102'},
      {sourceId: 's', id: 'nwn24', name: 'Northwind News 24', number: '103'},
      {sourceId: 's', id: 'dup1', name: 'Northwind News', number: ' 104 '},
    ],
  });
  const marks = [...index.get('s')!.values()].map(c => c.text);
  assert.equal(new Set(marks).size, 4, 'all four Northwind variants receive distinct monograms');
  assert.equal(index.get('s')!.get('nw24')!.text, 'NO');
  assert.equal(index.get('s')!.get('nwn')!.text, 'NN');
  assert.equal(index.get('s')!.get('nwn24')!.text, 'N24');
  assert.equal(index.get('s')!.get('dup1')!.text, 'NN104', 'channel number fallback is trimmed');

  assert.equal(channelArtMark({id: 'c1', number: '  '}).text, 'TV');
  assert.equal(channelArtMark({id: 'c1', number: ' 42 '}).text, '42');
  assert.equal(channelArtMark({id: 'c1', number: '42', mark: {text: ' ', seed: 's:c1'}}).text, '42');
});

test('A4 #7: concurrent Outbox.add coalescing and per-target barrier never reorder older writes after newer writes', async () => {
  const scope: OutboxScope = {serverId: 'srv-1', authority: 'local', accountId: 'acc-1', profileId: 'prof-1'};
  const stored = new Map<string, OutboxEntry>();
  const sent: {id: string; body: unknown}[] = [];
  let releaseDelete!: () => void;
  let deletePaused = false;
  let online = false;
  let now = 10_000;

  const outbox = new Outbox({
    scope: () => scope,
    store: {
      list: async () => [...stored.values()],
      put: async entry => { stored.set(entry.id, structuredClone(entry)); },
      delete: async id => {
        if (!deletePaused && id === 'id-1') {
          deletePaused = true;
          await new Promise<void>(resolve => { releaseDelete = resolve; });
        }
        stored.delete(id);
      },
    },
    send: async entry => {
      if (!online) throw new TypeError('offline');
      sent.push({id: entry.id, body: entry.body});
      return {status: 200, body: {ok: true}};
    },
    onDropped: () => {},
    wallNow: () => now,
  });

  try {
    // Seed entry 1 offline.
    await assert.rejects(() => outbox.add({id: 'id-1', method: 'PUT', path: '/v1/items/itm_1/state', body: {favorite: true}}), OutboxWaiting);
    assert.equal(stored.size, 1);

    // Concurrent entry 2 (pauses mid-store.delete('id-1')) raced by newer entry 3 (same target, createdAt >= entry 2).
    now += 10;
    const add2 = outbox.add({id: 'id-2', method: 'PUT', path: '/v1/items/itm_1/state', body: {favorite: false}}).catch(e => e);
    for (let i = 0; i < 50 && !deletePaused; i++) await Promise.resolve();
    assert.equal(deletePaused, true, 'add(id-2) paused while deleting superseded id-1');
    now += 10;
    const add3 = outbox.add({id: 'id-3', method: 'PUT', path: '/v1/items/itm_1/state', body: {favorite: true}}).catch(e => e);
    releaseDelete();
    await Promise.all([add2, add3]);

    // Bring network online and flush: writes must arrive in strict causal order (favorite: false BEFORE favorite: true),
    // never reordered with the older write overwriting the newer write!
    online = true;
    outbox.wake();
    await settle();
    assert.deepEqual(sent.map(s => s.body), [{favorite: false}, {favorite: true}], 'older concurrent write must never be reordered after newer write');

    // A3 P1-8 support: POST /v1/items/state:batch single-play entries with matching (itemId, playId) coalesce in the Outbox.
    online = false;
    sent.length = 0;
    for (let i = 0; i < 5; i++) {
      now += 1000;
      await assert.rejects(
        () => outbox.add({
          id: `batch-${i}`,
          method: 'POST',
          path: '/v1/items/state:batch',
          body: {items: [], plays: [{itemId: 'itm_dl', playId: 'play_1', positionMs: 120_000, madeAgoMs: i * 1000}]},
          headers: {'Idempotency-Key': 'offline-play-play_1-1000'},
        }),
        OutboxWaiting,
      );
    }
    assert.equal(stored.size, 1, 'repeated offline drain retries for the same playId coalesce to a single outbox entry');
  } finally {
    outbox.dispose();
  }
});
