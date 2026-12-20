import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import * as React from 'react';
import {resetServer, segment, server} from './stubs/server.mjs';
import {resetWorld, world, VideoPlayer} from './stubs/w3cmedia.mjs';
import {HlsSource, parseHttpErrorCode, SourceError} from '../src/bridge/hls.ts';
import {PorticoPlaybackModule as engine, playbackEvents} from '../src/bridge/playback.ts';
import {requestCredentials, verifiedCredentialOrigin} from '../src/bridge/credential-boundary.ts';
import {classifyPlaybackFailure, isStreamReplacedFailure} from '../src/overrides/native-next/platform/playback/playback-failure.ts';
import {isH264TenBitCodec, probeVegaPlayer, resolveVegaOsVersion} from '../src/bridge/capability-probe.ts';
import {normalizeVegaOsVersion, VEGA_FALLBACK_OS_VERSION, vegaCapabilityDocument} from '../src/bridge/capability-profile.ts';
import {probeVegaOutputs} from '../src/bridge/capability-output.ts';
import {capabilityDocumentProblem, type CapabilityDocument} from '../../../packages/client-core/src/client-profile.ts';
import * as focusShim from '../src/shims/focus.tsx';
import type {KeplerFocusManagerLike, Member, NextFocusMap} from '../src/shims/focus.tsx';

for (const origin of ['http://server.test']) {
  requestCredentials(origin + '/v1/system/identity-proof', {}, JSON.stringify({baseUrl: origin, nonce: 'N'.repeat(43)}));
  verifiedCredentialOrigin({kind: 'portico.route-proof', version: '1', baseUrl: origin, nonce: 'N'.repeat(43), fingerprint: 'test-server'});
}

const base = 'http://server.test/v1/media/GRANT/';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

type Fact = Record<string, any>;
let facts: Fact[] = [];
playbackEvents.addListener('PorticoPlaybackFact', (fact: Fact) => facts.push(fact));
const of = (type: string) => facts.filter(fact => fact.type === type);
const player = () => world.players[world.players.length - 1] as any;

let lease = '';
let revision = 0;
afterEach(async () => {
  if (lease) await engine.release(lease);
  lease = '';
  revision = 0;
  facts = [];
  focusShim.resetFocusRecoveryState();
  resetServer();
  resetWorld();
});

async function acquire(): Promise<string> {
  lease = (await engine.acquire('wave4-test-owner')).lease;
  return lease;
}
const binding = (more: object = {}) => ({lease, intentId: 1, sessionId: 'session', generation: 1, itemId: 'item', ...more});
const command = (more: Record<string, unknown> = {}) => ({
  binding: binding(),
  source: base + 'index.m3u8',
  paused: false,
  rate: 1,
  commandRevision: ++revision,
  connectionState: 'ready',
  routeRevision: 0,
  pendingSeek: null,
  timelineOriginMs: null,
  audio: null,
  subtitles: null,
  ...more,
}) as never;

function film(count = 60, bytes = 0, prefix = base) {
  let text = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:7\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n';
  server.routes.set(prefix + 'init.mp4', segment({init: true}));
  for (let n = 0; n < count; n++) {
    text += `#EXTINF:6.000,\ns${n}.m4s\n`;
    server.routes.set(`${prefix}s${n}.m4s`, segment({pts: 1 + n * 6, duration: 6, bytes}));
  }
  server.routes.set(prefix + 'index.m3u8', text + '#EXT-X-ENDLIST\n');
}

async function loadPressableShim() {
  const filePath = fileURLToPath(new URL('../src/shims/pressable.tsx', import.meta.url));
  const source = await readFile(filePath, 'utf8');
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true},
    fileName: filePath,
  });
  const modules: Record<string, unknown> = {
    react: {...React, default: React},
    '@amazon-devices/react-native-kepler': {Pressable: 'Pressable'},
    './focus': focusShim,
    './canvas': {wrapCanvasMeasure: <T,>(value: T) => value},
    './snap': {useSnap: () => undefined},
    './typing': {isTyping: () => false, preferAfterTyping: () => {}},
  };
  const mod = {exports: {} as Record<string, any>};
  compileFunction(outputText, ['require', 'exports', 'module'], {filename: filePath})(
    (specifier: string) => {
      if (specifier in modules) return modules[specifier];
      throw new Error(`Unexpected import: ${specifier}`);
    },
    mod.exports,
    mod,
  );
  return mod.exports;
}

