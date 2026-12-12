import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {resetWorld, world} from './stubs/w3cmedia.mjs';
import {mp4Init} from './stubs/mp4.mjs';
import {onCredentialExposure} from '../src/bridge/credential-boundary.ts';
import {HlsSource} from '../src/bridge/hls.ts';
import {applySubtitles, clearSubtitles, subtitleDisplay} from '../src/bridge/subtitles.ts';
import {PorticoPlaybackModule as engine, playbackEvents} from '../src/bridge/playback.ts';
import {PorticoSystemMedia, systemMediaEvents, TransportKeys} from '../src/bridge/system-media.ts';

type Answer = {status?: number; text?: string; bytes?: Buffer; headers?: Record<string, string>; url?: string};
const routes = new Map<string, Answer | (() => Answer)>();
const made: KeplerXhr[] = [];
let hold = false;

/** Stand-in matching Kepler's actual XMLHttpRequest.__didReceiveResponse order:
 * HEADERS_RECEIVED (readyState 2) fires synchronously BEFORE responseURL is assigned. */
class KeplerXhr {
  readyState = 0; status = 0; response: unknown = null; responseText = ''; responseURL: string | undefined = undefined;
  responseType = 'text'; timeout = 0; withCredentials = true;
  url = ''; method = ''; aborted = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onreadystatechange: (() => void) | null = null;
  onprogress: ((event: {loaded: number}) => void) | null = null;
  #headers: Record<string, string> = {};
  #answered: Record<string, string> = {};
  #done = false;
  #timer?: ReturnType<typeof setTimeout>;
  constructor() { made.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.#headers[name.toLowerCase()] = value; }
  getResponseHeader(name: string) { return this.#answered[name.toLowerCase()] ?? null; }
  getAllResponseHeaders() { return Object.entries(this.#answered).map(([k, v]) => `${k}: ${v}`).join('\r\n'); }
  send() {
    if (hold) return;
    this.#timer = setTimeout(() => this.deliver(), 0);
  }
  deliver(override?: Answer) {
    if (this.#done) return;
    const raw = override ?? routes.get(this.url);
    const answer = typeof raw === 'function' ? raw() : (raw ?? {status: 404});
    this.status = answer.status ?? 200;
    this.#answered = Object.fromEntries(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    // Real Kepler order: readyState = 2 fires while responseURL is still undefined.
    this.responseURL = undefined;
    this.readyState = 2;
    this.onreadystatechange?.();
    if (this.#done) return;
    this.responseURL = 'url' in answer ? answer.url : this.url;
    if (this.responseType === 'arraybuffer') {
      const b = answer.bytes ?? Buffer.from(answer.text ?? '');
      this.response = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    } else {
      this.responseText = answer.text ?? '';
    }
    this.readyState = 3;
    this.onreadystatechange?.();
    if (this.#done) return;
    this.#done = true;
    this.readyState = 4;
    this.onreadystatechange?.();
    this.onload?.();
  }
  abort() {
    if (this.#done) return;
    this.#done = true;
    clearTimeout(this.#timer);
    this.aborted = true;
    this.onabort?.();
  }
}

(globalThis as {XMLHttpRequest?: unknown}).XMLHttpRequest = KeplerXhr;

afterEach(() => {
  clearSubtitles();
  routes.clear();
  made.length = 0;
  hold = false;
  resetWorld();
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

test('Kepler HEADERS_RECEIVED-before-responseURL ordering succeeds for HLS without false credential exposure', async () => {
  const base = 'http://kepler-hls.test/v1/media/KEPLER_HLS_GRANT/';
  routes.set(base + 'index.m3u8', {
    status: 200,
    text: '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\ns0.m4s\n#EXT-X-ENDLIST\n',
  });
  routes.set(base + 'init.mp4', {status: 200, bytes: mp4Init()});
  routes.set(base + 's0.m4s', {status: 200, bytes: Buffer.from(JSON.stringify({pts: 1, duration: 6}))});

  let exposures = 0;
  const off = onCredentialExposure(e => { if (e.origin === 'http://kepler-hls.test') exposures++; });
  const errors: unknown[] = [];
  const {VideoPlayer} = await import('./stubs/w3cmedia.mjs');
  const player = new VideoPlayer();
  const hls = new HlsSource(player as never, base + 'index.m3u8', error => errors.push(error));
  try {
    await hls.open(0);
    assert.deepEqual(errors, []);
    assert.equal(exposures, 0);
  } finally {
    hls.close();
    off();
  }
});

test('Kepler HLS still fails closed and triggers exposure when final responseURL is absent at load', async () => {
  const base = 'http://kepler-hls-missing.test/v1/media/MISSING_HLS_GRANT/';
  routes.set(base + 'index.m3u8', {status: 200, text: '#EXTM3U\n', url: ''});
  let exposures = 0;
  const off = onCredentialExposure(e => { if (e.origin === 'http://kepler-hls-missing.test') exposures++; });
  const errors: string[] = [];
  const {VideoPlayer} = await import('./stubs/w3cmedia.mjs');
  const player = new VideoPlayer();
  const hls = new HlsSource(player as never, base + 'index.m3u8', error => errors.push(error.message));
  try {
    await hls.open(0);
    assert.equal(errors[0], 'media credential exposed');
    assert.equal(exposures, 1);
  } finally {
    hls.close();
    off();
  }
});

test('Kepler HEADERS_RECEIVED-before-responseURL ordering succeeds for subtitles and refreshRevision preempts stale poll', async () => {
  const media = 'http://kepler-sub.test/v1/media/SUB_GRANT/index.m3u8';
  const docUrl = 'http://kepler-sub.test/v1/media/subtitles/SUB_GRANT/res1/1';
  const cueJson = (text: string) => JSON.stringify({version: 1, timeDomain: 'source-relative', cues: [{startUs: '0', endUs: '5000000', text}]});
  routes.set(docUrl, {status: 200, headers: {'Content-Type': 'application/json', ETag: '"v1"'}, text: cueJson('First')});

  let exposures = 0;
  const off = onCredentialExposure(e => { if (e.origin === 'http://kepler-sub.test') exposures++; });
  const statuses: string[] = [];
  const cmd = (refreshRevision: number) => ({
    binding: {intentId: 1, sessionId: 's', generation: 1},
    mode: 'track', revision: 1, resourceId: 'res1', resourceRevision: 1, refreshRevision,
    offsetUs: '0', documentUrl: docUrl,
  });
  try {
    hold = true;
    applySubtitles(cmd(0), media, error => statuses.push(error));
    const firstReq = made.at(-1)!;
    assert.equal(firstReq.aborted, false);

    // Explicit refreshRevision bump must abort the in-flight request and issue a fresh one.
    routes.set(docUrl, {status: 200, headers: {'Content-Type': 'application/json', ETag: '"v2"'}, text: cueJson('Refreshed')});
    applySubtitles(cmd(1), media, error => statuses.push(error));
    assert.equal(firstReq.aborted, true);
    const secondReq = made.at(-1)!;
    assert.notEqual(secondReq, firstReq);
    secondReq.deliver();

    assert.equal(exposures, 0);
    assert.equal(statuses.at(-1), '');
    assert.equal(subtitleDisplay.current().display.text, 'Refreshed');
  } finally {
    off();
  }
});

test('failed playback engine retires its system media transport keys registration', async () => {
  const {lease} = await engine.acquire('test-owner');
  const facts: Array<{type: string}> = [];
  const sub = playbackEvents.addListener('PorticoPlaybackFact', (fact: {type: string}) => facts.push(fact));
  const owner = {};
  const binding = {lease, intentId: 1, sessionId: 's', generation: 1, itemId: 'item-fail'};
  PorticoSystemMedia.setVideo({itemId: 'item-fail'}, owner, binding);

  const commands: unknown[] = [];
  const cmdSub = systemMediaEvents.addListener('PorticoSystemMediaCommand', (c: unknown) => commands.push(c));
  const captured: TransportKeys[] = [];
  const {VideoPlayer} = await import('./stubs/w3cmedia.mjs');
  const origFocus = VideoPlayer.prototype.setMediaControlFocus;
  VideoPlayer.prototype.setMediaControlFocus = function (...args: unknown[]) {
    if (args[1] instanceof TransportKeys) captured.push(args[1]);
    return Promise.resolve();
  };
  try {
    // Non-HLS source fails immediately with source_not_supported after initialize().
    await engine.command({
      binding, source: 'http://kepler-fail.test/v1/media/FAIL_GRANT/file.mp4',
      paused: false, rate: 1, commandRevision: 1, connectionState: 'ready', routeRevision: 0,
      pendingSeek: null, timelineOriginMs: null, audio: null, subtitles: null,
    } as never);
    await until(() => facts.some(f => f.type === 'error'));
    assert.ok(world.players.length >= 1);
    for (const handler of captured) await handler.handlePlay();
    assert.deepEqual(commands, []);
  } finally {
    VideoPlayer.prototype.setMediaControlFocus = origFocus;
    PorticoSystemMedia.clear(owner);
    cmdSub.remove();
    sub.remove();
    await engine.release(lease);
  }
});
