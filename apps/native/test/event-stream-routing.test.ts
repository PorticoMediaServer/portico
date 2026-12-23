import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeModules} from './react-native-stub.mjs';
import {nativeEventFeedEnvironment, nativeLivenessEventStream, openEventStream} from '../src-next/platform/event-stream.ts';
import {EVENT_STREAM_HEARTBEAT_MS, eventStreamOpener, nativeEventStream, runEventFeed} from '../../../packages/client-core/src/event-feed.ts';
import {FreshnessHub} from '../../../packages/client-core/src/freshness-hub.ts';
import {EventsClient} from '../../../packages/client-core/src/playback-v1/events.ts';
import {readEventStream} from '../../../packages/client-core/src/sse.ts';

function fixture() {
  let snapshot = {phase: 'ready', origin: 'https://selected.test', revision: 1};
  const listeners = new Set<() => void>();
  let recoveryCount = 0;
  const route = {
    async resolve() { return snapshot.origin; },
    getSnapshot: () => snapshot,
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    async recover() { recoveryCount++; },
  };
  const api = {baseUrl: 'https://logical.test', getRouteConnection: () => route};
  const opened: any[] = [], cancelled: string[] = [];
  Object.assign(NativeModules.PorticoRuntime, {
    async openNetworkStream(...args: any[]) { opened.push(args); return {status: 200, headers: {'content-type': 'text/event-stream'}}; },
    async readNetworkStream() { return {done: true}; },
    cancelNetworkStream(id: string) { cancelled.push(id); },
  });
  return {api: api as any, opened, cancelled, recoveries: () => recoveryCount, change() { snapshot = {...snapshot, phase: 'probing', revision: 2}; listeners.forEach(fn => fn()); }};
}

test('auxiliary streams send credentials only to the selected verified route', async () => {
  const f = fixture();
  const response = await openEventStream(f.api, '/v1/events', {Authorization: 'Bearer private'}, new AbortController().signal);
  assert.equal(f.opened[0][1], 'https://selected.test/v1/events');
  assert.equal(f.opened[0][2].Authorization, 'Bearer private');
  f.change();
  assert.ok(f.cancelled.includes(f.opened[0][0]));
  await assert.rejects(response.body!.getReader().read());
});

test('a missing verified connection, cross-origin path, or cancellation sends no bearer', async () => {
  const f = fixture();
  await assert.rejects(openEventStream({...f.api, getRouteConnection: () => undefined} as any, '/v1/events', {}, new AbortController().signal));
  await assert.rejects(openEventStream(f.api, 'https://other.test/v1/events', {Authorization: 'secret'}, new AbortController().signal));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(openEventStream(f.api, '/v1/events', {}, abort.signal));
  assert.equal(f.opened.length, 0);
});

test('the native stream reader preserves split UTF-8 and cleans up at EOF', async () => {
  const f = fixture();
  const bytes = Buffer.from('id: 7\ndata: café 😀\n\n');
  const parts = [bytes.subarray(0, 17), bytes.subarray(17, 20), bytes.subarray(20)];
  NativeModules.PorticoRuntime.readNetworkStream = async () => parts.length ? {done: false, data: parts.shift()!.toString('base64')} : {done: true};
  const response = await openEventStream(f.api, '/v1/events', {}, new AbortController().signal);
  const events: any[] = [];
  await readEventStream(response, event => events.push(event));
  assert.equal(events[0].data, 'café 😀');
  assert.equal(events[0].id, '7');
  assert.ok(f.cancelled.length);
});

