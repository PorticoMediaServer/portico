import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {base64, fromBase64} from '../src/bridge/encoding.ts';
import {numberAt, parseMedia, segmentAtDate} from '../src/bridge/hls-playlist.ts';
import {displayAt, NOTHING, parseCueDocument} from '../src/bridge/subtitle-cues.ts';
import {createRemoteEventMultiplexer, createRemoteEventTranslator, type RawRemoteEvent, type TVRemoteEvent} from '../src/shims/tv-events.ts';
import {typingEnded, typingStarted} from '../src/shims/typing.ts';
import {currentCanvas, wrapCanvasMeasure} from '../src/shims/canvas.tsx';
import {BackHandler, Dimensions} from './stubs/kepler.mjs';
import {KeplerFileSystem} from './stubs/files.mjs';
import {emitNetwork} from './stubs/netmgr.mjs';
import {resetServer, segment, server} from './stubs/server.mjs';
import {resetWorld, VideoPlayer, world} from './stubs/w3cmedia.mjs';
import {HlsSource} from '../src/bridge/hls.ts';
import {applySubtitles, clearSubtitles, hasActiveSubtitles, subtitleDisplay} from '../src/bridge/subtitles.ts';
import {PorticoPlaybackModule as engine, playbackEvents} from '../src/bridge/playback.ts';
import {PorticoNetwork} from '../src/bridge/network.ts';
import {cancel, submit} from '../src/bridge/transport.ts';
import {openNetworkStream, openStreamCount, readNetworkStream} from '../src/bridge/event-stream.ts';

(globalThis as {require?: unknown}).require = createRequire(new URL('../src/shims/motion.ts', import.meta.url));
const {rest} = await import('../src/shims/snap.tsx');

const OriginalXhr = globalThis.XMLHttpRequest;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

afterEach(() => {
  globalThis.XMLHttpRequest = OriginalXhr;
  clearSubtitles();
  resetServer();
  resetWorld();
});

test('base64 chunked encoder matches Buffer across unaligned and multi-chunk payloads', () => {
  for (const length of [0, 1, 2, 3, 4, 3071, 3072, 3073, 16384, 20000]) {
    const input = new Uint8Array(length);
    for (let i = 0; i < length; i++) input[i] = (i * 131 + 17) & 0xff;
    const encoded = base64(input);
    assert.equal(encoded, Buffer.from(input).toString('base64'), `length ${length}`);
    const decoded = fromBase64(encoded);
    assert.ok(decoded);
    assert.deepEqual(decoded, input);
  }
});

