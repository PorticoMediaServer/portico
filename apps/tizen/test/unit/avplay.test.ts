import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {activeAvPlayPlayer, AvPlayPlayer, avplayRect, createTizenPlayer, showSubtitles, TizenPlayerError, tracksFrom, type TizenPlayer, type TizenPlayerEvent} from '../../src/avplay.ts';
import {FakeAvPlay, manualTimers, settle} from './fake-avplay.ts';

const URL = 'http://192.168.1.20:32400/v1/streams/abc/master.m3u8';
const fullHd = () => ({width: 1920, height: 1080});

function player(fake: FakeAvPlay, options: ConstructorParameters<typeof AvPlayPlayer>[1] = {}) {
  const made = new AvPlayPlayer(fake, {viewport: fullHd, ...options});
  const events: TizenPlayerEvent[] = [];
  made.subscribe(event => events.push(event));
  return {player: made, events, errors: () => events.filter(event => event.type === 'error')};
}

afterEach(() => activeAvPlayPlayer()?.close());

test('opens, prepares and plays in the states AVPlay allows, listening from IDLE', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, events, errors} = player(fake);
  await avplay.open(URL);
  assert.equal(avplay.state(), 'ready');
  assert.equal(fake.state, 'READY');
  assert.deepEqual(fake.calls.slice(0, 5), ['open', 'setListener', 'setDisplayMethod', 'setDisplayRect', 'prepareAsync']);
  assert.equal(fake.listenerSetIn, 'IDLE', 'buffering and error listeners only count when set in IDLE');
  assert.equal(fake.displayMethod, 'PLAYER_DISPLAY_MODE_LETTER_BOX');
  assert.deepEqual(fake.rect, [0, 0, 1920, 1080], 'the whole screen when no area is given');

  avplay.play();
  await settle();
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  fake.advance(1500);
  assert.equal(avplay.currentTimeMs(), 1500);
  assert.deepEqual(events.filter(event => event.type === 'time').at(-1), {type: 'time', ms: 1500});
  assert.equal(avplay.durationMs(), 600_000);

  avplay.pause();
  await settle();
  assert.equal(fake.state, 'PAUSED');
  assert.equal(avplay.state(), 'paused');

  avplay.stop();
  await settle();
  assert.equal(fake.state, 'IDLE');
  assert.equal(avplay.state(), 'stopped');
  avplay.play();
  await settle();
  assert.equal(fake.state, 'PLAYING', 'play after stop prepares the media again');
  assert.equal(fake.calls.filter(call => call === 'prepareAsync').length, 2);

  avplay.close();
  assert.equal(fake.state, 'NONE');
  assert.equal(avplay.state(), 'closed');
  assert.equal(avplay.currentTimeMs(), 0);
  assert.deepEqual(errors(), []);
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(events.filter(event => event.type === 'state').map(event => event.type === 'state' && event.state),
    ['opening', 'ready', 'playing', 'paused', 'stopped', 'playing', 'closed']);
});

test('a start position is sought once prepared, before the player is ready', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay} = player(fake);
  await avplay.open(URL, {startMs: 125_000});
  assert.deepEqual(fake.calls.slice(4, 6), ['prepareAsync', 'seekTo']);
  assert.equal(fake.position, 125_000);
  assert.equal(avplay.currentTimeMs(), 125_000);
  assert.equal(avplay.state(), 'ready');
});

test('a 2160p title is announced to AVPlay before preparing', async () => {
  const fake = new FakeAvPlay();
  await player(fake).player.open(URL, {uhd: true});
  assert.equal(fake.streaming.SET_MODE_4K, 'TRUE');
  assert.ok(fake.calls.indexOf('setStreamingProperty') < fake.calls.indexOf('prepareAsync'));
});

