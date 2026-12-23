import assert from 'node:assert/strict';
import test from 'node:test';
import {capabilityDocumentProblem, webDeclaredProfile} from '../../../packages/client-core/src/client-profile.ts';
import {MpvPlayer, withDesktopMpv} from '../src/mpv-player.ts';
import {fragmentedTracks, readText} from '../src/fragmented-stream.ts';
import type {WebPlayerNotice} from '../../../web/src/platform/playback/web-media-player.ts';

/** Records the app commands and answers `mpv_observe` with the reading set last. */
function app(failCommand?: (command: string) => string | undefined) {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  let reading: {state: string; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean; error?: string; detail?: string; fullscreen?: boolean; closed?: boolean}
    = {state: 'playing', positionMs: 0, durationMs: 60_000, rate: 1, volume: 100, muted: false};
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    const failure = failCommand?.(command);
    if (failure) throw new Error(failure);
    return (command === 'mpv_observe' ? reading : undefined) as T;
  };
  return {calls, invoke, set: (next: Partial<typeof reading>) => { reading = {...reading, ...next}; }};
}
const poll = (player: MpvPlayer) => (player as unknown as {poll(): Promise<void>}).poll();
const sent = (calls: readonly [string, Record<string, unknown> | undefined][], action: string) =>
  calls.filter(([command, args]) => command === 'mpv_command' && args?.action === action).map(([, args]) => args?.value);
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
  mpv.set({state: 'idle', positionMs: 0, closed: true});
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
  assert.deepEqual(errors, [], 'track_unavailable must not end playback');
  assert.equal(player.observe().state, 'playing');
  player.dispose();
});

test('stale async play() after unload/pause does not revive source, invalid seek/rate are ignored, and failed sidecar rolls back', async () => {
  let resolveObserve: ((r: {state: string; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean}) => void) | undefined;
  let failSubtitle = true, closed = false;
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    if (command === 'mpv_observe') {
      return await new Promise<T>(resolve => {
        resolveObserve = resolve as unknown as typeof resolveObserve;
      });
    }
    if (closed && args?.action === 'play') throw 'mpv_closed';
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

  // The window is closed between readings: Play finds out, but by then the title has been let go.
  const observePromise = poll(player);
  resolveObserve!({state: 'paused', positionMs: 10_000, durationMs: 60_000, rate: 1, volume: 100, muted: false});
  await observePromise;
  const loadsBefore = calls.filter(([c]) => c === 'mpv_load').length;
  closed = true;
  player.play();
  player.unload();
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

test('the speed is sent once per change and given again to a file opened after the window was closed', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  player.setRate(1.5);
  player.load(source);
  assert.equal(player.observe().rate, 1.5);
  await settle();
  player.setRate(1.5);
  player.setRate(1.5);
  assert.deepEqual(sent(mpv.calls, 'rate'), [1.5]);
  await poll(player);
  mpv.set({state: 'idle', closed: true});
  await poll(player);
  player.setRate(2);
  assert.deepEqual(sent(mpv.calls, 'rate'), [1.5], 'nothing is sent to a closed window');
  player.play();
  await settle();
  assert.deepEqual(sent(mpv.calls, 'rate'), [1.5, 2]);
  player.dispose();
});

test('nothing sent to a window the person closed is a failure to play', async () => {
  const mpv = app(command => command === 'mpv_command' || command === 'mpv_subtitle' ? 'mpv_closed' : undefined);
  const player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const errors: string[] = [];
  player.onEvent(event => { if (event.type === 'error') errors.push(event.code); });
  player.load(source);
  await settle();
  mpv.set({positionMs: 40_000});
  await poll(player);
  // Closed since that reading: every one of these reaches mpv before the app knows.
  player.setRate(1.25); player.setVolume(.5); player.setMuted(true); player.seek(41_000); player.selectSidecarSubtitle('sub_en'); player.pause();
  await settle();
  assert.deepEqual(errors, []);
  player.play();
  await settle();
  assert.deepEqual(mpv.calls.filter(([command]) => command === 'mpv_load').at(-1)?.[1], {url: 'http://server.test/v1/media/g/original', startMs: 40_000, autoplay: true}, 'Play opens it again');
  assert.deepEqual(errors, []);
  player.dispose();
});

test('a place chosen while the window is closed is where Play opens it, with its subtitle', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const seeked: number[] = [];
  player.onEvent(event => { if (event.type === 'seeked') seeked.push(event.observation.positionMs); });
  player.load(source);
  await settle();
  mpv.set({positionMs: 30_000});
  await poll(player);
  player.selectSidecarSubtitle('sub_en');
  mpv.set({state: 'idle', positionMs: 0, closed: true});
  await poll(player);
  player.seek(50_000);
  await poll(player);
  assert.deepEqual(seeked, [50_000]);
  player.play();
  await settle();
  assert.deepEqual(mpv.calls.filter(([command]) => command === 'mpv_load').at(-1)?.[1]?.startMs, 50_000);
  mpv.set({state: 'playing', positionMs: 50_000, closed: false});
  await poll(player);
  assert.equal(mpv.calls.filter(([command]) => command === 'mpv_subtitle').length, 2);
  player.dispose();
});