test('a route change queued after resolution fences dispatch and late open completion', async () => {
  const f = fixture();
  const route = f.api.getRouteConnection();
  route.resolve = async () => { f.change(); return 'https://selected.test'; };
  await assert.rejects(openEventStream(f.api, '/v1/events', {}, new AbortController().signal));
  assert.equal(f.opened.length, 0);

  const g = fixture();
  let complete!: (value: any) => void;
  NativeModules.PorticoRuntime.openNetworkStream = (...args: any[]) => {
    g.opened.push(args);
    return new Promise(resolve => { complete = resolve; });
  };
  const opening = openEventStream(g.api, '/v1/events', {}, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  g.change();
  complete({status: 200, headers: {}});
  await assert.rejects(opening);
  assert.ok(g.cancelled.includes(g.opened[0][0]));
});

test('native stream contracts refuse redirects and bound connections, chunks and lifetime', async () => {
  const {readFileSync} = await import('node:fs');
  const apple = readFileSync(new URL('../Native/PorticoPlayer.m', import.meta.url), 'utf8');
  const android = readFileSync(new URL('../android/app/src/main/java/tv/getportico/portico/native/PorticoEventStream.kt', import.meta.url), 'utf8');
  for (const method of ['openNetworkStream', 'readNetworkStream', 'cancelNetworkStream']) {
    assert.match(apple, new RegExp('RCT_REMAP_METHOD\\(' + method));
  }
  assert.match(apple.slice(apple.indexOf('@interface PorticoEventStream')), /completionHandler\(nil\)/);
  assert.match(apple, /PorticoEventStreams.count>=4/);
  assert.match(apple, /timeoutIntervalForResource=2100/);
  assert.match(apple, /data\.length>1048576-self\.bytes\.length/, 'the cap is on unread bytes');
  assert.doesNotMatch(apple, /self\.received/, 'a long-lived stream is not ended by its lifetime total');
  assert.match(android, /followRedirects\(false\).followSslRedirects\(false\)/);
  assert.match(android, /entries.size >= 4/);
  assert.match(android, /callTimeout\(2100,/);
  assert.match(android, /entry.received > 1048576/);
  assert.match(android, /ByteArray\(16384\)/);
  assert.match(android, /readTimeout\(60,/);
  assert.match(apple, /timeoutIntervalForRequest=60/);
});


test('idle timeouts and local stream refusals never invalidate the verified API route', async () => {
  for (const code of ['event_timeout', 'event_local', 'event_redirect', 'event_cancelled']) {
    const f = fixture();
    NativeModules.PorticoRuntime.openNetworkStream = async () => { throw Object.assign(new Error('Stream refused'), {code}); };
    await assert.rejects(openEventStream(f.api, '/v1/events', {}, new AbortController().signal));
    assert.equal(f.recoveries(), 0, code + ' while opening');

    const g = fixture();
    const response = await openEventStream(g.api, '/v1/events', {}, new AbortController().signal);
    NativeModules.PorticoRuntime.readNetworkStream = async () => { throw Object.assign(new Error('Stream interrupted'), {code}); };
    await assert.rejects(response.body!.getReader().read());
    assert.equal(g.recoveries(), 0, code + ' while reading');
  }
});

test('a genuine stream connection failure still requests fenced route recovery', async () => {
  const f = fixture();
  NativeModules.PorticoRuntime.openNetworkStream = async () => { throw Object.assign(new Error('Connection refused'), {code: 'event_transport'}); };
  await assert.rejects(openEventStream(f.api, '/v1/events', {}, new AbortController().signal));
  assert.equal(f.recoveries(), 1);
});

test('a time-out before the stream opens is route evidence on both platforms; an idle open stream is not', async () => {
  const {readFileSync} = await import('node:fs');
  const android = readFileSync(new URL('../android/app/src/main/java/tv/getportico/portico/native/PorticoEventStream.kt', import.meta.url), 'utf8');
  const opening = android.slice(android.indexOf('override fun onFailure'), android.indexOf('override fun onResponse'));
  assert.match(opening, /promise\.reject\("event_transport"/);
  assert.doesNotMatch(opening, /event_timeout/);
  assert.match(android.slice(android.indexOf('override fun onResponse')), /e is InterruptedIOException -> "event_timeout"/);
  const apple = readFileSync(new URL('../Native/PorticoPlayer.m', import.meta.url), 'utf8');
  assert.match(apple, /error\.code==NSURLErrorTimedOut\?\(self\.openingReject\?@"event_transport":@"event_timeout"\)/);
});

test('native event feed closes idle SSE immediately on background and reopens stale playback SSE on foreground resume', async () => {
  let now = 0, nextId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const clock = {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { const id = nextId++; timers.set(id, {at: now + ms, fn}); return id; },
    clearTimer: (id: unknown) => { timers.delete(id as number); },
  };
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const encoder = new TextEncoder();
  const opened: {send: (text: string) => void; cancelled: () => boolean; cursor?: string}[] = [];
  const openStream = eventStreamOpener(async headers => {
    const waiting: ((piece: {value?: Uint8Array; done: boolean}) => void)[] = [];
    const queue: {value?: Uint8Array; done: boolean}[] = [];
    let cancelled = false;
    const give = (piece: {value?: Uint8Array; done: boolean}) => { const w = waiting.shift(); if (w) w(piece); else queue.push(piece); };
    opened.push({send: text => give({value: encoder.encode(text), done: false}), cancelled: () => cancelled, cursor: headers['Last-Event-ID']});
    return {
      ok: true, status: 200, headers: new Headers({'content-type': 'text/event-stream'}),
      body: {getReader: () => ({
        read: () => new Promise(resolve => { const q = queue.shift(); if (q) resolve(q); else waiting.push(resolve); }),
        cancel: async () => { cancelled = true; give({done: true}); },
        releaseLock: () => {},
      })},
    } as unknown as Response;
  }, clock);

  const listeners = new Set<(state: string) => void>();
  const appState = {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {remove: () => listeners.delete(listener)};
    },
  };
  const emitAppState = (next: string) => { appState.currentState = next; for (const fn of [...listeners]) fn(next); };
  let busy = false;
  const busyListeners = new Set<() => void>();
  const events = new EventsClient({http: {send: async () => { throw new Error('unused'); }}, openStream, ...clock, random: () => 0});
  const stop = runEventFeed(events, undefined, nativeEventFeedEnvironment(
    appState as never,
    () => busy,
    fn => { busyListeners.add(fn); return () => { busyListeners.delete(fn); }; },
    {setTimer: clock.setTimer, clearTimer: clock.clearTimer},
  ));

  await flush();
  assert.equal(opened.length, 1);
  opened[0]!.send('id: 55\nevent: change\ndata: {"topic":"item","libraryId":"lib1"}\n\n');
  await flush();

  // Idle backgrounding closes SSE synchronously without waiting for a 30s timer.
  emitAppState('background');
  assert.equal(events.getStatus().mode, 'stopped');
  assert.equal(opened[0]!.cancelled(), true);

  // Foreground resume reopens with cursor.
  emitAppState('active');
  await flush();
  assert.equal(opened.length, 2);
  assert.equal(opened[1]!.cursor, '55');

  // Playing in background keeps SSE alive; stale resume (>25s quiet) immediately reopens.
  busy = true;
  for (const fn of busyListeners) fn();
  emitAppState('background');
  assert.equal(events.getStatus().mode, 'stream');
  assert.equal(opened[1]!.cancelled(), false);
  now += EVENT_STREAM_HEARTBEAT_MS + 2000;
  emitAppState('active');
  await flush();
  assert.equal(opened[1]!.cancelled(), true);
  assert.equal(opened.length, 3);
  assert.equal(opened[2]!.cursor, '55');
  stop();
});

test('native Android/iOS transport pool hygiene and path-change noise filtering contracts hold', async () => {
  const {readFileSync} = await import('node:fs');
  const androidEvents = readFileSync(new URL('../android/app/src/main/java/tv/getportico/portico/native/PorticoEventStream.kt', import.meta.url), 'utf8');
  const androidNet = readFileSync(new URL('../android/app/src/main/java/tv/getportico/portico/native/PorticoNetwork.kt', import.meta.url), 'utf8');
  const applePlayer = readFileSync(new URL('../Native/PorticoPlayer.m', import.meta.url), 'utf8');
  const appleNet = readFileSync(new URL('../Native/PorticoNetwork.swift', import.meta.url), 'utf8');
  const serverConnections = readFileSync(new URL('../src-next/platform/server-connections.ts', import.meta.url), 'utf8');

  // Android SSE derives from PorticoTransport.client so HTTP/2 shares the API ConnectionPool.
  assert.match(androidEvents, /PorticoTransport\.client\.newBuilder\(\)/);
  // Android proofRequest reuses shared proofBaseClient instead of creating a fresh OkHttpClient.Builder() per call.
  const proofFn = androidNet.slice(androidNet.indexOf('fun proofRequest('), androidNet.indexOf('// --- the network path'));
  assert.match(proofFn, /proofBaseClient\.newBuilder\(\)/);
  assert.doesNotMatch(proofFn, /OkHttpClient\.Builder\(\)/);
  // Android & iOS path monitors collapse IPv6 to /64 prefixes to filter temporary privacy rotations.
  assert.match(androidNet, /fun pathTopology\(/);
  assert.match(androidNet, /\/64/);
  assert.match(appleNet, /func pathTopology\(/);
  assert.match(appleNet, /\/64/);
  // iOS SSE reuses a single shared NSURLSession + delegate dispatcher and invalidates on teardown.
  const openFn = applePlayer.slice(applePlayer.indexOf('RCT_REMAP_METHOD(openNetworkStream'), applePlayer.indexOf('RCT_REMAP_METHOD(readNetworkStream'));
  assert.match(openFn, /\[PorticoEventStreamTransport sharedSession\]/);
  assert.doesNotMatch(openFn, /sessionWithConfiguration:/);
  assert.match(applePlayer, /PorticoEventStreamSession/);
  assert.match(applePlayer, /sessionToInvalidate invalidateAndCancel/);
  // JS network monitor forwards transport context to non-destructive networkChanged().
  assert.match(serverConnections, /active\?\.networkChanged\(String\(\+\+revision\), \{transport\}\)/);
});

test('nativeLivenessEventStream marks SSE connected on comment-only reconnect bytes so FreshnessHub stays reachable after background resume', async () => {
  let now = 1000, nextId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const clock = {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { const id = nextId++; timers.set(id, {at: now + ms, fn}); return id; },
    clearTimer: (id: unknown) => { timers.delete(id as number); },
  };
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      let earliestId: number | undefined, earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) { earliestId = id; earliestAt = entry.at; }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = Math.max(now, entry.at);
      entry.fn();
      await flush();
    }
    now = target;
  };
  const encoder = new TextEncoder();
  const opened: {send: (text: string) => void; close: () => void; cursor?: string}[] = [];
  let responseContentType = 'text/event-stream';
  const openStream = nativeLivenessEventStream(
    open => nativeEventStream(open, () => 'tok', clock),
    async (_path, headers) => {
      const waiting: ((piece: {value?: Uint8Array; done: boolean}) => void)[] = [];
      const queue: {value?: Uint8Array; done: boolean}[] = [];
      const give = (piece: {value?: Uint8Array; done: boolean}) => { const w = waiting.shift(); if (w) w(piece); else queue.push(piece); };
      opened.push({
        send: text => give({value: encoder.encode(text), done: false}),
        close: () => give({done: true}),
        cursor: headers['Last-Event-ID'],
      });
      return {
        ok: true, status: 200, headers: new Headers({'content-type': responseContentType}),
        body: {getReader: () => ({
          read: () => new Promise(resolve => { const q = queue.shift(); if (q) resolve(q); else waiting.push(resolve); }),
          cancel: async () => { give({done: true}); },
          releaseLock: () => {},
        })},
      } as unknown as Response;
    },
    clock.now,
  );

  const listeners = new Set<(state: string) => void>();
  const appState = {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {remove: () => listeners.delete(listener)};
    },
  };
  const emitAppState = (next: string) => { appState.currentState = next; for (const fn of [...listeners]) fn(next); };
  const events = new EventsClient({http: {send: async () => { throw new Error('unused'); }}, openStream, ...clock, random: () => 0});
  const hub = new FreshnessHub({...clock, random: () => 0, sustainedMs: 15_000});
  hub.attach(events);
  hub.setActive(true);
  const stop = runEventFeed(events, hub, nativeEventFeedEnvironment(
    appState as never,
    () => false,
    () => () => {},
    {setTimer: clock.setTimer, clearTimer: clock.clearTimer},
  ));

  await flush();
  assert.equal(opened.length, 1);
  // Cold boot receives : connected + ready event with cursor.
  opened[0]!.send(': connected\n\nid: 77\nevent: ready\ndata: {}\n\n');
  await flush();
  assert.equal(events.getStatus().connected, true);
  assert.equal(events.getStatus().cursor, '77');
  assert.equal(hub.getReachability(), 'reachable');

  // Background closes idle SSE immediately; foreground resumes with Last-Event-ID.
  emitAppState('background');
  await flush();
  assert.equal(events.getStatus().mode, 'stopped');
  emitAppState('active');
  await flush();
  assert.equal(opened.length, 2);
  assert.equal(opened[1]!.cursor, '77');

  // On cursor reconnect over an idle server, server sends only `: connected\n\n` (no `ready` event).
  opened[1]!.send(': connected\n\n');
  await flush();
  assert.equal(events.getStatus().connected, true);
  assert.equal(events.getStatus().cursor, '77');

  // Advance well past FreshnessHub sustainedMs (15s): reachability must stay reachable.
  await advance(20_000);
  assert.equal(hub.getReachability(), 'reachable');
  // Heartbeat comment updates lastFrameAt so reopenIfStale knows the stream is fresh.
  opened[1]!.send(': heartbeat\n\n');
  await flush();
  assert.equal(events.lastFrameAt(), now);

  // Non-SSE HTTP 200 (e.g. captive portal text/html) must NOT report connected.
  responseContentType = 'text/html';
  emitAppState('background');
  await flush();
  emitAppState('active');
  await flush();
  assert.equal(opened.length, 3);
  opened[2]!.send('<html>login</html>');
  await flush();
  assert.equal(events.getStatus().connected, false);
  await advance(16_000);
  assert.equal(hub.getReachability(), 'unreachable');

  stop();
  hub.dispose();
});