test('transport skips JSON.parse on non-credential API payloads, still binds literal and unicode-escaped tokens, and detaches XHR handlers', async () => {
  let textReads = 0;
  class TrackingXhr {
    static made: TrackingXhr[] = [];
    readyState = 0; status = 200; responseURL = ''; responseType = ''; timeout = 0; withCredentials = false;
    url = ''; method = ''; aborted = false;
    #text = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    onreadystatechange: (() => void) | null = null;
    onprogress: ((event?: {loaded?: number}) => void) | null = null;
    constructor() { TrackingXhr.made.push(this); }
    get responseText() { textReads++; return this.#text; }
    set responseText(value: string) { this.#text = value; }
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader() {}
    getResponseHeader() { return null; }
    getAllResponseHeaders() { return 'Content-Type: application/json'; }
    send() {}
    abort() { this.aborted = true; this.onabort?.(); }
  }
  (globalThis as {XMLHttpRequest?: unknown}).XMLHttpRequest = TrackingXhr;

  let id = 0;
  const send = (url: string, headers: Record<string, string> = {}) =>
    submit({identifier: `eff-${++id}`, url, method: 'GET', headers, body: null, limit: 1024 * 1024, domain: 'queue_transport', busy: 'busy'});

  // Large library response without credential fields must not invoke JSON.parse in transport.
  const largePayload = JSON.stringify({items: Array.from({length: 500}, (_, i) => ({id: `m-${i}`, title: `Movie ${i}`, overview: 'Contains \u2014 unicode dash'}))});
  const realParse = JSON.parse;
  let parses = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parses++; return realParse(...args); }) as typeof JSON.parse;
  try {
    const reqPromise = send('https://eff-library.test/v1/items');
    const xhr = TrackingXhr.made.at(-1)!;
    xhr.status = 200; xhr.responseURL = xhr.url; xhr.responseText = largePayload;
    xhr.readyState = 3;
    const beforeProgress = textReads;
    xhr.onprogress?.({loaded: 4096});
    xhr.onprogress?.({loaded: 16384});
    assert.equal(textReads, beforeProgress, 'progress with event.loaded must not read responseText');
    xhr.readyState = 4; xhr.onload?.();
    const res = await reqPromise;
    assert.equal(res.body, largePayload);
    assert.equal(parses, 0, 'non-credential 2xx response must not double-parse JSON');
    assert.equal(xhr.onload, null);
    assert.equal(xhr.onprogress, null);
    assert.equal(xhr.onreadystatechange, null);
    assert.equal(xhr.onerror, null);
    assert.equal(xhr.ontimeout, null);
    assert.equal(xhr.onabort, null);
  } finally {
    JSON.parse = realParse;
  }

  // Unicode-escaped credential keys must still be parsed and bound to their origin.
  const escaped = send('https://eff-escaped.test/v1/auth/login');
  const escapedXhr = TrackingXhr.made.at(-1)!;
  escapedXhr.status = 200; escapedXhr.responseURL = escapedXhr.url;
  escapedXhr.responseText = '{"\\u0061ccessToken":"eff-escaped-secret","sessionFamilyId":"fam-eff"}';
  escapedXhr.readyState = 4; escapedXhr.onload?.();
  await escaped;
  await assert.rejects(
    send('https://eff-other.test/v1/me', {Authorization: 'Bearer eff-escaped-secret'}),
    (error: {code?: string}) => error.code === 'credential_origin',
  );

  // Cancelled request must detach all XHR handlers immediately.
  const cancelledId = `eff-${++id}`;
  const cancelledPromise = submit({identifier: cancelledId, url: 'https://eff-cancel.test/v1/items', method: 'GET', headers: {}, body: null, limit: 1024, domain: 'queue_transport', busy: 'busy'});
  const cancelledXhr = TrackingXhr.made.at(-1)!;
  cancel(cancelledId);
  await assert.rejects(cancelledPromise);
  assert.equal(cancelledXhr.aborted, true);
  assert.equal(cancelledXhr.onload, null);
  assert.equal(cancelledXhr.onprogress, null);
  assert.equal(cancelledXhr.onreadystatechange, null);
});

test('event-stream detaches and drops its XHR as soon as the stream ends, even before queued pieces are drained', async () => {
  class StreamXhr {
    static last: StreamXhr | undefined;
    readyState = 0; status = 0; responseText = ''; responseURL = ''; responseType = ''; withCredentials = false;
    url = ''; aborted = false;
    onreadystatechange: (() => void) | null = null;
    onprogress: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    constructor() { StreamXhr.last = this; }
    open(_m: string, url: string) { this.url = url; }
    setRequestHeader() {}
    getAllResponseHeaders() { return 'Content-Type: text/event-stream'; }
    send() {}
    abort() { this.aborted = true; }
  }
  (globalThis as {XMLHttpRequest?: unknown}).XMLHttpRequest = StreamXhr;

  const opening = openNetworkStream('drain-xhr', 'http://192.168.1.20:32500/v1/events', {});
  const xhr = StreamXhr.last!;
  xhr.status = 200; xhr.responseURL = xhr.url; xhr.readyState = 2; xhr.onreadystatechange?.();
  await opening;
  xhr.responseText = 'a'.repeat(20000);
  xhr.readyState = 3; xhr.onprogress?.();
  xhr.readyState = 4; xhr.onload?.();

  // XHR must already be detached and dropped before the consumer drains the queued pieces,
  // without calling abort() on a completed (readyState === 4) handle.
  assert.equal(xhr.aborted, false);
  assert.equal(xhr.onreadystatechange, null);
  assert.equal(xhr.onprogress, null);
  assert.equal(xhr.onload, null);
  assert.equal(xhr.onerror, null);
  assert.equal(xhr.ontimeout, null);

  const first = await readNetworkStream('drain-xhr');
  const second = await readNetworkStream('drain-xhr');
  const done = await readNetworkStream('drain-xhr');
  assert.equal(first.done, false);
  assert.equal(second.done, false);
  assert.equal(Buffer.from(first.data!, 'base64').length + Buffer.from(second.data!, 'base64').length, 20000);
  assert.deepEqual(done, {done: true});
  assert.equal(openStreamCount(), 0);
});