// ── P0-2: 410 stream_replaced JSON error parsing & httpCode propagation ────

test('P0-2: parseHttpErrorCode extracts nested and top-level JSON codes from text and ArrayBuffer bodies cleanly', () => {
  const nested = JSON.stringify({error: {code: 'stream_replaced', message: 'Replaced by newer seek', owner: 'sess-2'}});
  const flat = JSON.stringify({code: 'stream_replaced'});
  const encode = (value: string) => new TextEncoder().encode(value).buffer;

  assert.equal(parseHttpErrorCode(nested), 'stream_replaced');
  assert.equal(parseHttpErrorCode(flat), 'stream_replaced');
  assert.equal(parseHttpErrorCode(encode(nested)), 'stream_replaced');
  assert.equal(parseHttpErrorCode(encode(flat)), 'stream_replaced');

  // Tolerates empty, HTML, binary, malformed JSON, and oversized bodies cleanly.
  assert.equal(parseHttpErrorCode(''), '');
  assert.equal(parseHttpErrorCode('<html>410 Gone</html>'), '');
  assert.equal(parseHttpErrorCode('{not json'), '');
  assert.equal(parseHttpErrorCode(new Uint8Array([0x00, 0xff, 0xfe, 0x42]).buffer), '');
  assert.equal(parseHttpErrorCode('x'.repeat(20_000)), '');
  assert.equal(parseHttpErrorCode(null), '');
});

test('P0-2: 410 stream_replaced segment response propagates httpCode to playback error fact and classifier', async () => {
  film(20);
  const text = JSON.stringify({
    error: {code: 'stream_replaced', message: 'The stream was replaced by a newer seek.'},
  });
  server.routes.set(base + 's1.m4s', {status: 410, text});

  await acquire();
  await engine.command(command());
  await until(() => of('error').length === 1);

  const error = of('error')[0];
  assert.equal(error.httpStatus, 410);
  assert.equal(error.httpCode, 'stream_replaced');
  assert.equal(error.deliveryError, true);
  assert.equal(error.networkError, false);
  assert.equal(error.engineCode, '');
  assert.equal(isStreamReplacedFailure(error), true);
  assert.deepEqual(classifyPlaybackFailure(error), {network: false, engine: null});
});

test('P0-2: 410 stream_replaced playlist response propagates httpCode and live recovery does not swallow it', async () => {
  const originMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const livePlaylist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T12:00:00.000Z',
    '#EXTINF:4.000,',
    's100.m4s',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T12:00:04.000Z',
    '#EXTINF:4.000,',
    's101.m4s',
  ].join('\n');
  server.routes.set(base + 'live.m3u8', livePlaylist);
  server.routes.set(base + 'init.mp4', segment({init: true}));
  server.routes.set(base + 's100.m4s', segment({pts: 0, duration: 4}));
  server.routes.set(base + 's101.m4s', {
    status: 410,
    text: JSON.stringify({error: {code: 'stream_replaced'}}),
  });

  const failures: SourceError[] = [];
  const vp = new VideoPlayer();
  await vp.initialize();
  const hls = new HlsSource(vp as never, base + 'live.m3u8', err => failures.push(err), originMs);
  try {
    await hls.open(0);
    await until(() => failures.length === 1);
  } finally {
    hls.close();
  }

  assert.equal(failures[0]!.status, 410);
  assert.equal(failures[0]!.httpCode, 'stream_replaced');
});

// ── P0-1: Seek-burst coalescing & macrotask yielding ──────────────────────

