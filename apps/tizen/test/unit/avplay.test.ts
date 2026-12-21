import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {activeAvPlayPlayer, AvPlayPlayer, avplayRect, createTizenPlayer, mediaAddressProblem, showSubtitles, TizenPlayerError, tracksFrom, type AvPlayPage, type TizenPlayer, type TizenPlayerEvent} from '../../src/avplay.ts';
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

test('hidden while opening: prepared, then suspended at once, and it plays only once shown', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, events, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  avplay.suspend();
  assert.equal(fake.calls.includes('suspend'), false, 'AVPlay takes no call while it prepares');
  assert.equal(avplay.state(), 'opening');
  avplay.play();
  fake.answer();
  await opened;
  await settle();
  assert.equal(avplay.state(), 'suspended');
  assert.ok(fake.calls.includes('suspend'));
  assert.equal(fake.calls.includes('play'), false, 'nothing plays while hidden');
  await avplay.restore();
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(events.filter(event => event.type === 'state').map(event => event.type === 'state' && event.state), ['opening', 'ready', 'suspended', 'playing']);
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(errors(), []);
});

test('a stream the set cannot open fails the open, releases the decoder and says why once', async () => {
  const fake = new FakeAvPlay({prepareError: 'PLAYER_ERROR_NOT_SUPPORTED_FILE'});
  const {player: avplay, errors} = player(fake);
  await assert.rejects(avplay.open(URL), (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_NOT_SUPPORTED_FILE');
  assert.equal(avplay.state(), 'error');
  assert.equal(fake.state, 'NONE');
  assert.deepEqual(errors(), [{type: 'error', code: 'PLAYER_ERROR_NOT_SUPPORTED_FILE', fatal: true}]);

});

test('only http and https media are opened: nothing else reaches AVPlay, and the session playing goes on', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  for (const url of ['file:///opt/usr/home/owner/content/film.mkv', 'javascript:alert(1)', 'ftp://192.168.1.20/film.mkv', 'master.m3u8', 'http://', 'data:video/mp4;base64,AAAA']) {
    await assert.rejects(avplay.open(url), (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_INVALID_URI', url);
  }
  assert.deepEqual(fake.calls, []);
  assert.equal(avplay.state(), 'closed');
  assert.equal(mediaAddressProblem('https://203.0.113.7:32400/v1/media/grant/film.mkv'), undefined);
  assert.equal(mediaAddressProblem('file:///etc/hosts'), 'file: addresses are not played');

  await avplay.open(URL);
  avplay.play();
  await settle();
  await assert.rejects(avplay.open('file:///etc/hosts'));
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.url, URL);
  assert.deepEqual(errors(), []);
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

/** A page with a body, enough for AVPlay's `<object>`: what is in the body, in order. */
function fakePage(visibilityState: 'visible' | 'hidden' = 'visible') {
  class Element {
    readonly attributes: Record<string, string> = {};
    readonly style: Record<string, string> = {};
    constructor(readonly tag: string) {}
    get isConnected(): boolean { return children.includes(this); }
    setAttribute(name: string, value: string): void { this.attributes[name] = value; }
    remove(): void { const at = children.indexOf(this); if (at >= 0) children.splice(at, 1); }
  }
  const children: Element[] = [new Element('div')];
  const body = {
    get firstChild() { return children[0] ?? null; },
    insertBefore(node: Element, before: Element | null) {
      const at = before ? children.indexOf(before) : -1;
      children.splice(at < 0 ? children.length : at, 0, node);
      return node;
    },
  };
  const page = {createElement: (tag: string) => new Element(tag), body, visibilityState} as unknown as AvPlayPage;
  return {page, children};
}

test('AVPlay\'s picture shows through one <object type="application/avplayer"> beneath the page, there while a session is open', async () => {
  const {page, children} = fakePage();
  const fake = new FakeAvPlay();
  const first = new AvPlayPlayer(fake, {viewport: fullHd, page: () => page});
  await first.open(URL, {rect: {x: 960, y: 540, width: 960, height: 540}});
  assert.equal(children.length, 2);
  const object = children[0]!;
  assert.equal(object.tag, 'object', 'first in the body, so the page draws over it');
  assert.equal(object.attributes.type, 'application/avplayer');
  assert.match(object.style.cssText!, /pointer-events:none/);
  assert.match(object.style.cssText!, /z-index:-1/);
  assert.deepEqual([object.style.left, object.style.top, object.style.width, object.style.height], ['960px', '540px', '960px', '540px'], 'where the picture is');
  first.setDisplayRect({x: 0, y: 0, width: 1920, height: 1080});
  await settle();
  assert.deepEqual([object.style.left, object.style.width], ['0px', '1920px']);

  const second = new AvPlayPlayer(fake, {viewport: fullHd, page: () => page});
  await second.open(URL);
  assert.equal(children.filter(child => child.tag === 'object').length, 1, 'one per page');
  assert.deepEqual([children[0]!.style.left, children[0]!.style.width, children[0]!.style.height], ['0', '100%', '100%'], 'the whole page with no area given');
  second.close();
  assert.deepEqual(children.map(child => child.tag), ['div'], 'gone with the session');
});

test('hidden while a seek is under way: the seek is given up, the decoder closed without a call AVPlay would refuse, and it comes back at the target', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  const seek = avplay.seekTo(40_000);
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [40_000]);

  avplay.suspend();
  assert.equal(await seek, true, 'the target is kept for when the app is shown');
  assert.equal(avplay.state(), 'suspended');
  assert.equal(avplay.currentTimeMs(), 40_000);
  assert.equal(fake.calls.includes('suspend'), false, 'no suspend while AVPlay is seeking');
  assert.equal(fake.state, 'NONE', 'the decoder was let go by closing');

  const back = avplay.restore();
  await settle();
  fake.answer();
  await settle();
  fake.answer();
  await back;
  assert.equal(fake.position, 40_000);
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(errors(), []);
});

test('AVPlay refusing suspend: the decoder is closed instead, and the media opened again when shown', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(12_000);
  fake.refuse.add('suspend');
  avplay.suspend();
  assert.equal(avplay.state(), 'suspended');
  assert.equal(fake.state, 'NONE');
  fake.calls.splice(0);
  await avplay.restore();
  assert.deepEqual(fake.calls, ['stop', 'close', 'open', 'setListener', 'setDisplayMethod', 'setDisplayRect', 'prepareAsync', 'seekTo', 'play']);
  assert.equal(fake.position, 12_000);
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(errors(), []);
});

test('a seek the set never answers is given up after its timeout, and later commands go on', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const timers = manualTimers();
  const {player: avplay, errors} = player(fake, {timers, seekTimeoutMs: 20_000});
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  const seek = avplay.seekTo(30_000);
  await settle();
  timers.advance(19_999);
  await settle();
  assert.equal(avplay.currentTimeMs(), 30_000);
  timers.advance(1);
  assert.equal(await seek, false);
  await settle();
  assert.deepEqual(errors(), [{type: 'error', code: 'PLAYER_ERROR_SEEK_TIMEOUT', fatal: false}]);
  assert.equal(avplay.currentTimeMs(), 0, 'the picture is where AVPlay says, not at the target given up');
  fake.pending.splice(0);
  avplay.pause();
  await settle();
  assert.equal(fake.state, 'PAUSED');
  assert.equal(avplay.state(), 'paused');
});

