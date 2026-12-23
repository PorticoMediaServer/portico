/**
 * What happens between one player and the next, and around a seek: a stick has few hardware
 * decoders, so a player gives its own back before the next one starts; a decoder that dies at a
 * seek is noticed; and a server still converting the place sought is waited for.
 *
 * The clock is the test's own (`pass`), so that ten seconds take none.
 */
import test, {afterEach, beforeEach, mock} from 'node:test';
import assert from 'node:assert/strict';
import {resetServer, segment, server} from './stubs/server.mjs';
import {resetWorld, world} from './stubs/w3cmedia.mjs';
import {MID_PLAY_FREEZE_MS, PorticoPlaybackModule as engine, TEARDOWN_LIMIT_MS, playbackActive, playbackEvents} from '../src/bridge/playback.ts';

const base = 'http://server.test/v1/media/GRANT/';
type Fact = Record<string, any>;
let facts: Fact[] = [], lease = '', revision = 0;
playbackEvents.addListener('PorticoPlaybackFact', (fact: Fact) => facts.push(fact));
const of = (type: string) => facts.filter(fact => fact.type === type);
const player = () => world.players[world.players.length - 1] as any;

/** Lets time pass in small steps, and everything it sets off be done at each. */
async function pass(ms: number, each?: () => void): Promise<void> {
  for (let left = ms; left > 0; left -= 50) {
    mock.timers.tick(Math.min(50, left));
    each?.();
    await new Promise(setImmediate);
  }
}
async function until(what: () => boolean, ms = 4000): Promise<void> {
  for (let left = ms; !what(); left -= 50) { if (left <= 0) throw new Error('it did not happen in time'); await pass(50); }
}

beforeEach(async () => {
  mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000});
  film();
  lease = (await engine.acquire('lifecycle-test')).lease;
});
afterEach(async () => {
  await engine.release(lease);
  await pass(TEARDOWN_LIMIT_MS + 100); // the next test starts with every decoder given back
  mock.timers.reset();
  revision = 0; facts = [];
  resetServer(); resetWorld();
});

function film() {
  let text = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:7\n#EXT-X-MAP:URI="init.mp4"\n';
  server.routes.set(base + 'init.mp4', segment({init: true}));
  for (let n = 0; n < 40; n++) { text += `#EXTINF:6.000,\ns${n}.m4s\n`; server.routes.set(`${base}s${n}.m4s`, segment({pts: n * 6, duration: 6})); }
  server.routes.set(base + 'index.m3u8', text + '#EXT-X-ENDLIST\n');
}
const command = (intentId: number, more: Record<string, unknown> = {}) => engine.command({
  binding: {lease, intentId, sessionId: 'session', generation: 1, itemId: 'item'}, source: base + 'index.m3u8',
  paused: false, rate: 1, commandRevision: ++revision, pendingSeek: null, ...more,
} as never);
/** Plays with `frames` new frames every 100 ms. */
const play = (ms: number, frames: number) => pass(ms, () => { player().totalVideoFrames += frames / 2; player().advance(0.05); });

test('the next player starts only once the one before has given its decoder back', async () => {
  world.teardownMs = 400;
  await command(1);
  await until(() => of('firstFrame').length === 1);
  await command(2);
  await pass(300);
  assert.equal(world.players[1]!.initialized, false, 'the first still holds the decoder');
  await until(() => of('firstFrame').length === 2);
  assert.equal(world.mostLivePlayers, 1);
  // Pressing Next several times quickly closes players that never started.
  await command(3); await command(4); await command(5);
  await until(() => of('firstFrame').length === 3);
  assert.equal(world.mostLivePlayers, 1);
  assert.deepEqual(world.players.map(held => held.initialized), [false, false, false, false, true]);
});

test('a player closed while it is still starting is let go when it has started', async () => {
  world.teardownMs = 200;
  world.startupMs = 300;
  await command(1);
  const first = player();
  await pass(50);
  assert.equal(first.initialized, true);
  await command(2);
  await pass(100);
  assert.equal(first.initialized, true, 'letting go in the middle of starting would leave it to finish later');
  await until(() => of('firstFrame').length === 1);
  assert.equal(world.mostLivePlayers, 1);
});

test('a title that fails gives its decoder back at once, before its replacement is asked for', async () => {
  world.teardownMs = 200;
  await command(1);
  await until(() => of('firstFrame').length === 1);
  await play(1000, 4);
  assert.equal(playbackActive(), true);
  const at = of('progress').at(-1)!.position;
  player().error = {code: 3};
  player().emit('error');
  assert.equal(of('error')[0]!.engineCode, 'decode_error');
  assert.ok(Math.abs(of('error')[0]!.position - at) < 1, 'the place it stopped at is said');
  assert.equal(player().initialized, false);
  assert.equal(playbackActive(), false);
  await pass(300);
  assert.equal(world.livePlayers, 0);
  await command(2);
  await until(() => of('firstFrame').length === 2);
  assert.equal(world.mostLivePlayers, 1);
});

test('a player that never lets go holds the next one up for a few seconds, not for ever', async () => {
  world.teardownMs = 60_000;
  await command(1);
  await until(() => of('firstFrame').length === 1);
  await command(2);
  await pass(TEARDOWN_LIMIT_MS - 200);
  assert.equal(player().initialized, false);
  await until(() => of('firstFrame').length === 2, 1000);
});

async function seekWhilePlaying(): Promise<void> {
  await command(1);
  await until(() => of('firstFrame').length === 1);
  await play(2000, 4);
  await command(1, {pendingSeek: {revision: 1, positionSeconds: 90}});
  await until(() => of('seekApplied').length === 1);
  await command(1);
}

test('a decoder that dies at a seek is noticed, though the frame count from before it is not zero', async () => {
  await seekWhilePlaying();
  await play(MID_PLAY_FREEZE_MS - 1000, 0);
  assert.equal(of('error').length, 0);
  await play(2500, 0);
  assert.equal(of('error')[0]?.engineCode, 'stalled_without_data');
  assert.ok(of('error')[0]!.position > 90);
});

test('a decoder that counts from zero again after a seek is alive', async () => {
  await seekWhilePlaying();
  player().totalVideoFrames = 0;
  await play(MID_PLAY_FREEZE_MS * 2, 4);
  assert.equal(of('error').length, 0);
});

test('a seek waits as long as the server says that it is preparing the place', async () => {
  await command(1);
  await until(() => of('firstFrame').length === 1);
  world.seeksWait = true;
  let ready = false;
  const media = server.routes.get(base + 's20.m4s');
  server.routes.set(base + 's20.m4s', () => ready ? media : {status: 503});
  await command(1, {pendingSeek: {revision: 1, positionSeconds: 122}});
  await pass(18_000);
  assert.deepEqual([of('seekFailed').length, of('seekApplied').length], [0, 0]);
  ready = true;
  await until(() => of('seekApplied').length === 1);
});

test('a seek the server says nothing about fails after ten seconds', async () => {
  await command(1);
  await until(() => of('firstFrame').length === 1);
  world.seeksWait = true;
  server.hold = url => url.endsWith('s20.m4s');
  await command(1, {pendingSeek: {revision: 1, positionSeconds: 122}});
  await pass(9_500);
  assert.equal(of('seekFailed').length, 0);
  await pass(1000);
  assert.equal(of('seekFailed').length, 1);
});
