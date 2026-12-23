/** The page's own player over a stand-in `<video>`, and the desktop's mpv over a stand-in app, each
 * with the few things a viewer or a server can do to it. The contract tests drive both the same way. */
import type {PlayerEvent, PlayerSource} from '@core/playback-v1/port.ts';
import {WebMediaPlayer, type VideoLike, type WebPlayerNotice} from '../../src/platform/playback/web-media-player.ts';
import type {PlaybackMediaPort} from '../../src/platform/playback/web-playback.ts';
import {MpvPlayer} from '../../../apps/desktop/src/mpv-player.ts';

export const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

/** What a test can make happen to a player from outside. */
export type Rig = Readonly<{
  player: PlaybackMediaPort;
  events: PlayerEvent[];
  notices: WebPlayerNotice[];
  /** The media opens at the place it was asked for. */
  open(): Promise<void>;
  /** The seek in hand finishes. */
  land(): Promise<void>;
  /** Playback reaches `ms`. */
  at(ms: number): Promise<void>;
  /** The person pauses it by something other than the app's own controls. */
  pauseOutside(): Promise<void>;
  /** The server answers `status` for the stream, which cannot be opened. */
  refuse(status: number): Promise<void>;
  finish(): Promise<void>;
  /** The addresses and places the media was opened at. */
  opened(): readonly Readonly<{url: string; startMs: number}>[];
  rate(): number;
}>;

class StandInVideo {
  src = ''; playbackRate = 1; volume = 1; muted = false; paused = true; ended = false; seeking = false;
  readyState = 0; duration = NaN; error: {code: number; message?: string} | null = null;
  videoWidth = 0; seeks: number[] = []; private time = 0; private ranges: [number, number][] = [];
  private readonly handlers = new Map<string, Set<() => void>>();
  get currentTime() { return this.time; }
  set currentTime(value: number) { this.time = value; this.seeking = true; this.seeks.push(value); }
  private view(ranges: [number, number][]) { return {length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1]}; }
  get buffered() { return this.view(this.ranges); }
  get seekable() { return this.view(this.readyState ? [[0, this.duration]] : []); }
  play() { if (this.paused) { this.paused = false; this.fire('play'); if (this.readyState >= 3) this.fire('playing'); } return Promise.resolve(); }
  pause() { if (!this.paused) { this.paused = true; this.fire('pause'); } }
  load() { this.readyState = 0; this.time = 0; this.ended = false; this.seeking = false; this.paused = true; this.error = null; this.ranges = []; }
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  canPlayType() { return ''; }
  addEventListener(type: string, fn: () => void) { (this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)!).add(fn); }
  removeEventListener(type: string, fn: () => void) { this.handlers.get(type)?.delete(fn); }
  fire(type: string) { for (const fn of [...(this.handlers.get(type) ?? [])]) fn(); }
  has(at: number) { this.duration = 7200; this.time = at; this.seeking = false; this.readyState = 4; this.ranges = [[Math.max(0, at - 1), at + 30]]; }
}

export function pageRig(origin: () => string): Rig {
  const video = new StandInVideo(), opened: {url: string; startMs: number}[] = [];
  let status = 200, asked = 0;
  const player = new WebMediaPlayer(video as unknown as VideoLike, {
    resolveUrl: path => origin() + path, probeFetch: async () => ({status}),
    timers: {now: () => 0, setTimer: () => 0, clearTimer: () => {}, setTicker: () => 0, clearTicker: () => {}},
  });
  const events: PlayerEvent[] = [], notices: WebPlayerNotice[] = [];
  player.onEvent(event => events.push(event));
  player.onNotice(notice => notices.push(notice));
  return {
    player, events, notices, opened: () => opened, rate: () => video.playbackRate,
    async open() {
      await settle();
      asked = player.observe().positionMs;
      opened.push({url: video.src, startMs: asked});
      video.has(0);
      video.fire('loadedmetadata'); video.fire('canplay'); player.tick();
      video.has(asked / 1000);
      video.fire('seeked'); player.tick();
      await settle();
    },
    async land() { player.tick(); video.has(video.seeks.at(-1) ?? video.currentTime); video.fire('seeked'); player.tick(); await settle(); },
    async at(ms) { video.has(ms / 1000); video.fire('timeupdate'); await settle(); },
    async pauseOutside() { video.pause(); await settle(); },
    async refuse(next) { status = next; await settle(); video.error = {code: 4}; video.fire('error'); await settle(); },
    async finish() { video.has(7200); video.paused = true; video.fire('pause'); video.ended = true; video.fire('ended'); await settle(); },
  };
}

export function mpvRig(origin: () => string) {
  const opened: {url: string; startMs: number}[] = [], calls: [string, unknown][] = [];
  const closed = {state: 'idle', positionMs: 0, durationMs: 0, rate: 1, volume: 100, muted: false, closed: true};
  let window = false, status = 200;
  let now: {state: string; positionMs: number; durationMs: number; rate: number; volume: number; muted: boolean; error?: string} = closed;
  const player = new MpvPlayer(async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command === 'mpv_command' ? String(args?.action) : command, args?.value]);
    if (command === 'mpv_load') {
      window = true;
      opened.push({url: String(args?.url), startMs: Number(args?.startMs)});
      now = {state: 'loading', positionMs: 0, durationMs: 0, rate: 1, volume: 100, muted: false};
      return undefined as T;
    }
    if (command === 'mpv_observe') return now as T;
    if (!window) { if (args?.action === 'play' || command !== 'mpv_command') throw 'mpv_closed'; return undefined as T; }
    if (args?.action === 'rate') now = {...now, rate: Number(args.value)};
    if (args?.action === 'pause') now = {...now, state: now.state === 'loading' ? 'loading' : 'paused'};
    if (args?.action === 'play') now = {...now, state: now.state === 'loading' ? 'loading' : 'playing'};
    if (args?.action === 'seek') now = {...now, positionMs: Number(args.value)};
    return undefined as T;
  }, path => origin() + path, undefined, undefined, async () => status, async () => undefined);
  const events: PlayerEvent[] = [], notices: WebPlayerNotice[] = [];
  player.onEvent(event => events.push(event));
  player.onNotice(notice => notices.push(notice));
  const read = async () => { await (player as unknown as {poll(): Promise<void>}).poll(); await settle(); };
  const paused = () => player.observe().state === 'paused';
  return {
    player, events, notices, calls, opened: () => opened, rate: () => now.rate,
    async open() { await settle(); now = {...now, state: 'playing', positionMs: opened.at(-1)!.startMs, durationMs: 7_200_000}; await read(); },
    async land() { await read(); },
    async at(ms: number) { now = {...now, positionMs: ms, state: paused() ? 'paused' : 'playing'}; await read(); },
    async pauseOutside() { now = {...now, state: 'paused'}; await read(); },
    async refuse(next: number) { status = next; await settle(); now = {...now, state: 'error', error: 'source_not_supported'}; await read(); },
    async finish() { now = {...now, state: 'ended', positionMs: 7_200_000}; await read(); },
    /** The person closes mpv's window. */
    async close() { window = false; now = closed; await read(); },
    /** The same, noticed only by whatever is sent to it next. */
    closeUnseen() { window = false; now = closed; },
  } satisfies Rig & Record<string, unknown>;
}

export const film = (over: Partial<PlayerSource> = {}): PlayerSource =>
  ({url: '/v1/media/g/original', generation: 3, mode: 'direct', startPositionMs: 90_000, subtitles: [], autoplay: true, ...over});