test('a playback error during a seek settles it, and nothing queued waits on the failed session', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  const seek = avplay.seekTo(30_000);
  const queued = avplay.restore();
  await settle();
  fake.failWith('PLAYER_ERROR_CONNECTION_FAILED');
  assert.equal(await seek, false);
  await queued;
  assert.equal(avplay.state(), 'error');
  assert.deepEqual(errors(), [{type: 'error', code: 'PLAYER_ERROR_CONNECTION_FAILED', fatal: true}]);

  const failing = new FakeAvPlay({answers: 'manual'});
  const {player: again} = player(failing);
  const opening = again.open(URL);
  await settle();
  failing.failWith('PLAYER_ERROR_NOT_SUPPORTED_FILE');
  await assert.rejects(opening, (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_NOT_SUPPORTED_FILE', 'an error while preparing ends the open with its own code');
});

test('hidden, shown and hidden again before the restore ran: it stays suspended, and plays once shown for good', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  avplay.suspend();
  const first = avplay.restore();
  avplay.suspend();
  await first;
  assert.equal(avplay.state(), 'suspended');
  assert.equal(fake.calls.includes('restore'), false);
  assert.equal(fake.calls.filter(call => call === 'suspend').length, 1);
  await avplay.restore();
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(errors(), []);
});

