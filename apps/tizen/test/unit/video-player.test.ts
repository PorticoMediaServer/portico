import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TizenPlayerError} from '../../src/avplay.ts';
import {MediaElementPlayer, type StreamSource} from '../../src/video-player.ts';

/** A `<video>` element as far as the player uses one: events fired by the test, seeks counted. */
class FakeVideo {
  readonly attributes: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<() => void>>();
  preload = '';
  readyState = 4;
  paused = true;
  playbackRate = 1;
  duration = 60;
  isConnected = false;
  /** How many times the time was set (each starts a seek). */
  seeks = 0;
  private time = 0;
  get currentTime(): number { return this.time; }
  set currentTime(value: number) { this.time = value; this.seeks++; }
  addEventListener(type: string, run: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(run);
  }
  removeEventListener(type: string, run: () => void): void { this.listeners.get(type)?.delete(run); }
  waiting(type: string): number { return this.listeners.get(type)?.size ?? 0; }
  fire(type: string): void { for (const run of [...(this.listeners.get(type) ?? [])]) run(); }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  removeAttribute(name: string): void { delete this.attributes[name]; }
  play(): Promise<void> { this.paused = false; this.fire('playing'); return Promise.resolve(); }
  pause(): void { if (!this.paused) { this.paused = true; this.fire('pause'); } }
  load(): void {}
  remove(): void { this.isConnected = false; }
}

const URL = 'http://192.168.1.20:32400/v1/media/grant/master.m3u8';

function made() {
  const video = new FakeVideo();
  const container = {appendChild: (node: FakeVideo) => { node.isConnected = true; return node; }} as unknown as HTMLElement;
  const source: StreamSource = {open: async () => {}, close: () => {}, audio: () => [{language: 'eng'}], audioIndex: () => 0, selectAudio: async () => {}};
  const player = new MediaElementPlayer(video as unknown as HTMLVideoElement, container, () => source);
  return {video, player};
}

test('a seek to where the picture already is, or before there is media, settles at once', async () => {
  const {video, player} = made();
  await player.open(URL);
  assert.equal(await player.seekTo(0), true);
  assert.equal(video.seeks, 0, 'nothing to seek');
  assert.equal(video.waiting('seeked'), 0, 'no listener is left waiting');
  video.readyState = 0;
  assert.equal(await player.seekTo(5_000), true);
  assert.equal(video.currentTime, 5);
  assert.equal(video.waiting('seeked'), 0);
});

test('a seek taken over by a newer one hears false; the newer one lands', async () => {
  const {video, player} = made();
  await player.open(URL);
  const first = player.seekTo(5_000);
  const second = player.seekTo(9_000);
  assert.equal(await first, false);
  assert.equal(video.waiting('seeked'), 1, 'only the newer seek waits');
  video.fire('seeked');
  assert.equal(await second, true);
  assert.equal(video.currentTime, 9);
  assert.equal(video.waiting('seeked') + video.waiting('emptied'), 0);
});

test('a stop or a close during a seek settles it as not landed', async () => {
  const {video, player} = made();
  await player.open(URL);
  const stopped = player.seekTo(5_000);
  player.stop();
  assert.equal(await stopped, false);
  await player.open(URL);
  const closed = player.seekTo(7_000);
  player.close();
  assert.equal(await closed, false);
  assert.equal(video.waiting('seeked') + video.waiting('emptied'), 0);
});

test('stopped while hidden: showing the app again plays nothing', async () => {
  const {video, player} = made();
  await player.open(URL);
  player.play();
  assert.equal(player.state(), 'playing');
  player.suspend();
  assert.equal(player.state(), 'suspended');
  player.stop();
  assert.equal(player.state(), 'stopped');
  await player.restore();
  assert.equal(player.state(), 'stopped');
  assert.equal(video.paused, true);
});

test('only http and https media are opened', async () => {
  const {player} = made();
  await assert.rejects(player.open('file:///opt/usr/home/owner/content/film.mkv'), (error: unknown) => error instanceof TizenPlayerError && error.code === 'PLAYER_ERROR_INVALID_URI');
  assert.equal(player.state(), 'closed');
});