test('parseMedia handles long playlists accurately with binary-search numberAt and zero-copy segmentAtDate', () => {
  const base = 'http://server.test:32500/v1/media/GRANT/index.m3u8?v=1';
  const startMs = Date.parse('2026-10-13T18:00:00Z');
  const parts = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:10', '#EXT-X-MAP:URI="init.mp4"'];
  for (let i = 0; i < 1500; i++) {
    if (i === 0) parts.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(startMs).toISOString()}`);
    parts.push('#EXTINF:6.000,');
    parts.push(i === 5 ? '../alt/s5.m4s' : i === 6 ? '/abs/s6.m4s' : `s${i}.m4s?sig=ok`);
  }
  parts.push('#EXT-X-ENDLIST');
  const list = parseMedia(parts.join('\r\n'), base);
  assert.equal(list.init, 'http://server.test:32500/v1/media/GRANT/init.mp4');
  assert.equal(list.segments.length, 1500);
  assert.equal(list.segments[0].url, 'http://server.test:32500/v1/media/GRANT/s0.m4s?sig=ok');
  assert.equal(list.segments[5].url, 'http://server.test:32500/v1/media/alt/s5.m4s');
  assert.equal(list.segments[6].url, 'http://server.test:32500/abs/s6.m4s');
  assert.equal(numberAt(list, 0), 10);
  assert.equal(numberAt(list, 6), 11);
  assert.equal(numberAt(list, 5999.9), 1009);
  assert.equal(numberAt(list, 99999), 1509);
  assert.equal(segmentAtDate(list, startMs - 1000)?.number, 10);
  assert.equal(segmentAtDate(list, startMs + 100 * 6000 + 2500)?.number, 110);
  assert.equal(segmentAtDate(list, startMs + 2000 * 6000), undefined);
});

test('HlsSource rapid seek storm cleans up superseded SourceBuffer listeners and close() drops retained tracks', async () => {
  const base = 'http://hls-storm.test/v1/media/STORM_GRANT/';
  let text = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n';
  server.routes.set(base + 'init.mp4', segment({init: true}));
  for (let n = 0; n < 40; n++) {
    text += `#EXTINF:6.000,\ns${n}.m4s\n`;
    server.routes.set(`${base}s${n}.m4s`, segment({pts: 1 + n * 6, duration: 6}));
  }
  server.routes.set(base + 'index.m3u8', text + '#EXT-X-ENDLIST\n');

  const player = new VideoPlayer() as any;
  const failures: unknown[] = [];
  const source = new HlsSource(player, base + 'index.m3u8', error => failures.push(error));
  try {
    await source.open(0);
    const buffer = player.source.buffers[0];
    // Hold buffer.updating true while firing a 12-seek storm.
    const origRemove = buffer.remove.bind(buffer);
    buffer.remove = () => { buffer.updating = true; };
    buffer.updating = true;
    for (let i = 1; i <= 12; i++) source.seek(i * 18);
    await Promise.resolve();
    await Promise.resolve();
    assert.ok((buffer.listeners.get('updateend')?.size ?? 0) <= 1, `expected <=1 updateend listener, got ${buffer.listeners.get('updateend')?.size}`);
    // Release the held buffer update and let the final seek complete cleanly.
    buffer.remove = origRemove;
    buffer.updating = false;
    buffer.emit('updateend');
    await until(() => buffer.spans.some(([s, e]: number[]) => s <= 12 * 18 + 1 && e > 12 * 18 + 1));
    assert.deepEqual(failures, []);
  } finally {
    source.close();
  }
  const hls = source as any;
  assert.equal(hls.tracks.length, 0);
  assert.equal(hls.placed.length, 0);
  assert.equal(hls.requests.size, 0);
  assert.equal(hls.pending.size, 0);
});

