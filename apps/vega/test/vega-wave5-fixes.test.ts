import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  blurKeplerFocus,
  focusHost,
  notifyModalClosed,
  resolveKeplerTag,
  syncKeplerNextFocus,
  type KeplerFocusManagerLike,
  type NextFocusMap,
} from '../src/shims/focus.tsx';
import {finiteRemoveEnd, HlsSource, MAX_NATIVE_REMOVE_SECONDS, type SourceError} from '../src/bridge/hls.ts';
import {PorticoPlaybackModule, playbackEvents} from '../src/bridge/playback.ts';
import {mp4Init} from './stubs/mp4.mjs';
import {resetServer, segment, server} from './stubs/server.mjs';
import {resetWorld, world, VideoPlayer} from './stubs/w3cmedia.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = 'https://media.example.test/v1/media/GRANT/';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, limit = 4000): Promise<void> {
  const stop = Date.now() + limit;
  while (!check()) {
    if (Date.now() > stop) throw new Error('timed out waiting for condition');
    await wait(10);
  }
}

afterEach(() => {
  resetServer();
  resetWorld();
});

test('BUG-095 / BUG-078 / BUG-090: focusHost invokes Kepler FocusManager.focus(tag) and preserves requestTVFocus fallback', () => {
  const focusedTags: number[] = [];
  const manager: KeplerFocusManagerLike = {
    focus(tag) { focusedTags.push(tag); },
  };
  let fallbackCalls = 0;
  const host = {
    _nativeTag: 1420,
    requestTVFocus() { fallbackCalls++; },
  };

  assert.equal(resolveKeplerTag(host), 1420);
  assert.equal(resolveKeplerTag(77), 77);
  assert.equal(resolveKeplerTag({}), null);

  focusHost(host, undefined, manager);
  assert.deepEqual(focusedTags, [1420], 'Kepler FocusManager.focus must be invoked with resolved numeric tag');
  assert.equal(fallbackCalls, 1, 'requestTVFocus fallback stays intact');

  // If FocusManager.focus throws, requestTVFocus still executes safely.
  const throwingManager: KeplerFocusManagerLike = {
    focus() { throw new Error('FocusManager unavailable'); },
  };
  focusHost(host, () => { fallbackCalls++; }, throwingManager);
  assert.equal(fallbackCalls, 2);
});

test('BUG-095 / BUG-078 / BUG-090: blurKeplerFocus blurs active native modal tag before RCTModalHostView teardown', () => {
  const blurred: number[] = [];
  let activeTag: number | undefined = 9901;
  const manager: KeplerFocusManagerLike = {
    getFocused: () => activeTag,
    blur(tag) { blurred.push(tag); activeTag = undefined; },
  };

  blurKeplerFocus(manager);
  assert.deepEqual(blurred, [9901], 'active native focus tag must be blurred before modal teardown');

  // Calling again when nothing is focused is a safe no-op.
  blurKeplerFocus(manager);
  assert.deepEqual(blurred, [9901]);

  // notifyModalClosed is safe with no mounted guides.
  notifyModalClosed();
});