test('display areas are given on AVPlay\'s 1920×1080 screen whatever the page\'s size', async () => {
  assert.deepEqual(avplayRect({x: 0, y: 0, width: 1280, height: 720}, {width: 1280, height: 720}), [0, 0, 1920, 1080]);
  assert.deepEqual(avplayRect({x: 100, y: 50, width: 640, height: 360}, {width: 1280, height: 720}), [150, 75, 960, 540]);
  assert.deepEqual(avplayRect({x: 1200, y: 600, width: 1600, height: 900}, {width: 1920, height: 1080}), [1200, 600, 720, 480], 'kept on the screen');
  assert.deepEqual(avplayRect({x: -40, y: 10.4, width: 400.6, height: NaN}, {width: 1920, height: 1080}), [0, 10, 361, 0]);
  assert.deepEqual(avplayRect({x: 960, y: 540, width: 1920, height: 1080}, {width: 3840, height: 2160}), [480, 270, 960, 540]);

  const fake = new FakeAvPlay();
  const {player: avplay} = player(fake, {viewport: () => ({width: 1280, height: 720})});
  await avplay.open(URL, {rect: {x: 640, y: 360, width: 640, height: 360}});
  assert.deepEqual(fake.rect, [960, 540, 960, 540]);
  avplay.setDisplayRect({x: 0, y: 0, width: 1280, height: 720});
  await settle();
  assert.deepEqual(fake.rect, [0, 0, 1920, 1080]);
});

test('seeks asked for while one is under way wait for it and collapse into the newest', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();

  const first = avplay.seekTo(10_000);
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [10_000], 'the first seek is under way');
  const second = avplay.seekTo(20_000);
  avplay.pause();
  const third = avplay.seekTo(30_000);
  assert.equal(avplay.currentTimeMs(), 30_000, 'the time shown is where the picture is going');
  await settle();
  assert.equal(fake.calls.filter(call => call === 'seekTo').length, 1, 'nothing else reaches AVPlay during a seek');

  fake.answer();
  assert.equal(await first, true);
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [30_000], 'the two later seeks became one, to the newest target');
  assert.equal(fake.state, 'PLAYING', 'the pause asked for after them waits its turn');
  fake.answer();
  assert.deepEqual(await Promise.all([second, third]), [true, true]);
  await settle();
  assert.equal(fake.state, 'PAUSED');
  assert.equal(fake.position, 30_000);
  assert.equal(avplay.currentTimeMs(), 30_000);
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(errors(), []);
});

test('a seek past the end stops short of it, and a failed seek is reported without ending playback', async () => {
  const fake = new FakeAvPlay({durationMs: 60_000});
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  assert.equal(await avplay.seekTo(90_000), true);
  assert.equal(fake.position, 59_500);
  assert.equal(await avplay.seekTo(-5), true);
  assert.equal(fake.position, 0);
  fake.options.durationMs = 1_000;
  const refused = new AvPlayPlayer(fake, {viewport: fullHd});
  const seen: TizenPlayerEvent[] = [];
  refused.subscribe(event => seen.push(event));
  await refused.open(URL);
  fake.options.durationMs = 0; // AVPlay knows no duration, and refuses the target
  assert.equal(await refused.seekTo(5_000), false);
  assert.deepEqual(seen.filter(event => event.type === 'error'), [{type: 'error', code: 'PLAYER_ERROR_SEEK_FAILED', fatal: false}]);
  assert.equal(refused.state(), 'ready');
  assert.deepEqual(errors(), []);
});

test('tracks are read from AVPlay\'s list, and switched while playing', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  assert.deepEqual(avplay.tracks(), [], 'no tracks before the media is open');
  await avplay.open(URL);
  assert.deepEqual(avplay.tracks(), [
    {kind: 'video', index: 0, codec: 'hevc', width: 3840, height: 2160, selected: true},
    {kind: 'audio', index: 1, language: 'eng', codec: 'ac3', channels: 6, selected: true},
    {kind: 'audio', index: 2, language: 'fra', codec: 'aac', channels: 2, selected: false},
    {kind: 'text', index: 3, language: 'eng', codec: 'srt', selected: false},
  ]);

  // Chosen before playback: AVPlay refuses a switch in READY, so it is made once playing.
  avplay.selectTrack('audio', 2);
  await settle();
  assert.equal(fake.selected.AUDIO, 1);
  avplay.play();
  await settle();
  assert.equal(fake.selected.AUDIO, 2);

  avplay.selectTrack('text', 3);
  await settle();
  assert.equal(fake.selected.TEXT, 3);
  assert.equal(fake.silentSubtitle, false, 'a chosen subtitle track is shown');
  assert.deepEqual(avplay.tracks().filter(track => track.selected).map(track => `${track.kind}:${track.index}`), ['video:0', 'audio:2', 'text:3']);
  avplay.setSubtitlesVisible(false);
  await settle();
  assert.equal(fake.silentSubtitle, true);
  assert.deepEqual(errors(), []);

  avplay.selectTrack('audio', 9);
  await settle();
  assert.deepEqual(errors(), [{type: 'error', code: 'InvalidValuesError', fatal: false}]);
  assert.equal(avplay.state(), 'playing');
});