test('P0-1: rapid HlsSource.seek burst aborts superseded fetches and commits only one flush after coalesce window', async () => {
  film(80);
  const vp = new VideoPlayer();
  await vp.initialize();
  const failures: SourceError[] = [];
  let nowMs = 10_000;
  const hls = new HlsSource(vp as never, base + 'index.m3u8', err => failures.push(err), undefined, () => nowMs);
  try {
    await hls.open(0);
    await until(() => server.log.some(url => url.endsWith('s1.m4s')));

    const buffer = (vp.source as any).buffers[0];
    let flushCalls = 0;
    const origRemove = buffer.remove.bind(buffer);
    buffer.remove = (from: number, to: number) => {
      // Distinguish whole-buffer seek flushes (end >= playlist duration 480s) from trailing-window trims.
      if (from === 0 && to >= 480) flushCalls++;
      return origRemove(from, to);
    };

    // First seek executes immediately; subsequent rapid seeks within 400ms coalesce into one final commit.
    hls.seek(60);
    await sleep(20);
    const afterFirst = flushCalls;
    const requestsBeforeBurst = server.log.length;
    for (let i = 1; i <= 10; i++) {
      nowMs += 30;
      hls.seek(60 + i * 30);
      await sleep(10);
    }
    assert.equal(flushCalls, afterFirst, 'rapid burst seeks must not flush SourceBuffer on every press');

    // Wait for coalesce settle + pump to fetch the final target segment (360s -> s60.m4s).
    await until(() => server.log.slice(requestsBeforeBurst).some(url => url.endsWith('s60.m4s')), 3000);
    assert.equal(flushCalls, afterFirst + 1, 'coalesced burst executes only one final whole-buffer SourceBuffer.remove');
    assert.equal(failures.length, 0);
  } finally {
    hls.close();
  }
});

test('P0-1: rapid PorticoPlaybackModule seek burst coalesces native currentTime writes and settles on final revision', async () => {
  film(80);
  await acquire();
  await engine.command(command());
  await until(() => of('ready').length === 1);

  const vp = player();
  let seekWrites = 0;
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vp), 'currentTime')
    ?? Object.getOwnPropertyDescriptor(vp, 'currentTime');
  let rawTime = Number(vp.currentTime);
  Object.defineProperty(vp, 'currentTime', {
    configurable: true,
    get() { return desc?.get ? desc.get.call(vp) : rawTime; },
    set(v: number) {
      seekWrites++;
      rawTime = v;
      if (desc?.set) desc.set.call(vp, v);
    },
  });

  // 8 rapid FF presses inside the burst window.
  for (let i = 1; i <= 8; i++) {
    await engine.command(command({pendingSeek: {revision: i, positionSeconds: i * 30}}));
    await sleep(15);
  }
  await until(() => of('seekApplied').some(f => f.seekRevision === 8), 3000);
  assert.ok(seekWrites <= 3, `expected coalesced currentTime writes, got ${seekWrites}`);
  const finalSeek = of('seekApplied').find(f => f.seekRevision === 8)!;
  assert.ok(Math.abs(finalSeek.position - 240) < 0.5);
});

test('P0-1: multi-MB SourceBuffer.appendBuffer yields a macrotask turn so watchdog timers run between appends', async () => {
  film(6, 512 * 1024); // 512 KiB segments (>= 256 KiB large-append threshold)
  const vp = new VideoPlayer();
  await vp.initialize();
  let macrotaskTicks = 0;
  let appendsSeen = 0;
  let ticksBeforeSecondAppend = 0;

  const hls = new HlsSource(vp as never, base + 'index.m3u8', () => {});
  const timer = setInterval(() => { macrotaskTicks++; }, 1);
  try {
    await hls.open(0);
    const buffer = (vp.source as any).buffers[0];
    const origAppend = buffer.appendBuffer.bind(buffer);
    buffer.appendBuffer = (data: ArrayBuffer) => {
      appendsSeen++;
      if (appendsSeen === 2) ticksBeforeSecondAppend = macrotaskTicks;
      return origAppend(data);
    };
    await until(() => appendsSeen >= 2, 3000);
  } finally {
    clearInterval(timer);
    hls.close();
  }
  assert.ok(ticksBeforeSecondAppend > 0, 'macrotask timer must run between multi-MB appendBuffer calls');
});

// ── P0-3 & P0-5 & P1: Focus restoration & post-commit setNextFocus ─────────

