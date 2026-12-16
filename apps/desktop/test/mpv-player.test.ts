import assert from 'node:assert/strict';
import test from 'node:test';
import {capabilityDocumentProblem} from '../../../packages/client-core/src/client-profile.ts';
import {MpvPlayer, withDesktopMpv} from '../src/mpv-player.ts';
import type {WebPlayerNotice} from '../../../web/src/platform/playback/web-media-player.ts';

/** Records the app commands and answers `mpv_observe` with the reading set last. */
function app(failCommand?: (command: string) => string | undefined) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  let reading = {state: 'playing', positionMs: 0, durationMs: 60_000, rate: 1, volume: 100, muted: false};
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    const failure = failCommand?.(command);
    if (failure) throw new Error(failure);
    return (command === 'mpv_observe' ? reading : undefined) as T;
  };
  return {calls, invoke, set: (next: Partial<typeof reading>) => { reading = {...reading, ...next}; }};
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const source = {
  url: '/v1/media/g/original',
  generation: 4,
  mode: 'direct' as const,
  startPositionMs: 30_000,
  subtitles: [{trackId: 'sub_en', format: 'vtt', url: '/v1/media/g/sub/en'}],
  autoplay: true,
  engine: 'mpv' as const,
};

test('mpv is handed the server address of the presentation and followed by its readings', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const heard: string[] = [];
  player.onEvent(event => heard.push(`${event.type} ${event.observation.state} ${event.observation.positionMs}`));
  player.load(source);
  await settle();
  assert.deepEqual(mpv.calls[0], ['mpv_load', {url: 'http://server.test/v1/media/g/original', startMs: 30_000, autoplay: true}]);
  assert.equal(player.loaded, 4);
  mpv.set({positionMs: 31_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.deepEqual(heard, ['state playing 31000']);
  player.dispose();
});

test('a closed mpv window reads as paused where it was, emits unsolicited pause, and Play opens it again there', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const notices: WebPlayerNotice[] = [];
  player.onNotice(n => notices.push(n));
  player.load(source);
  await settle();
  mpv.set({positionMs: 45_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  mpv.set({state: 'idle', positionMs: 0});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.equal(player.observe().state, 'paused');
  assert.equal(player.observe().positionMs, 45_000);
  assert.deepEqual(notices, [{type: 'unsolicited', state: 'paused'}]);
  player.play();
  await settle(); await settle();
  assert.deepEqual(mpv.calls.at(-1), ['mpv_load', {url: 'http://server.test/v1/media/g/original', startMs: 45_000, autoplay: true}]);
  player.dispose();
});

test('unsolicited pause, resume, seek, and EOF inside mpv are relayed cleanly', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, () => 'Blade Runner');
  const notices: WebPlayerNotice[] = [];
  const events: string[] = [];
  player.onNotice(n => notices.push(n));
  player.onEvent(e => events.push(`${e.type}:${e.observation.state}:${e.observation.positionMs}`));
  player.load(source);
  await settle();
  assert.deepEqual(mpv.calls[0], ['mpv_load', {url: 'http://server.test/v1/media/g/original', startMs: 30_000, autoplay: true, title: 'Blade Runner'}]);

  mpv.set({state: 'playing', positionMs: 30_500});
  await (player as unknown as {poll(): Promise<void>}).poll();

  // User presses Space in mpv window -> unsolicited pause.
  mpv.set({state: 'paused', positionMs: 31_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.deepEqual(notices, [{type: 'unsolicited', state: 'paused'}]);

  // User scrubs inside mpv while paused -> seeked event.
  mpv.set({state: 'paused', positionMs: 45_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.ok(events.includes('seeked:paused:45000'));

  // User presses Space in mpv window -> unsolicited playing.
  mpv.set({state: 'playing', positionMs: 45_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.deepEqual(notices.at(-1), {type: 'unsolicited', state: 'playing'});

  // Playback reaches EOF -> ended state without spurious unsolicited pause.
  mpv.set({state: 'ended', positionMs: 60_000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.equal(player.observe().state, 'ended');
  assert.equal(notices.length, 2);
  player.dispose();
});

test('volume, mute, and sidecar subtitle deduplication are wired end-to-end', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  player.load(source);
  await settle();
  player.setVolume(0.65);
  player.setMuted(true);
  assert.equal(player.observe().volume, 0.65);
  assert.equal(player.observe().muted, true);
  assert.deepEqual(mpv.calls.filter(([c]) => c === 'mpv_command'), [
    ['mpv_command', {action: 'volume', value: 65}],
    ['mpv_command', {action: 'mute', value: 1}],
  ]);

  player.selectSidecarSubtitle('sub_en');
  player.selectSidecarSubtitle('sub_en');
  assert.deepEqual(mpv.calls.filter(([c]) => c === 'mpv_subtitle'), [
    ['mpv_subtitle', {url: 'http://server.test/v1/media/g/sub/en'}],
  ], 'duplicate selection of the same sidecar is skipped');

  player.selectSidecarSubtitle(null);
  assert.deepEqual(mpv.calls.filter(([c]) => c === 'mpv_subtitle').at(-1), ['mpv_subtitle', {url: null}]);
  player.dispose();
});

test('the file\'s own tracks the presentation names are picked once mpv has opened it', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  player.load({...source, fileTracks: {audio: 2, subtitle: -1}});
  await settle();
  mpv.set({state: 'loading'});
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.ok(!mpv.calls.some(([command]) => command === 'mpv_tracks'), 'not before mpv has the file open');
  mpv.set({state: 'playing'});
  await (player as unknown as {poll(): Promise<void>}).poll();
  await (player as unknown as {poll(): Promise<void>}).poll();
  assert.deepEqual(mpv.calls.filter(([command]) => command === 'mpv_tracks'), [['mpv_tracks', {audio: 2, subtitle: -1}]]);
  player.dispose();
});

test('track_unavailable degrades gracefully without failing playback', async () => {
  const mpv = app(cmd => cmd === 'mpv_tracks' ? 'track_unavailable' : undefined);
  const player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const errors: string[] = [];
  player.onEvent(e => { if (e.type === 'error') errors.push(e.code); });
  player.load({...source, fileTracks: {audio: 9}});
  await settle();
  mpv.set({state: 'playing', positionMs: 1000});
  await (player as unknown as {poll(): Promise<void>}).poll();
  await settle();
  assert.deepEqual(errors, [], 'track_unavailable must not emit engine_failure');
  assert.equal(player.observe().state, 'playing');
  player.dispose();
});

test('stale async play() after unload/pause does not revive source, invalid seek/rate are ignored, and failed sidecar rolls back', async () => {
  let resolveObserve: ((r: {state: string; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean}) => void) | undefined;
  let failSubtitle = true;
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    if (command === 'mpv_observe') {
      return await new Promise<T>(resolve => {
        resolveObserve = resolve as unknown as typeof resolveObserve;
      });
    }
    if (command === 'mpv_subtitle' && failSubtitle) {
      failSubtitle = false;
      throw new Error('mpv_refused');
    }
    return undefined as T;
  };
  const player = new MpvPlayer(invoke, path => 'http://server.test' + path);
  player.load(source);
  await settle();

  // Invalid seek / rate values are ignored instead of poisoning mpv_command.
  player.seek(Number.NaN);
  player.seek(Number.POSITIVE_INFINITY);
  player.setRate(0);
  player.setRate(-2);
  player.setRate(Number.NaN);
  assert.equal(calls.filter(([c]) => c === 'mpv_command').length, 0);

  // Failed sidecar subtitle rolls back activeSidecarUrl so retrying succeeds.
  player.selectSidecarSubtitle('sub_en');
  await settle();
  player.selectSidecarSubtitle('sub_en');
  await settle();
  assert.equal(calls.filter(([c]) => c === 'mpv_subtitle').length, 2, 'retry after failed sidecar is not deduplicated away');

  // Move to paused state, call play() (which starts async mpv_observe), then unload before observe resolves.
  const observePromise = (player as unknown as {poll(): Promise<void>}).poll();
  resolveObserve!({state: 'paused', positionMs: 10_000, durationMs: 60_000, rate: 1, volume: 100, muted: false});
  await observePromise;
  const loadsBefore = calls.filter(([c]) => c === 'mpv_load').length;
  player.play();
  player.unload();
  resolveObserve!({state: 'idle', positionMs: 0, durationMs: 60_000, rate: 1, volume: 100, muted: false});
  await settle();
  assert.equal(calls.filter(([c]) => c === 'mpv_load').length, loadsBefore, 'stale play() must not re-load after unload()');
  player.dispose();
});

test('configured passthrough and exclusive audio options propagate to capabilities and mpv_command on load', async () => {
  const base = {
    version: 2,
    client: {family: 'chromium', form: 'desktop', platform: 'windows', os: 'windows', app: 'Portico Desktop', appVersion: '0.0.0'},
    engines: {native: {evidence: 'probed'}},
  } as never;
  const plain = withDesktopMpv(base);
  const withPass = withDesktopMpv(base, {passthrough: true, passthroughCodecs: ['ac3', 'truehd'], audioExclusive: true});
  assert.deepEqual(plain.engines.mpv?.audioPassthrough, []);
  assert.equal(capabilityDocumentProblem(withPass), null, 'passthrough capability document passes client-core validation');
  assert.deepEqual(withPass.engines.mpv?.audioPassthrough?.map(a => a.codec), ['ac3', 'truehd']);

  const mpv = app();
  const player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, undefined, {passthrough: true, audioExclusive: true});
  player.load(source);
  await settle();
  assert.deepEqual(mpv.calls.filter(([c]) => c === 'mpv_command'), [
    ['mpv_command', {action: 'audio-spdif', value: 1}],
    ['mpv_command', {action: 'audio-exclusive', value: 1}],
  ]);
  player.dispose();
});
