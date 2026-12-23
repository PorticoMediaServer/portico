/**
 * Playback that stops after it was under way: a small hole in a film's timeline is crossed, a
 * stopped decoder is started again, and what cannot go on says so instead of standing still.
 */
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateMidStreamStall, MID_STREAM_RECOVERIES, MID_STREAM_STALL_MS, MID_STREAM_STARVED_MS, playbackEvents, PorticoPlaybackModule,
  type MidStreamStallState,
} from '../src/bridge/playback.ts';
import {HlsSource, MAX_GAP_S, type SourceError} from '../src/bridge/hls.ts';
import {mp4Init} from './stubs/mp4.mjs';
import {resetServer, segment, server} from './stubs/server.mjs';
import {resetWorld, VideoPlayer, world} from './stubs/w3cmedia.mjs';

const base = 'https://media.example.test/v1/media/STALLS/';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: () => boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(10); }
}

afterEach(() => { resetServer(); resetWorld(); });

/** A film whose playlist says its segments meet, and whose media starts where `starts` says. */
function film(name: string, starts: readonly number[], length = 4, bytes = 1024): string {
  const at = base + name + '/';
  server.routes.set(at + 'init.mp4', {bytes: mp4Init(['hvc1'])});
  let text = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n';
  starts.forEach((start, n) => {
    const end = starts[n + 1] === undefined ? start + length : Math.min(start + length, n * length + length);
    text += `#EXTINF:${length}.000,\ns${n}.m4s\n`;
    server.routes.set(`${at}s${n}.m4s`, segment({pts: start, duration: end - start, bytes}));
  });
  server.routes.set(at + 'index.m3u8', text + '#EXT-X-ENDLIST\n');
  return at + 'index.m3u8';
}

async function open(url: string): Promise<{player: any; source: HlsSource; failures: SourceError[]; sent: number[]}> {
  const player = new VideoPlayer() as any, failures: SourceError[] = [], sent: number[] = [];
  const source = new HlsSource(player, url, error => failures.push(error));
  await source.open(0);
  source.settled();
  await until(() => player.source.buffers[0].spans.length > 1 || player.source.readyState === 'ended');
  player.addEventListener('seeked', () => sent.push(player.currentTime));
  return {player, source, failures, sent};
}

test('a film is carried over a small hole between two segments and plays on', async () => {
  // The second segment starts 0.4 s late: nothing covers 4.0 to 4.4.
  const {player, source, failures, sent} = await open(film('small', [0, 4.4, 8]));
  try {
    player.currentTime = 3.5;
    await sleep(20);
    sent.length = 0;
    player.paused = false;
    player.playInRealTime();
    await until(() => player.currentTime > 5);
    assert.deepEqual(sent.map(at => at.toFixed(1)), ['4.4'], 'sent once, to just past the hole');
    assert.deepEqual(failures, []);
  } finally { source.close(); }
});

test('a decoder that halts short of the hole is carried over it too', async () => {
  const {player, source, sent} = await open(film('halts', [0, 4.2, 8]));
  try {
    player.earlyHaltSeconds = 0.2;
    player.currentTime = 3.5;
    await sleep(20);
    sent.length = 0;
    player.paused = false;
    player.playInRealTime();
    await until(() => player.currentTime > 4.5);
    assert.deepEqual(sent.map(at => at.toFixed(1)), ['4.2']);
  } finally { source.close(); }
});

test('a hole is left alone while paused, when it is long, and when a segment still to come fills it', async () => {
  const paused = await open(film('paused', [0, 4.4, 8]));
  const long = await open(film('long', [0, 4 + MAX_GAP_S + 0.5, 12]));
  try {
    paused.player.currentTime = 4;
    long.player.currentTime = 4;
    long.player.paused = false;
    await sleep(1500);
    assert.equal(paused.player.currentTime, 4, 'a paused film stays where it is');
    assert.equal(long.player.currentTime, 4, 'missing film is not skipped in silence');
    assert.equal(long.source.canGoOn(), true, 'the watchdog is told that waiting will not help');
    assert.equal(long.source.nudge(), undefined, 'and that there is no place to go on from');
  } finally { paused.source.close(); long.source.close(); }

  // The same small hole, but the segment that belongs there has not been fetched yet.
  const pending = await open(film('pending', [0, 4.4, 8]));
  try {
    (pending.source as any).nextGeneration();
    (pending.source as any).tracks[0].next = 1;
    pending.player.currentTime = 4;
    assert.equal(pending.source.nudge(), undefined);
    assert.equal(pending.source.canGoOn(), false);
  } finally { pending.source.close(); }
});

test('an element that will not cross a hole is sent over it a bounded number of times', async () => {
  const {player, source, sent} = await open(film('stubborn', [0, 4.4, 8]));
  try {
    player.currentTime = 4;
    await sleep(20);
    sent.length = 0;
    world.seekClamp = 4; // the element says it arrived and stays where it is
    player.paused = false;
    await until(() => sent.length >= 3);
    await sleep(2000);
    assert.equal(sent.length, 3);
  } finally { source.close(); }
});

const sample = (nowMs: number, more: object = {}) => ({active: true, position: 3.8, hasMedia: true, nowMs, ...more});

test('a clock that stands still with media ahead is started again a bounded number of times, then given up', () => {
  let state: MidStreamStallState | undefined;
  const actions: string[] = [];
  for (let now = 0; now <= MID_STREAM_STALL_MS * (MID_STREAM_RECOVERIES + 1); now += 500) {
    const verdict = evaluateMidStreamStall(state, sample(now));
    state = verdict.state;
    if (verdict.action !== 'none') actions.push(`${verdict.action}@${now}`);
  }
  assert.deepEqual(actions, ['recover@4000', 'recover@8000', 'stalled@12000']);
});