test('P0-3 / P0-5: focusHostWithRetry retries until Volta commits focusable=true and cancels on superseding focus', async () => {
  let focusedTag: number | undefined;
  let attempts = 0;
  const manager: KeplerFocusManagerLike = {
    getFocused: () => focusedTag,
    focus: tag => {
      attempts++;
      // Simulate Volta dropping the first two pre-commit attempts, then accepting the 3rd.
      if (attempts >= 3) focusedTag = tag;
    },
  };
  const node = {_nativeTag: 3054};
  const stop = focusShim.focusHostWithRetry(node, undefined, manager, [15, 35, 70]);
  await until(() => focusedTag === 3054, 1000);
  stop();
  assert.equal(focusedTag, 3054);
  assert.equal(attempts, 3);

  // A newer focusHost call cancels an in-flight retry for an older node.
  focusedTag = undefined;
  const calls: number[] = [];
  const manager2: KeplerFocusManagerLike = {
    getFocused: () => focusedTag,
    focus: tag => { calls.push(tag); },
  };
  focusShim.focusHostWithRetry({_nativeTag: 100}, undefined, manager2, [20, 50]);
  focusShim.focusHost({_nativeTag: 200}, undefined, manager2);
  await sleep(70);
  assert.deepEqual(calls, [100, 200], 'superseded retry must not steal focus back to tag 100');
});

test('P0-5: recoverLostFocus reclaims focus when native getFocused() is undefined and leaves live focus untouched', () => {
  let nativeTag: number | undefined = 500;
  const focusCalls: number[] = [];
  const manager: KeplerFocusManagerLike = {
    getFocused: () => nativeTag,
    focus: tag => {
      focusCalls.push(tag);
      nativeTag = tag;
    },
  };
  const member: Member = {node: () => ({_nativeTag: 42}), open: true, live: true, prefers: true};
  const cleanup = focusShim.registerLiveMember(member);
  try {
    // While Volta holds valid focus (500), recoverLostFocus is a no-op.
    assert.equal(focusShim.recoverLostFocus(manager), false);
    assert.deepEqual(focusCalls, []);

    // When Volta clears focus ("Clear the focus from the renderObject"), getFocused() becomes undefined.
    nativeTag = undefined;
    assert.equal(focusShim.recoverLostFocus(manager), true);
    assert.deepEqual(focusCalls, [42]);
    assert.equal(nativeTag, 42);
  } finally {
    cleanup();
  }
});

test('P1: Pressable post-layout commit flushes waiting source setNextFocus edges (repairs pre-commit invalid toTag)', async () => {
  const pressable = await loadPressableShim();
  pressable.resetPressableTagTracking();

  const setCalls: Array<[number, number, string]> = [];
  const manager: KeplerFocusManagerLike = {
    setNextFocus: (from, to, dir) => setCalls.push([from, to, dir]),
    clearNextFocus: () => {},
  };

  const fromNode = {_nativeTag: 10};
  const applied: NextFocusMap = {};
  const appliedFromTag = {current: null as number | null};

  pressable.notePressableTagAttached(10);
  pressable.notePressableTagAttached(20);
  // Initial sync before tag 20 finishes native layout.
  pressable.guardedSyncKeplerNextFocus(fromNode, {right: 20}, applied, appliedFromTag, true, manager);
  assert.deepEqual(setCalls, [[10, 20, 'right']]);

  // Register resync waiter for uncommitted toTag 20.
  let resynced = false;
  const unsub = pressable.awaitPressableTagCommit(20, () => {
    resynced = true;
    pressable.guardedSyncKeplerNextFocus(fromNode, {right: 20}, applied, appliedFromTag, true, manager, true);
  });
  assert.equal(resynced, false);

  // Once tag 20 finishes Fabric layout, waiter runs and force-reapplies setNextFocus(10, 20, 'right').
  pressable.notePressableTagCommitted(20);
  unsub();
  assert.equal(resynced, true);
  assert.deepEqual(setCalls, [[10, 20, 'right'], [10, 20, 'right']]);
  pressable.resetPressableTagTracking();
});

// ── P1/P2: Capability doc fields, H.264 10-bit honesty, freeze log, Icon ──