test('track descriptions are read whatever their key spelling, and unknown entries are skipped', () => {
  const tracks = tracksFrom([
    {index: 4, type: 'audio', extra_info: '{"Language":"deu","CHANNELS":"8","fourcc":"EAC3"}'},
    {index: 5, type: 'TEXT', extra_info: 'not json'},
    {index: 6, type: 'DATA', extra_info: '{}'},
    {index: Number.NaN, type: 'AUDIO', extra_info: '{}'},
  ], [{index: 4, type: 'AUDIO', extra_info: ''}]);
  assert.deepEqual(tracks, [
    {kind: 'audio', index: 4, language: 'deu', codec: 'eac3', channels: 8, selected: true},
    {kind: 'text', index: 5, selected: false},
  ]);
});

test('trick-play speeds are AVPlay\'s, and others are refused at once', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay} = player(fake);
  await avplay.open(URL);
  avplay.play();
  avplay.setSpeed(4);
  await settle();
  assert.equal(fake.speed, 4);
  avplay.setSpeed(-2);
  await settle();
  assert.equal(fake.speed, -2);
  assert.throws(() => avplay.setSpeed(3), RangeError);
  assert.throws(() => avplay.setSpeed(0.5), RangeError);
});

test('hidden while playing: the decoder is let go and taken back where it was, playing', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(42_000);

  avplay.suspend();
  assert.deepEqual(fake.suspended, {state: 'PLAYING', position: 42_000});
  assert.equal(avplay.state(), 'suspended');
  assert.equal(avplay.currentTimeMs(), 42_000);
  avplay.suspend();
  assert.equal(fake.calls.filter(call => call === 'suspend').length, 1, 'suspended once');

  await avplay.restore();
  assert.deepEqual(fake.restored, {url: URL, resumeTime: 42_000, prepare: false});
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(errors(), []);
});

test('hidden while paused, or paused while hidden: it comes back paused', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  avplay.pause();
  await settle();
  avplay.suspend();
  await avplay.restore();
  assert.equal(fake.state, 'PAUSED');
  assert.equal(avplay.state(), 'paused');

  avplay.play();
  await settle();
  avplay.suspend();
  avplay.pause();
  assert.equal(await avplay.seekTo(30_000), true, 'a seek while hidden moves where it comes back');
  await avplay.restore();
  assert.equal(avplay.state(), 'paused');
  assert.equal(fake.state, 'PAUSED');
  assert.equal(fake.restored?.resumeTime, 30_000);
});

test('firmware without restore opens the media again at the kept position', async () => {
  const fake = new FakeAvPlay({restoreSupported: false});
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(9_000);
  avplay.suspend();
  fake.calls.splice(0);
  await avplay.restore();
  assert.deepEqual(fake.calls, ['restore', 'stop', 'close', 'open', 'setListener', 'setDisplayMethod', 'setDisplayRect', 'prepareAsync', 'seekTo', 'play']);
  assert.equal(fake.position, 9_000);
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(errors(), []);
});

test('nothing is suspended before the media is prepared', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  avplay.suspend();
  assert.equal(fake.calls.includes('suspend'), false);
  assert.equal(avplay.state(), 'opening');
  fake.answer();
  await opened;
  assert.equal(avplay.state(), 'ready');
});