test('a file mpv could not open is put to the server before this computer is blamed for it', async () => {
  for (const [status, code] of [[200, 'engine_error'], [404, 'stream_gone'], [503, 'network_error'], [0, 'network_error']] as const) {
    const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, undefined, undefined, async () => {
      if (!status) throw new TypeError('offline');
      return status;
    });
    const errors: [string, number][] = [];
    player.onEvent(event => { if (event.type === 'error') errors.push([event.code, event.observation.positionMs]); });
    player.load(source);
    await settle();
    mpv.set({state: 'error', error: 'engine_error', detail: 'loading failed'});
    await poll(player);
    await settle();
    assert.deepEqual(errors, [[code, 30_000]], String(status));
    player.dispose();
  }
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const errors: string[] = [];
  player.onEvent(event => { if (event.type === 'error') errors.push(event.code); });
  player.load(source);
  await settle();
  mpv.set({state: 'idle', closed: false});
  await poll(player);
  assert.deepEqual(errors, ['engine_error'], 'mpv is open with nothing in it');
  player.dispose();
});

test('a stream cut off far from its end fails where it stopped, and is not over', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  const heard: string[] = [];
  player.onEvent(event => heard.push(`${event.type === 'error' ? event.code : event.observation.state} ${event.observation.positionMs}`));
  player.load(source);
  await settle();
  mpv.set({positionMs: 31_000});
  await poll(player);
  mpv.set({state: 'error', error: 'network_error', positionMs: 33_000});
  await poll(player);
  assert.deepEqual(heard, ['playing 31000', 'network_error 33000']);
  player.dispose();
});

test('mpv holds still while the server has no address and opens the title at its new one', async () => {
  let origin = 'http://server.test';
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => origin + path);
  player.load(source);
  await settle();
  mpv.set({positionMs: 42_000});
  await poll(player);
  assert.equal(player.hasBufferedMedia(), true);
  player.suspend();
  player.pause(); player.play();
  assert.deepEqual([sent(mpv.calls, 'pause').length, sent(mpv.calls, 'play').length], [1, 0]);
  player.resume();
  assert.equal(sent(mpv.calls, 'play').length, 1, 'the same address carries on');
  assert.equal(mpv.calls.filter(([command]) => command === 'mpv_load').length, 1);
  player.suspend();
  origin = 'http://other.test';
  player.resume();
  await settle();
  assert.deepEqual(mpv.calls.filter(([command]) => command === 'mpv_load').at(-1)?.[1], {url: 'http://other.test/v1/media/g/original', startMs: 42_000, autoplay: true});
  player.dispose();
});

test('a seek asked for while mpv is opening the file is made once it is open', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  player.load(source);
  player.seek(55_000);
  await settle();
  assert.deepEqual(sent(mpv.calls, 'seek'), []);
  await poll(player);
  assert.deepEqual(sent(mpv.calls, 'seek'), [55_000]);
  player.dispose();
});