test('BUG-076 & BUG-090: syncKeplerNextFocus pushes dynamic nextFocusRight changes to Kepler FocusManager and clears on removal', () => {
  const ops: Array<Readonly<{op: string; from: number; to?: number; dir: string}>> = [];
  const manager: KeplerFocusManagerLike = {
    setNextFocus(fromTag, toTag, direction) { ops.push({op: 'set', from: fromTag, to: toTag, dir: direction}); },
    clearNextFocus(fromTag, direction = 'all') { ops.push({op: 'clear', from: fromTag, dir: direction}); },
  };
  const railItem = {_nativeTag: 500};
  const applied: NextFocusMap = {};

  // Initial Home wiring: nextFocusRight -> Home Continue Watching card (1001).
  syncKeplerNextFocus(railItem, {up: 499, down: 501, left: 500, right: 1001}, applied, manager);
  assert.deepEqual(ops, [
    {op: 'set', from: 500, to: 499, dir: 'up'},
    {op: 'set', from: 500, to: 501, dir: 'down'},
    {op: 'set', from: 500, to: 500, dir: 'left'},
    {op: 'set', from: 500, to: 1001, dir: 'right'},
  ]);

  // Unchanged re-render performs zero redundant TurboModule calls.
  ops.length = 0;
  syncKeplerNextFocus(railItem, {up: 499, down: 501, left: 500, right: 1001}, applied, manager);
  assert.deepEqual(ops, []);

  // Switching to Search updates ONLY nextFocusRight -> keyboard key "a" (2002).
  syncKeplerNextFocus(railItem, {up: 499, down: 501, left: 500, right: 2002}, applied, manager);
  assert.deepEqual(ops, [{op: 'set', from: 500, to: 2002, dir: 'right'}]);

  // Switching to Music updates ONLY nextFocusRight -> Timecode Sessions card (3003).
  ops.length = 0;
  syncKeplerNextFocus(railItem, {up: 499, down: 501, left: 500, right: 3003}, applied, manager);
  assert.deepEqual(ops, [{op: 'set', from: 500, to: 3003, dir: 'right'}]);

  // Clearing nextFocusRight (or becoming unreachable) invokes clearNextFocus cleanly.
  ops.length = 0;
  syncKeplerNextFocus(railItem, {up: 499, down: 501, left: 500, right: undefined}, applied, manager);
  assert.deepEqual(ops, [{op: 'clear', from: 500, dir: 'right'}]);
});

test('BUG-090 & BUG-095: Modal shim blurs Kepler focus on close and Guide drives destinations via prop only (no premature Commands.setDestinations)', () => {
  const rnShim = fs.readFileSync(path.join(appDir, 'src/shims/react-native.ts'), 'utf8');
  assert.match(rnShim, /blurKeplerFocus\(\)/, 'Modal shim must blur Kepler focus before teardown');
  assert.match(rnShim, /notifyModalClosed\(\)/, 'Modal shim must notify front guides after closing');

  const focusShim = fs.readFileSync(path.join(appDir, 'src/shims/focus.tsx'), 'utf8');
  assert.equal(
    focusShim.includes('own.call(node, next'),
    false,
    'Guide.setDestinations must drive reconciled destinations prop without eager pre-commit Commands.setDestinations',
  );
});

test('XCODE-04: finiteRemoveEnd never passes Number.MAX_SAFE_INTEGER to native W3CMediaTurboModule.sourceBuffer_Remove', () => {
  assert.equal(finiteRemoveEnd(Number.MAX_SAFE_INTEGER, 180.052, [[107, 111]], 180.052), 181.052);
  assert.equal(finiteRemoveEnd(Number.MAX_SAFE_INTEGER, NaN, [[107, 115]], 110), 116);
  assert.equal(finiteRemoveEnd(Number.MAX_SAFE_INTEGER, NaN, [], 0), MAX_NATIVE_REMOVE_SECONDS);
  assert.ok(finiteRemoveEnd(Number.MAX_SAFE_INTEGER, 180, [], 0) <= MAX_NATIVE_REMOVE_SECONDS);
  assert.equal(finiteRemoveEnd(79.5, 180, [[0, 111]], 180), 79.5);
});

