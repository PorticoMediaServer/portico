/**
 * High-bitrate streams through the app's HLS reader, played by the clock: the playhead moves on
 * its own and stops where the buffer does, downloads take the time the link gives them, and what
 * is asserted is what a viewer would notice, the picture stopping. Time runs several times faster
 * than life, downloads included. The reader's own pauses do not, so it has less slack here.
 */
import {after, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import {resetServer, segment, server} from './stubs/server.mjs';
import {VideoPlayer, resetWorld} from './stubs/w3cmedia.mjs';
import {HlsSource, type SourceError} from '../src/bridge/hls.ts';
import {VEGA_MAX_BITRATE_BPS} from '../src/bridge/capability-profile.ts';

const SEGMENT_S = 6, LINK_MBPS = 150, SPEED = 4, BUDGET = 128 * 1024 * 1024;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(10); }
}

after(() => { resetServer(); resetWorld(); });

/** A segment that weighs what it should. The answer waits on the link holding this block, so each
 * address has one of its own; it is cut from one shared stretch of spaces when it is sent. */
const spaces = Buffer.alloc(80 * 1024 * 1024, 0x20);
function heavy(pts: number, bytes: number): {status: number; readonly bytes: Buffer} {
  return {status: 200, get bytes() {
    const block = spaces.subarray(0, bytes);
    block.fill(0x20, 0, 128);
    block.write(JSON.stringify({pts, duration: SEGMENT_S}), 0, 'utf8');
    return block;
  }};
}
const size = (mbps: number) => Math.round(mbps * 1e6 / 8 * SEGMENT_S);

/** Each stream has its own address, so several can be played side by side. */
function film(name: string, mbps: (n: number) => number, count: number): string {
  const base = `http://server.test/v1/media/${name}/`;
  links.set(name, mbps);
  let text = '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:7\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n';
  server.routes.set(base + 'init.mp4', segment({init: true}));
  for (let n = 0; n < count; n++) {
    text += `#EXTINF:${SEGMENT_S}.000,\ns${n}.m4s\n`;
    server.routes.set(`${base}s${n}.m4s`, () => heavy(1 + n * SEGMENT_S, size(mbps(n))));
  }
  server.routes.set(base + 'index.m3u8', text + '#EXT-X-ENDLIST\n');
  return base;
}

/** Each stream has a link of its own, which takes its time for each download. */
const links = new Map<string, (n: number) => number>();
server.delay = url => {
  const match = /\/media\/([^/]+)\/s(\d+)\.m4s$/.exec(url), rate = match && links.get(match[1]!);
  return rate ? size(rate(Number(match[2]))) * 8 / (LINK_MBPS * 1e6) * 1000 / SPEED : 0;
};

type Played = {player: any; source: HlsSource; failures: SourceError[]; peak: number; downloads: () => number};
async function play(url: string, originMs?: number, at = 0, limits: {earlyHaltSeconds?: number; quotaBytes?: number} = {}): Promise<Played> {
  const player = Object.assign(new VideoPlayer(), limits) as any, failures: SourceError[] = [];
  const source = new HlsSource(player, url, error => failures.push(error), originMs);
  const base = url.slice(0, url.lastIndexOf('/') + 1);
  const run: Played = {player, source, failures, peak: 0, downloads: () => server.log.filter(asked => asked.startsWith(base) && asked.endsWith('.m4s')).length};
  await source.open(at);
  player.currentTime = originMs === undefined ? source.elementTime(at) : source.beginning();
  source.settled();
  // As the engine does: the picture starts once a little is in hand.
  await until(() => source.bufferedSeconds() > 0);
  player.paused = false;
  player.playInRealTime(SPEED);
  const watch = setInterval(() => { run.peak = Math.max(run.peak, (source as any).retainedBytes()); }, 20);
  (watch as {unref?: () => void}).unref?.();
  return run;
}