test('moving, pausing and seeking clear the stall, and a crawl does not', () => {
  const still = evaluateMidStreamStall(evaluateMidStreamStall(undefined, sample(0)).state, sample(3500)).state;
  assert.equal(evaluateMidStreamStall(still, sample(4000, {position: 4.3})).action, 'none');
  assert.deepEqual(evaluateMidStreamStall(still, sample(4000, {active: false})), {state: undefined, action: 'none'});
  assert.equal(evaluateMidStreamStall(still, sample(4000, {position: NaN})).state, undefined);

  // Each recovery buys a tenth of a second: the film is not going on.
  let state: MidStreamStallState | undefined, position = 3.8;
  const actions: string[] = [];
  for (let now = 0; now <= 20_000 && !actions.includes('stalled'); now += 500) {
    const verdict = evaluateMidStreamStall(state, sample(now, {position}));
    state = verdict.state;
    if (verdict.action === 'none') continue;
    actions.push(verdict.action);
    position += 0.1;
  }
  assert.deepEqual(actions, ['recover', 'recover', 'stalled']);

  // Playing on for a while earns the recoveries back.
  assert.equal(state!.recoveries, MID_STREAM_RECOVERIES);
  assert.equal(evaluateMidStreamStall(state, sample(30_000, {position: 40})).state!.recoveries, 0);
});

test('a film with nothing buffered is given longer, and longer still while the server prepares it', () => {
  const dry = evaluateMidStreamStall(undefined, sample(0, {hasMedia: false})).state;
  assert.equal(evaluateMidStreamStall(dry, sample(MID_STREAM_STARVED_MS - 1, {hasMedia: false})).action, 'none');
  assert.equal(evaluateMidStreamStall(dry, sample(MID_STREAM_STARVED_MS, {hasMedia: false})).action, 'starved');
  assert.equal(evaluateMidStreamStall(dry, sample(MID_STREAM_STARVED_MS, {hasMedia: false, preparingAtMs: 30_000})).action, 'none');
  // Media that arrives after a long wait has the whole of its own time to start playing.
  const arrived = evaluateMidStreamStall(dry, sample(50_000));
  assert.equal(arrived.action, 'none');
  assert.equal(evaluateMidStreamStall(arrived.state, sample(50_000 + MID_STREAM_STALL_MS - 1)).action, 'none');
});

/** Plays `url` through the engine until the picture moves, on a clock the test can move on. */
async function playing(url: string, run: (at: {player: any; facts: Record<string, any>[]; pass: (ms: number) => Promise<void>}) => Promise<void>): Promise<void> {
  const real = Date.now, warn = console.warn;
  let ahead = 0;
  Date.now = () => real() + ahead;
  console.warn = () => {};
  const facts: Record<string, any>[] = [];
  const listening = playbackEvents.addListener('PorticoPlaybackFact', (fact: Record<string, unknown>) => facts.push(fact));
  const {lease} = await PorticoPlaybackModule.acquire('stall-test');
  try {
    await PorticoPlaybackModule.command({
      binding: {lease, intentId: 1, sessionId: 'session', generation: 1, itemId: 'item'}, source: url, paused: false, rate: 1, commandRevision: 1,
    });
    await until(() => facts.some(fact => fact.type === 'firstFrame'));
    const player = world.players[0] as any;
    for (let moved = 0; moved < 3; moved++) { player.totalVideoFrames += 12; player.advance(0.5); await sleep(520); }
    await run({player, facts, pass: async ms => { ahead += ms; await sleep(520); }});
  } finally {
    Date.now = real;
    console.warn = warn;
    listening.remove();
    await PorticoPlaybackModule.release(lease);
  }
}

for (const says of ['says nothing', 'says it is waiting']) {
  test(`a film that stops mid-stream with media ahead is started again, then ends in an error (the element ${says})`, async () => {
    await playing(film('freeze' + says.length, [0, 4, 8]), async ({player, facts, pass}) => {
      const stopped = player.currentTime;
      world.seekClamp = stopped; // whatever is tried, the element stays where it is
      if (says !== 'says nothing') player.emit('waiting');
      let tried = 0;
      player.addEventListener('seeked', () => tried++);
      for (let round = 0; round < MID_STREAM_RECOVERIES; round++) {
        await pass(MID_STREAM_STALL_MS);
        assert.equal(facts.some(fact => fact.type === 'error'), false, `still trying in round ${round + 1}`);
      }
      assert.equal(tried, MID_STREAM_RECOVERIES);
      await pass(MID_STREAM_STALL_MS);
      const error = facts.find(fact => fact.type === 'error')!;
      assert.equal(error.engineCode, 'stalled_without_data');
      assert.equal(error.hasPlayed, true);
      assert.equal(error.paused, true);
      assert.notEqual(error.error, '');
    });
  });
}

test('a film whose decoder starts again after the nudge plays on without an error', async () => {
  await playing(film('recovers', [0, 4, 8]), async ({player, facts, pass}) => {
    const stopped = player.currentTime;
    await pass(MID_STREAM_STALL_MS);
    assert.ok(Math.abs(player.currentTime - stopped - 0.1) < 0.001, 'a step too short to miss anything');
    for (let moved = 0; moved < 3; moved++) { player.totalVideoFrames += 12; player.advance(0.5); await pass(500); }
    assert.equal(facts.some(fact => fact.type === 'error'), false);
  });
});

test('a film paused for long is not taken for one that stopped', async () => {
  await playing(film('held', [0, 4, 8]), async ({player, facts, pass}) => {
    player.pause();
    for (let round = 0; round < 3; round++) await pass(MID_STREAM_STARVED_MS);
    assert.equal(facts.some(fact => fact.type === 'error'), false);
  });
});