test('P1/P2: Vega fallback and probed capability docs advertise frameRateModes [constant, variable] and non-empty osVersion', async () => {
  const fallback = vegaCapabilityDocument({model: 'AFTSS', osVersion: '', appVersion: '0.1.0'});
  assert.equal(capabilityDocumentProblem(fallback), null);
  assert.equal(fallback.client.osVersion, VEGA_FALLBACK_OS_VERSION);
  assert.ok(fallback.engines.native.video?.length);
  for (const codec of fallback.engines.native.video!) {
    assert.deepEqual(codec.frameRateModes, ['constant', 'variable']);
  }

  // Probed output preserves frameRateModes and real osVersion.
  const baseDoc: CapabilityDocument = {
    ...fallback,
    engines: {
      native: {
        ...fallback.engines.native,
        evidence: 'probed',
        video: [{codec: 'h264', bitDepths: [8], maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60, dynamicRanges: ['sdr'], evidence: 'probed'}],
      },
    },
  };
  const outputs = await probeVegaOutputs(baseDoc, async () => ({supported: true}), {
    yieldSlice: async () => {},
    mediaSourceSupports: () => true,
    displayProbe: () => ({width: 1920, height: 1080, dynamicRanges: ['sdr'], hdrDisabledBySystem: false}),
  });
  assert.deepEqual(outputs.engines.native.video?.[0]?.frameRateModes, ['constant', 'variable']);

  const merged = vegaCapabilityDocument({model: 'AFTSS', osVersion: '1.1.2400', appVersion: '0.1.0'}, null, {}, outputs);
  assert.equal(merged.client.osVersion, '1.1.2400');
  assert.deepEqual(merged.engines.native.video?.[0]?.frameRateModes, ['constant', 'variable']);
});

test('P1/P2: normalizeVegaOsVersion and resolveVegaOsVersion read Kepler SystemInfo / DeviceInfo with clean fallback', async () => {
  assert.equal(normalizeVegaOsVersion(''), VEGA_FALLBACK_OS_VERSION);
  assert.equal(normalizeVegaOsVersion('unknown'), VEGA_FALLBACK_OS_VERSION);
  assert.equal(normalizeVegaOsVersion('  1.1.1234  '), '1.1.1234');

  assert.equal(
    await resolveVegaOsVersion({
      getSystemInfo: () => ({
        getOperatingSystemInfo: () => ({
          getVersion: async () => '1.1',
          getBuildInfo: () => ({getId: async () => '901010150820'}),
        }),
      }),
      platformConstants: {Release: ''},
      platformVersion: '',
    }),
    '1.1 (901010150820)',
  );
  assert.equal(
    await resolveVegaOsVersion({
      getSystemInfo: () => ({
        getOperatingSystemInfo: () => ({
          getVersion: async () => '',
          getBuildInfo: () => ({getDisplayName: async () => 'Kepler/1.1'}),
        }),
      }),
      platformConstants: {Release: ''},
      platformVersion: '',
    }),
    'Kepler/1.1',
  );
  assert.equal(
    await resolveVegaOsVersion({
      getSystemInfo: () => null,
      deviceInfo: {getSystemVersion: () => '1.0.99'},
      platformConstants: {Release: ''},
      platformVersion: '',
    }),
    '1.0.99',
  );
  assert.equal(
    await resolveVegaOsVersion({
      getSystemInfo: () => null,
      deviceInfo: {getSystemVersion: () => 'unknown'},
      platformConstants: {Release: ''},
      platformVersion: '',
    }),
    VEGA_FALLBACK_OS_VERSION,
  );
});

test('P1/P2: Vega capability probe and document never falsely claim 10-bit H.264 High 10', async () => {
  assert.equal(isH264TenBitCodec('video/mp4; codecs="avc1.6e0028"'), true);
  assert.equal(isH264TenBitCodec('video/mp4; codecs="avc1.6e0033"'), true);
  assert.equal(isH264TenBitCodec('video/mp4; codecs="avc1.640028"'), false);

  // Even when w3cmedia falsely reports isTypeSupported(avc1.6e0028) === true, probeVegaPlayer keeps H.264 8-bit only.
  world.refuse = null;
  const probed = await probeVegaPlayer(true, {
    yieldSlice: async () => {},
    displayProbe: () => ({width: 1920, height: 1080, dynamicRanges: ['sdr'], hdrDisabledBySystem: false}),
  });
  assert.ok(probed);
  const h264 = probed.engines.native.video?.find(v => v.codec === 'h264');
  assert.ok(h264);
  assert.deepEqual(h264.bitDepths, [8]);
  assert.deepEqual(h264.frameRateModes, ['constant', 'variable']);

  // vegaCapabilityDocument also strips unverified 10-bit H.264 without a probed 10-bit limit.
  const tainted: CapabilityDocument = {
    ...probed,
    engines: {
      native: {
        ...probed.engines.native,
        video: [{codec: 'h264', bitDepths: [8, 10], maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60, dynamicRanges: ['sdr'], evidence: 'probed'}],
      },
    },
  };
  const sanitized = vegaCapabilityDocument({model: 'AFTSS', osVersion: '1.1', appVersion: '0.1.0'}, null, {}, tainted);
  assert.deepEqual(sanitized.engines.native.video?.find(v => v.codec === 'h264')?.bitDepths, [8]);
});