test('playback skips 10 Hz caption polling when subtitles are off and enables/disables cleanly', async () => {
  const base = 'http://sub-idle.test/v1/media/SUB_IDLE/';
  const subUrl = 'http://sub-idle.test/v1/media/subtitles/SUB_IDLE/res/1';
  let text = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n';
  server.routes.set(base + 'init.mp4', segment({init: true}));
  for (let n = 0; n < 10; n++) {
    text += `#EXTINF:6.000,\ns${n}.m4s\n`;
    server.routes.set(`${base}s${n}.m4s`, segment({pts: 1 + n * 6, duration: 6}));
  }
  server.routes.set(base + 'index.m3u8', text + '#EXT-X-ENDLIST\n');
  server.routes.set(subUrl, {
    status: 200,
    headers: {'Content-Type': 'application/json', ETag: '"s1"'},
    text: JSON.stringify({version: 1, timeDomain: 'source-relative', cues: [{startUs: '1000000', endUs: '4000000', text: 'Active line'}]}),
  });

  const {lease} = await engine.acquire('sub-idle-owner');
  const facts: Array<{type: string; error?: string}> = [];
  const off = playbackEvents.addListener('PorticoPlaybackFact', (f: {type: string; error?: string}) => facts.push(f));
  let rev = 0;
  const binding = {lease, intentId: 1, sessionId: 's', generation: 1, itemId: 'item'};
  const cmd = (more: Record<string, unknown> = {}) => ({
    binding, source: base + 'index.m3u8', paused: true, rate: 1, commandRevision: ++rev,
    connectionState: 'ready', routeRevision: 0, pendingSeek: null, timelineOriginMs: null, audio: null, subtitles: null, ...more,
  }) as never;

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const captionTimers = new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = origSetInterval(fn, ms, ...args);
    if (ms === 100) captionTimers.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    captionTimers.delete(id);
    return origClearInterval(id);
  }) as typeof clearInterval;

  try {
    await engine.command(cmd());
    await until(() => facts.some(f => f.type === 'ready'));
    assert.equal(hasActiveSubtitles(), false);
    assert.equal(captionTimers.size, 0, 'no 100ms caption interval should run while subtitles are off');

    // Enable subtitles: caption polling starts and renders cue at 2s.
    await engine.command(cmd({
      subtitles: {binding: {intentId: 1, sessionId: 's', generation: 1}, mode: 'track', revision: 1, resourceId: 'res', resourceRevision: 1, refreshRevision: 0, offsetUs: '0', documentUrl: subUrl},
    }));
    await until(() => facts.some(f => f.type === 'subtitleStatus' && f.error === ''));
    assert.equal(hasActiveSubtitles(), true);
    assert.equal(captionTimers.size, 1, '100ms caption interval should start once subtitles are enabled');
    const player = world.players.at(-1) as any;
    player.currentTime = 1 + 2;
    await until(() => subtitleDisplay.current().display.text === 'Active line');

    // Disable subtitles: active flag clears, caption interval is stopped, and display clears.
    await engine.command(cmd({subtitles: {binding: {intentId: 1, sessionId: 's', generation: 1}, mode: 'off', revision: 2}}));
    assert.equal(hasActiveSubtitles(), false);
    assert.equal(captionTimers.size, 0, '100ms caption interval must stop when subtitles are turned off');
    assert.equal(subtitleDisplay.current().display.text, '');
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    off.remove();
    await engine.release(lease);
  }
});