const master = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="text-0.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Director, talking",LANGUAGE="en",DEFAULT=NO,CHANNELS="2",URI="audio-0.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,CHANNELS="2",URI="audio-1.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4000000,AUDIO="audio"
video.m3u8
`;
const media = (init: string, part: string, extra = '') => `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="${init}"
#EXT-X-PLAYLIST-TYPE:VOD
${extra}#EXTINF:8.000000,
${part}-000000.m4s
#EXTINF:6.500000,
${part}-000001.m4s
#EXT-X-ENDLIST
`;
const playlists: Record<string, string> = {
  'master.m3u8': master,
  'video.m3u8': media('init.mp4', 'segment'),
  'audio-0.m3u8': media('audio-0-init.mp4', 'audio-0'),
  'audio-1.m3u8': media('audio-1-init.mp4', 'audio-1'),
};
const at = 'http://server.test/v1/media/g/';
const part = (init: string, name: string) => ({init: at + init, segments: [[`${at}${name}-000000.m4s`, 8], [`${at}${name}-000001.m4s`, 6.5]]});
const stream = {...source, mode: 'stream' as const, url: '/v1/media/g/master.m3u8'};
const reads = (files: Readonly<Record<string, string | undefined>>) => async (url: string) => files[url.slice(at.length)];
const loads = (calls: readonly [string, Record<string, unknown> | undefined][]) => calls.filter(([command]) => command === 'mpv_load').map(([, args]) => args);

test('a fragmented MP4 stream is opened by its parts wherever it starts, so its picture comes back with its sound', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, undefined, undefined, undefined, reads(playlists));
  const tracks = [part('init.mp4', 'segment'), part('audio-1-init.mp4', 'audio-1'), part('audio-0-init.mp4', 'audio-0')];
  player.load(stream);
  await settle();
  assert.deepEqual(loads(mpv.calls), [{url: at + 'master.m3u8', startMs: 30_000, autoplay: true, tracks}], 'the picture, then the sound the server chose');
  mpv.set({positionMs: 45_000});
  await poll(player);

  mpv.set({state: 'idle', positionMs: 0, closed: true});
  await poll(player);
  player.play();
  await settle();
  assert.deepEqual(loads(mpv.calls).at(-1), {url: at + 'master.m3u8', startMs: 45_000, autoplay: true, tracks}, 'opened again after mpv went');

  mpv.set({state: 'playing', positionMs: 46_000, closed: false});
  await poll(player);
  player.suspend();
  player.seek(90_000);
  player.resume();
  await settle();
  assert.deepEqual(loads(mpv.calls).at(-1), {url: at + 'master.m3u8', startMs: 90_000, autoplay: true, tracks}, 'opened again at a place chosen meanwhile');
  player.dispose();
});

test('mpv opens any other stream by its address', async () => {
  const live = playlists['video.m3u8'].replace('#EXT-X-ENDLIST\n', '');
  for (const [what, files] of Object.entries<Readonly<Record<string, string | undefined>>>({
    'transport stream parts': {'master.m3u8': media('x', 'segment').replace(/#EXT-X-MAP.*\n/, '')},
    'a playlist still growing': {...playlists, 'video.m3u8': live},
    'parts joined from several files': {...playlists, 'video.m3u8': media('init.mp4', 'segment', '#EXT-X-DISCONTINUITY\n')},
    'a playlist that is missing': {...playlists, 'audio-1.m3u8': undefined},
    'no answer': {},
  })) {
    const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, undefined, undefined, undefined, reads(files));
    player.load(stream);
    await settle();
    assert.deepEqual(loads(mpv.calls), [{url: at + 'master.m3u8', startMs: 30_000, autoplay: true}], what);
    player.dispose();
  }
});

test('a stream left while its parts are being listed is never opened', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path, undefined, undefined, undefined, reads(playlists));
  player.load(stream);
  player.unload();
  await settle();
  assert.deepEqual(loads(mpv.calls), []);
  player.dispose();
});

test('a styled subtitle keeps its styling when it is chosen again beside its plain text copy', async () => {
  const mpv = app(), player = new MpvPlayer(mpv.invoke, path => 'http://server.test' + path);
  player.load({...source, subtitles: [
    {trackId: 'sub_en', format: 'vtt', url: '/sub/en.vtt'},
    {trackId: 'sub_en', format: 'ass', url: '/sub/en.ass'},
    {trackId: 'sub_fr', format: 'vtt', url: '/sub/fr.vtt'},
  ]});
  await settle();
  for (const track of ['sub_en', null, 'sub_fr', 'sub_en']) player.selectSidecarSubtitle(track);
  assert.deepEqual(mpv.calls.filter(([command]) => command === 'mpv_subtitle').map(([, args]) => args?.url), [
    'http://server.test/sub/en.ass', null, 'http://server.test/sub/fr.vtt', 'http://server.test/sub/en.ass',
  ]);
  player.dispose();
});

test('a web view without H.264 is sent none, and mpv keeps it', () => {
  const base = webDeclaredProfile();
  const plays = withDesktopMpv(base), cannot = withDesktopMpv(base, {webViewPlaysH264: false});
  assert.ok(plays.engines.native.video?.some(video => video.codec === 'h264'));
  assert.equal(capabilityDocumentProblem(cannot), null);
  assert.deepEqual(cannot.engines.native.video, []);
  assert.deepEqual(cannot.engines.native.transports?.map(way => [way.transport, way.video]), [['direct', []]], 'music files still play in the web view');
  assert.deepEqual(cannot.engines.mpv, plays.engines.mpv);
});

test('a playlist is read without cookies, and one the server refuses leaves mpv to open the address', async () => {
  const real = globalThis.fetch, asked: (RequestInit | undefined)[] = [];
  let status = 200;
  globalThis.fetch = async (_url, init) => { asked.push(init); return new Response(media('init.mp4', 'segment'), {status}); };
  try {
    const signal = new AbortController().signal, address = at + 'video.m3u8';
    assert.equal((await fragmentedTracks(address, readText, signal))?.[0]?.init, at + 'init.mp4');
    assert.equal(asked[0]?.credentials, 'omit');
    status = 403;
    assert.equal(await fragmentedTracks(address, readText, signal), undefined);
  } finally { globalThis.fetch = real; }
});