test('P1/P2: mid-play freeze watchdog logs once when armed (never per-tick spam)', async () => {
  film(20);
  await acquire();
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    await engine.command(command());
    await until(() => of('ready').length === 1);
    const vp = player();
    let frames = 0;
    vp.getVideoPlaybackQuality = () => ({totalVideoFrames: frames});
    vp.currentTime = 2;
    frames = 10;
    await sleep(600);
    vp.currentTime = 3;
    frames = 40;
    await sleep(600);
    vp.currentTime = 4;
    frames = 70;
    await sleep(600);
    vp.currentTime = 5;
    frames = 100;
    await sleep(600);
  } finally {
    console.warn = origWarn;
  }
  const armedLogs = warnings.filter(line => line.includes('mid-play freeze watchdog armed'));
  assert.equal(armedLogs.length, 1, `expected exactly 1 armed log, got ${armedLogs.length}: ${warnings.join(' | ')}`);
});

test('P0-1 regression: cancelPendingSeek followed by in-buffer seek restarts the HLS pump', async () => {
  film(30);
  const vp = new VideoPlayer();
  await vp.initialize();
  const failures: SourceError[] = [];
  const hls = new HlsSource(vp as never, base + 'index.m3u8', err => failures.push(err));
  try {
    await hls.open(0);
    // Wait until at least s3.m4s (~19-25s) is buffered.
    await until(() => server.log.some(url => url.endsWith('s3.m4s')), 3000);
    const beforeBurst = server.log.length;
    // Burst cancel stops the running pump; then delayed seek lands inside the already-buffered range (10s).
    hls.cancelPendingSeek(10);
    await sleep(30);
    hls.seek(10, true);
    // Advance element clock near end of initial buffer so restarted pump fetches further segments.
    vp.currentTime = 20;
    await until(() => server.log.slice(beforeBurst).some(url => /s([5-9]|1\d)\.m4s$/.test(url)), 3000);
    assert.equal(failures.length, 0);
  } finally {
    hls.close();
  }
});

test('P0-2 regression: late seeked event during burst coalesce window does not cancel or fail the queued seek', async () => {
  film(60);
  await acquire();
  await engine.command(command());
  await until(() => of('ready').length === 1);

  const vp = player();
  // Wait for initial buffer around 0-30s.
  await until(() => server.log.some(url => url.endsWith('s4.m4s')), 3000);

  // Seek 1 executes immediately inside the buffer (10s); seek 2 arrives 20ms later (20s) and is coalesced for 180ms.
  await engine.command(command({pendingSeek: {revision: 1, positionSeconds: 10}}));
  await sleep(20);
  await engine.command(command({pendingSeek: {revision: 2, positionSeconds: 20}}));
  // Simulate a late `seeked` event from seek 1 arriving at 10s inside the 180ms coalesce window.
  vp.emit('seeked');
  await until(() => of('seekApplied').some(f => f.seekRevision === 2), 3000);

  assert.equal(of('seekFailed').length, 0, 'late seeked from seek 1 must never emit seekFailed for seek 2');
  const applied = of('seekApplied').find(f => f.seekRevision === 2)!;
  assert.ok(Math.abs(applied.position - 20) < 0.5);
});

test('P1-3 regression: recoverLostFocus returns false when getFocused is missing or throws', () => {
  let focused = 0;
  const member: Member = {
    prefers: true,
    open: true,
    live: true,
    node: () => ({_nativeTag: 42}),
  };
  const cleanup = focusShim.registerLiveMember(member);
  try {
    assert.equal(focusShim.recoverLostFocus(undefined), false);
    assert.equal(focusShim.recoverLostFocus({focus: () => { focused++; }}), false);
    assert.equal(focusShim.recoverLostFocus({getFocused: () => { throw new Error('boom'); }, focus: () => { focused++; }}), false);
    assert.equal(focused, 0);
  } finally {
    cleanup();
  }
});