test('subtitle displayAt handles 0, 1, and multiple overlapping cues in chronological order', () => {
  const list = parseCueDocument(JSON.stringify({
    version: 1,
    timeDomain: 'source-relative',
    cues: [
      {startUs: '1000000', endUs: '9000000', text: 'First'},
      {startUs: '2000000', endUs: '5000000', text: 'Second', italic: true},
      {startUs: '3000000', endUs: '4000000', text: 'Third', top: true},
    ],
  }));
  assert.equal(displayAt(list, 500000, 0), NOTHING);
  assert.deepEqual(displayAt(list, 1500000, 0), {text: 'First', italic: false, top: false});
  assert.deepEqual(displayAt(list, 3500000, 0), {text: 'First\nSecond\nThird', italic: true, top: true});
});

test('clearSubtitles detaches XHR handlers on in-flight subtitle request', () => {
  class SubXhr {
    static last: SubXhr | undefined;
    readyState = 0; status = 0; responseText = ''; responseURL = ''; timeout = 0; withCredentials = false; aborted = false;
    onreadystatechange: (() => void) | null = null;
    onprogress: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    constructor() { SubXhr.last = this; }
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() {}
    abort() { this.aborted = true; }
  }
  (globalThis as {XMLHttpRequest?: unknown}).XMLHttpRequest = SubXhr;
  applySubtitles(
    {
      binding: {intentId: 1, sessionId: 's', generation: 1}, mode: 'track', revision: 1, resourceId: 'r1', resourceRevision: 1, refreshRevision: 0, offsetUs: '0',
      documentUrl: 'http://sub-detach.test/v1/media/subtitles/G1/r1/1',
    },
    'http://sub-detach.test/v1/media/G1/index.m3u8',
    () => {},
  );
  const xhr = SubXhr.last!;
  clearSubtitles();
  assert.equal(xhr.aborted, true);
  assert.equal(xhr.onreadystatechange, null);
  assert.equal(xhr.onprogress, null);
  assert.equal(xhr.onload, null);
  assert.equal(xhr.onerror, null);
  assert.equal(xhr.ontimeout, null);
});

test('TV remote multiplexer shares one native listener across subscribers and dropped keyboard back-release never leaks a longMenu timer', async () => {
  let connects = 0, disconnects = 0;
  let emitRaw: ((raw: RawRemoteEvent) => void) | undefined;
  let kbOpen = false;
  const mux = createRemoteEventMultiplexer(
    onRaw => {
      connects++;
      emitRaw = onRaw;
      return () => { disconnects++; emitRaw = undefined; };
    },
    () => kbOpen,
  );
  const seenA: TVRemoteEvent[] = [], seenB: TVRemoteEvent[] = [];
  const offA = mux.subscribe(e => seenA.push(e));
  const offB = mux.subscribe(e => seenB.push(e));
  assert.equal(connects, 1);
  assert.equal(mux.listenerCount(), 2);

  emitRaw!({eventType: 'right', eventKeyAction: 0, tag: 7});
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 1);
  assert.deepEqual(seenA[0], {eventType: 'right', eventKeyAction: 0, tag: 7});

  offA();
  assert.equal(disconnects, 0);
  offB();
  assert.equal(disconnects, 1);
  assert.equal(mux.listenerCount(), 0);

  // Dropped back-up while keyboard was open must not swallow the next real back press or leak its hold timer.
  const events: TVRemoteEvent[] = [];
  const translator = createRemoteEventTranslator(e => events.push(e), () => kbOpen);
  kbOpen = true;
  translator.translate({eventType: 'back', eventKeyAction: 0}); // down while keyboard owns back, up dropped
  kbOpen = false;
  translator.translate({eventType: 'back', eventKeyAction: 0});
  translator.translate({eventType: 'back', eventKeyAction: 1});
  assert.deepEqual(events, [{eventType: 'menu'}]);
  await sleep(550);
  assert.deepEqual(events, [{eventType: 'menu'}], 'no leaked longMenu hold timer should fire');
  translator.reset();
});