test('hidden again while the media is opened again: the open is given up, the decoder let go, and it stays suspended', async () => {
  const fake = new FakeAvPlay({answers: 'manual', restoreSupported: false});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  fake.advance(8_000);
  avplay.suspend();
  const back = avplay.restore();
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.kind), ['prepare']);
  avplay.suspend();
  await back;
  assert.equal(avplay.state(), 'suspended');
  assert.equal(fake.state, 'NONE');
  assert.equal(fake.calls.filter(call => call === 'play').length, 1, 'nothing played while hidden');

  const shown = avplay.restore();
  await settle();
  fake.answer();
  await settle();
  fake.answer();
  await shown;
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.position, 8_000);
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(errors(), []);
});

test('a session only prepared comes back ready, where tracks wait for play, not paused', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.suspend();
  avplay.selectTrack('text', 3);
  await avplay.restore();
  assert.equal(fake.state, 'READY');
  assert.equal(avplay.state(), 'ready');
  avplay.selectTrack('audio', 2);
  await settle();
  assert.deepEqual(fake.selected, {AUDIO: 1, TEXT: -1}, 'no switch AVPlay would refuse in READY');
  avplay.play();
  await settle();
  assert.deepEqual(fake.selected, {AUDIO: 2, TEXT: 3});
  assert.deepEqual(errors(), []);
});

test('coming back, the state is AVPlay\'s: a refused pause stays playing, and nothing to play fails the session', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  avplay.suspend();
  avplay.pause();
  fake.refuse.add('pause');
  await avplay.restore();
  assert.equal(fake.state, 'PLAYING');
  assert.equal(avplay.state(), 'playing', 'AVPlay is still playing, so the player says so');
  assert.deepEqual(errors(), [{type: 'error', code: 'InvalidStateError', fatal: false}]);
  fake.refuse.clear();

  avplay.suspend();
  fake.suspended!.state = 'IDLE';
  await avplay.restore();
  assert.equal(avplay.state(), 'error');
  assert.equal(fake.state, 'NONE');
  assert.deepEqual(errors().slice(1), [
    {type: 'error', code: 'InvalidStateError', fatal: false},
    {type: 'error', code: 'PLAYER_ERROR_RESTORE_FAILED', fatal: true},
  ]);
});

test('stopped while hidden: the decoder is let go, showing the app brings nothing back, and play opens it again', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(20_000);
  avplay.suspend();
  avplay.stop();
  assert.equal(avplay.state(), 'stopped');
  assert.equal(fake.state, 'NONE');
  await avplay.restore();
  assert.equal(avplay.state(), 'stopped');
  assert.equal(fake.calls.includes('restore'), false);
  avplay.play();
  await settle();
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.state, 'PLAYING');
  assert.equal(fake.position, 0);
  assert.deepEqual(errors(), []);
});

test('play asked for while hidden after a stop prepares nothing until the app is shown', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  avplay.stop();
  await settle();
  avplay.suspend();
  assert.equal(avplay.state(), 'stopped');
  avplay.play();
  await settle();
  assert.equal(avplay.state(), 'suspended');
  assert.equal(fake.calls.filter(call => call === 'prepareAsync').length, 1);
  await avplay.restore();
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.state, 'PLAYING');
  assert.deepEqual(errors(), []);
});

test('opened while the page is hidden: prepared, then suspended', async () => {
  const {page} = fakePage('hidden');
  const fake = new FakeAvPlay();
  const avplay = new AvPlayPlayer(fake, {viewport: fullHd, page: () => page});
  await avplay.open(URL);
  assert.equal(avplay.state(), 'suspended');
  assert.ok(fake.calls.includes('suspend'));
  avplay.play();
  await avplay.restore();
  assert.equal(avplay.state(), 'playing');
});

test('subtitles turned off before playback stay off when a subtitle track is chosen', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.setSubtitlesVisible(false);
  avplay.selectTrack('text', 3);
  avplay.play();
  await settle();
  assert.equal(fake.selected.TEXT, 3);
  assert.equal(fake.silentSubtitle, true, 'still off');
  avplay.setSubtitlesVisible(true);
  await settle();
  assert.equal(fake.silentSubtitle, false);
  assert.deepEqual(errors(), []);
});