// Side by side: each waits on the clock and hardly uses the machine.
describe('high-bitrate playback by the clock', {concurrency: true}, () => {

test('films up to the declared ceiling play through without the picture ever stopping', async () => {
  const ceiling = VEGA_MAX_BITRATE_BPS / 1e6;
  const rates: Record<string, (n: number) => number> = {
    steady25: () => 25,
    steady40: () => 40,
    ceiling: () => ceiling,
    // A film's rate is an average: scenes run well over it.
    uneven40: n => n % 5 === 3 ? 68 : 33,
  };
  const runs = await Promise.all(Object.entries(rates).map(async ([name, rate]) => [name, await play(film(name, rate, 40) + 'index.m3u8')] as const));
  try {
    await sleep(100_000 / SPEED);
    for (const [name, {player, failures, source, peak, downloads}] of runs) {
      assert.deepEqual(failures, [], name);
      assert.equal(player.stalls, 0, `${name} stopped ${player.stalls} times for ${Math.round(player.stalledMs * SPEED)} ms`);
      assert.ok(source.position() > 90, `${name} reached ${source.position()}`);
      assert.ok(peak <= BUDGET, `${name} held ${peak}`);
      const fetched = new Set(server.log.filter(url => url.includes(`/${name}/s`))).size;
      assert.ok(downloads() <= fetched + 2, `${name} downloaded ${downloads()} segments to play ${fetched}`);
    }
  } finally { for (const [, {source}] of runs) source.close(); }
});

/** A channel whose playlist grows in step with the clock. */
function channel(name: string, mbps: number, originMs: number): {url: string; origin: number} {
  const base = `http://server.test/v1/media/${name}/`, began = performance.now(), held = 12, behind = 6;
  links.set(name, () => mbps);
  server.routes.set(base + 'init.mp4', segment({init: true}));
  for (let n = 0; n < 60; n++) server.routes.set(`${base}s${n}.m4s`, () => heavy(1 + n * SEGMENT_S, size(mbps)));
  server.routes.set(base + 'live.m3u8', () => {
    const newest = held + Math.floor((performance.now() - began) / 1000 * SPEED / SEGMENT_S), first = Math.max(0, newest - held);
    let text = `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:${SEGMENT_S}\n#EXT-X-MEDIA-SEQUENCE:${first}\n#EXT-X-START:TIME-OFFSET=-${behind * SEGMENT_S}\n#EXT-X-MAP:URI="init.mp4"\n`;
    for (let n = first; n <= newest; n++) text += `#EXT-X-PROGRAM-DATE-TIME:${new Date(originMs + n * SEGMENT_S * 1000).toISOString()}\n#EXTINF:${SEGMENT_S}.000,\ns${n}.m4s\n`;
    return text;
  });
  return {url: base + 'live.m3u8', origin: originMs};
}

test('a high-bitrate channel gives back what was watched and never stops', async () => {
  const rates = {live20: () => 20, live30: () => 30};
  const origin = 1_700_000_000_000;
  const runs = await Promise.all(Object.entries(rates).map(async ([name, rate]) => {
    const {url} = channel(name, rate(), origin);
    return [name, await play(url, origin, NaN)] as const;
  }));
  try {
    await sleep(72_000 / SPEED);
    for (const [name, {player, failures, peak}] of runs) {
      assert.deepEqual(failures, [], name);
      assert.equal(player.stalls, 0, `${name} stopped ${player.stalls} times for ${Math.round(player.stalledMs * SPEED)} ms`);
      assert.ok(peak <= BUDGET);
    }
  } finally { for (const [, {source}] of runs) source.close(); }
});

test('a channel whose decoder halts just short of the end of the buffer goes on after it is cleared', async () => {
  // Two segments never fit together, so each one has to be played out and cleared.
  const {url, origin} = channel('huge', 100, 1_700_000_000_000);
  const {player, source, failures} = await play(url, origin, NaN, {earlyHaltSeconds: 0.15});
  try {
    const began = Number(player.currentTime);
    await until(() => Number(player.currentTime) > began + 2 * SEGMENT_S + 1, 20_000);
    assert.deepEqual(failures, []);
  } finally { source.close(); }
});

test('a device that refuses bytes for want of memory gives up played media, then plays within what it holds', async () => {
  const base = film('small', () => 40, 40);
  // Three segments and the initialization fit; the budget expects four.
  const {player, source, failures} = await play(base + 'index.m3u8', undefined, 0, {quotaBytes: 3 * size(40) + 65536});
  try {
    await until(() => source.position() > 45, 20_000);
    assert.deepEqual(failures, []);
    assert.equal(player.stalls, 0);
  } finally { source.close(); }
});

test('a device that has no memory even for one segment reports a budget failure, not a decoder one', async () => {
  const base = film('none', () => 40, 4);
  const failures: SourceError[] = [];
  const source = new HlsSource(Object.assign(new VideoPlayer(), {quotaBytes: size(40) / 2}) as never, base + 'index.m3u8', error => failures.push(error));
  try {
    await source.open(0);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.budget, true);
    assert.notEqual(failures[0]!.refused, 'decode');
  } finally { source.close(); }
});

});