test('snap rest() discards stale async measureLayout replies during rapid D-pad repeats', () => {
  const callbacks: Array<(x: number, y: number, w: number, h: number) => void> = [];
  const scrolled: number[] = [];
  const scroller = {
    parent: null, horizontal: true, padding: 20, viewport: 1000, content: 3000, seq: 0,
    inner: () => ({}),
    scrollTo: (offset: number) => scrolled.push(offset),
  };
  const makeMark = () => ({
    parent: null, scroller, align: 'start' as const,
    node: {current: {measureLayout: (_rel: unknown, ok: (x: number, y: number, w: number, h: number) => void) => { callbacks.push(ok); }}},
  });
  rest(scroller, makeMark());
  rest(scroller, makeMark());
  assert.equal(callbacks.length, 2);
  // Newer layout resolves first, then older stale layout resolves late.
  callbacks[1](420, 0, 200, 300);
  callbacks[0](120, 0, 200, 300);
  assert.deepEqual(scrolled, [400], 'stale measureLayout reply must not overwrite newer scroll offset');
});

test('typing BackHandler guard is cleaned up once the post-typing window expires', async () => {
  const before = BackHandler.listeners.size;
  typingStarted();
  assert.equal(BackHandler.listeners.size, before + 1);
  typingEnded();
  assert.equal(BackHandler.listeners.size, before + 1);
  await sleep(560);
  assert.equal(BackHandler.listeners.size, before, 'BackHandler listener must be removed after guard window');
});

test('currentCanvas caches metrics while window dimensions are unchanged and recomputes on change', () => {
  Dimensions.window = {width: 960, height: 540, scale: 2, fontScale: 1};
  const first = currentCanvas();
  const second = currentCanvas();
  assert.equal(first, second, 'identical window dimensions should return cached CanvasMetrics');
  assert.equal(first.scale, 1);
  Dimensions.window = {width: 1920, height: 1080, scale: 2, fontScale: 1};
  const third = currentCanvas();
  assert.notEqual(third, first);
  assert.equal(third.scale, 2);
});

test('wrapCanvasMeasure converts measureInWindow from scaled window dp back to 1920x1080 canvas points once', () => {
  Dimensions.window = {width: 960, height: 540, scale: 2, fontScale: 1};
  const host = {
    measureInWindow(cb: (x: number, y: number, w: number, h: number) => void) {
      cb(10, 20, 960, 540);
    },
  };
  wrapCanvasMeasure(host);
  // Wrapping the same host twice must remain idempotent (never double-divide).
  wrapCanvasMeasure(host);
  let measured: number[] = [];
  host.measureInWindow((x, y, w, h) => { measured = [x, y, w, h]; });
  assert.deepEqual(measured, [20, 40, 1920, 1080]);

  // At 1:1 native 1080p window (factor === 1), coordinates pass through unchanged.
  Dimensions.window = {width: 1920, height: 1080, scale: 1, fontScale: 1};
  host.measureInWindow((x, y, w, h) => { measured = [x, y, w, h]; });
  assert.deepEqual(measured, [10, 20, 960, 540]);
});

test('PorticoNetwork caches its path HMAC key across repeated NetInfo updates without re-reading storage', async () => {
  let existsCalls = 0;
  const origExists = KeplerFileSystem.exists;
  KeplerFileSystem.exists = async (path: string) => { existsCalls++; return origExists(path); };
  try {
    PorticoNetwork.startMonitoring();
    const state = {type: 'wifi', isConnected: true, isInternetReachable: true, details: {ipAddress: '192.168.1.50', subnet: '255.255.255.0'}};
    emitNetwork(state);
    await sleep(30);
    const afterFirst = existsCalls;
    assert.ok(afterFirst > 0, 'first path update loads or creates the durable path HMAC key');
    for (let i = 0; i < 10; i++) {
      emitNetwork({...state, details: {ipAddress: `192.168.1.${51 + i}`, subnet: '255.255.255.0'}});
    }
    await sleep(30);
    assert.equal(existsCalls, afterFirst, 'subsequent NetInfo events must reuse the cached path HMAC key');
  } finally {
    KeplerFileSystem.exists = origExists;
  }
});