test('the subtitle line is cleared on a seek, when hidden, at the end and on an error', async () => {
  const fake = new FakeAvPlay({durationMs: 60_000});
  const timers = manualTimers();
  const {player: avplay} = player(fake);
  const line = {textContent: ''} as HTMLElement;
  const stop = showSubtitles(avplay, line, timers);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.subtitle('One.', 5_000);
  assert.equal(line.textContent, 'One.');
  await avplay.seekTo(10_000);
  assert.equal(line.textContent, '');
  fake.subtitle('Two.', 5_000);
  avplay.suspend();
  assert.equal(line.textContent, '');
  await avplay.restore();
  fake.subtitle('Three.', 5_000);
  fake.advance(60_000);
  assert.equal(avplay.state(), 'ended');
  assert.equal(line.textContent, '');
  await avplay.seekTo(1_000);
  avplay.play();
  await settle();
  fake.subtitle('Four.', 5_000);
  fake.failWith('PLAYER_ERROR_CONNECTION_FAILED');
  assert.equal(line.textContent, '');
  assert.equal(timers.pending, 0);
  stop();
});

test('a session closed mid-seek leaves the next session\'s seek target alone', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  const old = avplay.seekTo(10_000);
  await settle();
  avplay.close();
  assert.equal(await old, false);

  const reopened = avplay.open(URL, {startMs: 20_000});
  const next = avplay.seekTo(30_000);
  await settle();
  assert.equal(avplay.currentTimeMs(), 30_000);
  fake.answer();
  await reopened;
  assert.equal(avplay.currentTimeMs(), 30_000, 'the newest target, not the start position');
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [30_000], 'the start position is not sought: a newer target replaced it');
  fake.answer();
  assert.equal(await next, true);
  assert.equal(fake.position, 30_000);
  assert.equal(avplay.currentTimeMs(), 30_000);
  assert.deepEqual(fake.calls.filter(call => call === 'seekTo').length, 2);
  assert.deepEqual(errors(), []);
});

test('tracks chosen in a session are chosen again when the media is opened again after hiding', async () => {
  const fake = new FakeAvPlay({restoreSupported: false});
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  avplay.selectTrack('audio', 2);
  await settle();
  avplay.suspend();
  await avplay.restore();
  assert.equal(fake.calls.filter(call => call === 'open').length, 2, 'opened again by hand');
  assert.equal(fake.calls.filter(call => call === 'setSelectTrack').length, 2);
  assert.equal(fake.selected.AUDIO, 2);
  assert.deepEqual(errors(), []);
});

test('closed while hidden and opened again: it follows the page, never waiting on a restore that cannot come', async () => {
  const {page} = fakePage('visible');
  // The page as the set changes it when the app is hidden and shown.
  const shown = page as {visibilityState: string};
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake, {page: () => page});
  await avplay.open(URL);
  avplay.play();
  await settle();
  shown.visibilityState = 'hidden';
  avplay.suspend();
  avplay.close();
  assert.equal(activeAvPlayPlayer(), undefined, 'showing the app restores nothing: no player is open');
  shown.visibilityState = 'visible';
  await avplay.open(URL);
  assert.equal(avplay.state(), 'ready', 'opened while shown: not suspended');
  avplay.play();
  await settle();
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.state, 'PLAYING');

  // Closed while hidden and opened again while still hidden: suspended until the app is shown.
  shown.visibilityState = 'hidden';
  avplay.suspend();
  avplay.close();
  await avplay.open(URL);
  assert.equal(avplay.state(), 'suspended');
  avplay.play();
  shown.visibilityState = 'visible';
  await activeAvPlayPlayer()?.restore();
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(errors(), []);

  // With no page to ask, a player hidden before it opened is not taken for hidden by the next title.
  const bare = player(new FakeAvPlay(), {page: () => undefined}).player;
  bare.suspend();
  await bare.open(URL);
  assert.equal(bare.state(), 'ready');
});

test('subtitles turned off are off for that title only; turned off before a title opens, they hold for it', async () => {
  const fake = new FakeAvPlay();
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.setSubtitlesVisible(false);
  avplay.selectTrack('text', 3);
  avplay.play();
  await settle();
  assert.equal(fake.silentSubtitle, true);

  avplay.close();
  await avplay.open(URL);
  avplay.selectTrack('text', 3);
  avplay.play();
  await settle();
  assert.equal(fake.selected.TEXT, 3);
  assert.equal(fake.silentSubtitle, false, 'the next title shows the subtitle track chosen for it');

  avplay.close();
  avplay.setSubtitlesVisible(false);
  await avplay.open(URL);
  avplay.selectTrack('text', 3);
  avplay.play();
  await settle();
  assert.equal(fake.selected.TEXT, 3);
  assert.equal(fake.silentSubtitle, true, 'turned off before this title opened');
  assert.deepEqual(errors(), []);
});