test('a stream the set cannot open fails the open, releases the decoder and says why once', async () => {
  const fake = new FakeAvPlay({prepareError: 'PLAYER_ERROR_NOT_SUPPORTED_FILE'});
  const {player: avplay, errors} = player(fake);
  await assert.rejects(avplay.open(URL), (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_NOT_SUPPORTED_FILE');
  assert.equal(avplay.state(), 'error');
  assert.equal(fake.state, 'NONE');
  assert.deepEqual(errors(), [{type: 'error', code: 'PLAYER_ERROR_NOT_SUPPORTED_FILE', fatal: true}]);

  const bad = new AvPlayPlayer(new FakeAvPlay(), {viewport: fullHd});
  await assert.rejects(bad.open('file:///etc/passwd'), (error: unknown) => error instanceof TizenPlayerError && error.code === 'InvalidValuesError');
});

test('an error during playback ends it, reported once', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.failWith('PLAYER_ERROR_CONNECTION_FAILED');
  fake.failWith('PLAYER_ERROR_CONNECTION_FAILED');
  assert.equal(avplay.state(), 'error');
  assert.deepEqual(errors(), [{type: 'error', code: 'PLAYER_ERROR_CONNECTION_FAILED', fatal: true}]);
  avplay.play();
  await settle();
  assert.equal(avplay.state(), 'error', 'nothing plays until the player is opened again');
});

test('a set that never answers the prepare fails it after the timeout', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const timers = manualTimers();
  const {player: avplay} = player(fake, {timers, prepareTimeoutMs: 30_000});
  const opened = avplay.open(URL);
  await settle();
  timers.advance(29_999);
  await settle();
  assert.equal(avplay.state(), 'opening');
  timers.advance(1);
  await assert.rejects(opened, (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_PREPARE_TIMEOUT');
  assert.equal(fake.state, 'NONE');
});

test('closing while a prepare or seek is under way settles everything waiting, without errors', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  const seek = avplay.seekTo(5_000);
  await settle();
  avplay.close();
  await assert.rejects(opened, (error: unknown) => error instanceof TizenPlayerError && error.code === 'closed');
  assert.equal(await seek, false);
  assert.deepEqual(errors(), []);
  assert.equal(fake.state, 'NONE');

  const again = avplay.open(URL);
  await settle();
  fake.answer();
  await again;
  const moving = avplay.seekTo(7_000);
  await settle();
  avplay.close();
  assert.equal(await moving, false);
  assert.deepEqual(errors(), []);
});

test('the end of the stream is reported, and play starts it again from the beginning', async () => {
  const fake = new FakeAvPlay({durationMs: 10_000});
  const {player: avplay, events} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(10_000);
  assert.equal(avplay.state(), 'ended');
  assert.equal(events.filter(event => event.type === 'ended').length, 1);
  avplay.play();
  await settle();
  assert.equal(fake.position, 0);
  assert.equal(avplay.state(), 'playing');
});

test('the set has one player: opening another session closes the last, and its late events are ignored', async () => {
  const fake = new FakeAvPlay();
  const first = player(fake);
  await first.player.open(URL);
  const staleListener = fake.listener;
  assert.equal(activeAvPlayPlayer(), first.player);
  const second = player(fake);
  await second.player.open(URL.replace('abc', 'def'));
  assert.equal(first.player.state(), 'closed');
  assert.equal(activeAvPlayPlayer(), second.player);
  staleListener?.onerror?.('PLAYER_ERROR_CONNECTION_FAILED');
  staleListener?.onstreamcompleted?.();
  assert.equal(second.player.state(), 'ready');
  assert.deepEqual(second.errors(), []);
  second.player.close();
  assert.equal(activeAvPlayPlayer(), undefined);
});

test('subtitle lines are shown for as long as AVPlay says, and cleared when hidden', async () => {
  const fake = new FakeAvPlay();
  const timers = manualTimers();
  const {player: avplay, events} = player(fake);
  const line = {textContent: ''} as HTMLElement;
  const stop = showSubtitles(avplay, line, timers);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.subtitle('Where are you going?', 2_000);
  assert.deepEqual(events.at(-1), {type: 'subtitle', text: 'Where are you going?', durationMs: 2_000});
  assert.equal(line.textContent, 'Where are you going?');
  timers.advance(1_999);
  assert.equal(line.textContent, 'Where are you going?');
  timers.advance(1);
  assert.equal(line.textContent, '');
  fake.subtitle('Home.', 5_000);
  avplay.setSubtitlesVisible(false);
  await settle();
  assert.equal(line.textContent, '');
  stop();
  assert.equal(timers.pending, 0);
});

test('the player for the page: AVPlay when the set has it, else the <video> player', async () => {
  const fake = new FakeAvPlay();
  const onSet = await createTizenPlayer({avplay: fake, viewport: fullHd});
  assert.equal(onSet.engine, 'avplay');
  assert.ok(onSet instanceof AvPlayPlayer);

  const container = {} as HTMLElement;
  let given: HTMLElement | undefined;
  const stand = {engine: 'video'} as TizenPlayer;
  const elsewhere = await createTizenPlayer({avplay: null, container, fallback: inside => { given = inside; return stand; }});
  assert.equal(elsewhere, stand);
  assert.equal(given, container);
});