test('XCODE-04: separate-audio HEVC 10-bit resume at 1:49 (109s) keeps primed video without flushing or overflowing SourceBuffer.remove', async () => {
  const videoInit = mp4Init(['hvc1']);
  const audioInit = mp4Init(['mp4a']);
  const segDur = 4;
  const count = 45; // 180s total (matching Timecode HEVC 10bit)

  let videoPlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="v-init.mp4"\n';
  let audioPlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="a-init.mp4"\n';
  for (let n = 0; n < count; n++) {
    videoPlaylist += `#EXTINF:${segDur}.0,\nv${n}.m4s\n`;
    audioPlaylist += `#EXTINF:${segDur}.0,\na${n}.m4s\n`;
    server.routes.set(`${base}v${n}.m4s`, segment({pts: n * segDur, duration: segDur, bytes: 12000}));
    server.routes.set(`${base}a${n}.m4s`, segment({pts: n * segDur, duration: segDur, bytes: 4000}));
  }
  videoPlaylist += '#EXT-X-ENDLIST\n';
  audioPlaylist += '#EXT-X-ENDLIST\n';

  server.routes.set(
    `${base}master.m3u8`,
    '#EXTM3U\n'
      + '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"\n'
      + '#EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS="hvc1.2.4.L120.B0,mp4a.40.2",AUDIO="aud"\n'
      + 'video.m3u8\n',
  );
  server.routes.set(`${base}video.m3u8`, videoPlaylist);
  server.routes.set(`${base}audio.m3u8`, audioPlaylist);
  server.routes.set(`${base}v-init.mp4`, {bytes: videoInit});
  server.routes.set(`${base}a-init.mp4`, {bytes: audioInit});

  const player = new VideoPlayer();
  const failures: SourceError[] = [];
  const source = new HlsSource(player as never, `${base}master.m3u8`, error => failures.push(error));
  try {
    await source.open(109);
    const mediaSource = player.source as unknown as {buffers: Array<{remove: (from: number, to: number) => void; spans: Array<[number, number]>}>};
    const removeCalls: Array<{buffer: number; from: number; to: number}> = [];
    for (let idx = 0; idx < mediaSource.buffers.length; idx++) {
      const buf = mediaSource.buffers[idx]!;
      const origRemove = buf.remove.bind(buf);
      buf.remove = (from: number, to: number) => {
        removeCalls.push({buffer: idx, from, to});
        if (to > MAX_NATIVE_REMOVE_SECONDS) {
          throw new Error('Turbo Module native method threw an exception');
        }
        origRemove(from, to);
      };
    }

    // Immediate resume seek to 109s (matching Engine.loaded() -> apply(pendingSeek: 109)) must NOT
    // flush the primed video buffer or call SourceBuffer.remove while audio is still fetching seg 27.
    const resumeTime = source.seek(109);
    assert.equal(resumeTime, 109);
    assert.equal(removeCalls.length, 0, 'initial resume seek to 109s must not flush freshly primed video');

    // Pump fills audio at 109s cleanly with zero failures.
    await until(() => mediaSource.buffers[1]!.spans.some(([s, e]: [number, number]) => s <= 109 && e > 109));
    assert.deepEqual(failures, []);

    // A subsequent far seek (to 12s) DOES clear buffers, and passes a strictly finite end bound.
    source.seek(12);
    await until(() => removeCalls.length >= 2);
    assert.ok(removeCalls.every(call => call.to <= MAX_NATIVE_REMOVE_SECONDS && call.to < Number.MAX_SAFE_INTEGER));
    assert.deepEqual(failures, []);
  } finally {
    source.close();
  }
});

test('XCODE-04 / V-8: startup media error with unset code (GStreamer GST_STATE_CHANGE_FAILURE) classifies as short-lived engine_error for transcode fallback', async () => {
  const seg = segment({pts: 0, duration: 4, bytes: 4096});
  server.routes.set(`${base}index.m3u8`, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\ns0.m4s\n#EXT-X-ENDLIST\n');
  server.routes.set(`${base}init.mp4`, {bytes: mp4Init(['hvc1'])});
  server.routes.set(`${base}s0.m4s`, seg);

  const facts: Array<Record<string, unknown>> = [];
  const sub = playbackEvents.addListener('PorticoPlaybackFact', (fact: Record<string, unknown>) => facts.push(fact));
  const {lease} = await PorticoPlaybackModule.acquire('xcode04-test');
  try {
    await PorticoPlaybackModule.command({
      binding: {lease, intentId: 1, sessionId: 'sess-1', generation: 1, itemId: 'hevc-10bit'},
      source: `${base}index.m3u8`,
      paused: false,
      rate: 1,
      commandRevision: 1,
    });
    await until(() => world.players.length > 0 && world.players[0]!.initialized);
    const activePlayer = world.players[0]!;
    // Simulate GStreamer GST_STATE_CHANGE_FAILURE before firstFrame with code 0 / null error.
    (activePlayer as {error: unknown}).error = {code: 0};
    activePlayer.emit('error');
    await until(() => facts.some(fact => fact.type === 'error'));
    const errorFact = facts.find(fact => fact.type === 'error')!;
    assert.equal(errorFact.engineCode, 'engine_error');
    assert.equal(errorFact.uncertain, false);
    assert.equal(errorFact.hasPlayed, false);
  } finally {
    sub.remove();
    await PorticoPlaybackModule.release(lease);
  }
});