test('closed just as its prepare answers: nothing more is asked of AVPlay for that session', async () => {
  const fake = new FakeAvPlay({answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL, {startMs: 50_000});
  await settle();
  fake.answer();
  avplay.close();
  await assert.rejects(opened, (error: unknown) => error instanceof TizenPlayerError && error.code === 'closed');
  await settle();
  assert.deepEqual(fake.calls.slice(fake.calls.lastIndexOf('close') + 1), [], 'no start-position seek for the closed session');
  assert.deepEqual(fake.pending, []);
  assert.equal(avplay.currentTimeMs(), 0);
  assert.deepEqual(errors(), []);
});

test('places asked for while the media is opened again by hand are all sought, back to 0 included', async () => {
  const fake = new FakeAvPlay({restoreSupported: false, answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  fake.advance(12_000);
  avplay.suspend();
  const restored = avplay.restore();
  await settle();
  fake.answer();
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [12_000], 'the kept place, once prepared again');

  assert.equal(await avplay.seekTo(40_000), true);
  fake.answer();
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [40_000], 'a place asked for meanwhile is sought next');
  assert.equal(await avplay.seekTo(0), true);
  fake.answer();
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [0], 'back to the start is sought too');
  fake.answer();
  await restored;
  assert.equal(fake.position, 0);
  assert.equal(avplay.currentTimeMs(), 0);
  assert.equal(avplay.state(), 'playing');
  assert.deepEqual(fake.busyViolations, []);
  assert.deepEqual(errors(), []);
});

test('a seek to no number is refused: it never reaches AVPlay or the kept place, and a restore after it ends', async () => {
  const fake = new FakeAvPlay({restoreSupported: false});
  const {player: avplay, errors} = player(fake);
  await avplay.open(URL);
  avplay.play();
  await settle();
  fake.advance(12_000);
  for (const ms of [NaN, Infinity, -Infinity]) assert.equal(await avplay.seekTo(ms), false, `${ms} while playing`);
  assert.equal(fake.calls.filter(call => call === 'seekTo').length, 0);
  assert.equal(avplay.currentTimeMs(), 12_000);

  avplay.suspend();
  for (const ms of [NaN, Infinity]) assert.equal(await avplay.seekTo(ms), false, `${ms} while suspended`);
  assert.equal(avplay.currentTimeMs(), 12_000, 'the kept place is untouched');
  await avplay.restore();
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.position, 12_000);
  assert.equal(fake.calls.filter(call => call === 'seekTo').length, 1, 'one seek, to the kept place');
  assert.deepEqual(errors(), []);
});

test('reopened by hand and prepared just as it is hidden again or stopped: nothing more is asked of AVPlay', async () => {
  const fake = new FakeAvPlay({restoreSupported: false, answers: 'manual'});
  const {player: avplay, errors} = player(fake);
  const opened = avplay.open(URL);
  await settle();
  fake.answer();
  await opened;
  avplay.play();
  await settle();
  fake.advance(12_000);
  avplay.suspend();

  // Prepared, then hidden again before the restore goes on: no seek or play while hidden.
  const restored = avplay.restore();
  await settle();
  fake.answer();
  avplay.suspend();
  await settle();
  assert.equal(fake.pending.length, 0, 'no seek is sent while hidden');
  await restored;
  assert.equal(avplay.state(), 'suspended');
  assert.deepEqual(fake.calls.slice(fake.calls.lastIndexOf('prepareAsync') + 1), ['close'], 'the decoder let go, nothing else');

  // Shown for good: it comes back at the kept place.
  const shown = avplay.restore();
  await settle();
  fake.answer();
  await settle();
  assert.deepEqual(fake.pending.map(pending => pending.target), [12_000]);
  fake.answer();
  await shown;
  assert.equal(avplay.state(), 'playing');
  assert.equal(fake.position, 12_000);

  // Prepared, then stopped before the restore goes on: it stays stopped and asks for nothing.
  avplay.suspend();
  const stopping = avplay.restore();
  await settle();
  fake.answer();
  avplay.stop();
  await stopping;
  await settle();
  assert.equal(avplay.state(), 'stopped');
  assert.deepEqual(fake.pending, []);
  assert.deepEqual(fake.calls.slice(fake.calls.lastIndexOf('prepareAsync') + 1), ['stop', 'close']);
  assert.deepEqual(errors(), []);
});
