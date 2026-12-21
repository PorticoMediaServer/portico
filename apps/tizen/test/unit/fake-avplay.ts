/**
 * A stand-in for `webapis.avplay` that keeps Samsung's documented rules: the states each call is
 * allowed in (a call in any other throws `InvalidStateError`), the states calls lead to, listener
 * callbacks, and that no call but a getter may be made while a seek is under way
 * (`InvalidAccessError`). Prepare and seek answer on the next turn of the event loop, or when the
 * test says (`answers: 'manual'`).
 */
import type {AvPlay, AvPlayListener, AvPlayState, AvPlayTrackInfo} from '../../src/tizen-api.ts';

export class AvPlayFailure extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

type Callback = () => void;
type Failure = (error: unknown) => void;
type Pending = {kind: 'prepare' | 'seek'; target?: number; ok?: Callback; fail?: Failure};

export type FakeAvPlayOptions = {
  durationMs?: number;
  tracks?: AvPlayTrackInfo[];
  answers?: 'auto' | 'manual';
  /** Firmware without `restore` (it throws). */
  restoreSupported?: boolean;
  /** `prepareAsync` reports this error instead of preparing. */
  prepareError?: string;
};

const ALL: readonly AvPlayState[] = ['NONE', 'IDLE', 'READY', 'PLAYING', 'PAUSED'];
const SPEEDS = new Set([-16, -8, -4, -2, 1, 2, 4, 8, 16]);

export const SAMPLE_TRACKS: AvPlayTrackInfo[] = [
  {index: 0, type: 'VIDEO', extra_info: JSON.stringify({fourCC: 'HEVC', Width: '3840', Height: '2160', Bit_rate: '20000000'})},
  {index: 1, type: 'AUDIO', extra_info: JSON.stringify({language: 'eng', channels: '6', sample_rate: '48000', fourCC: 'AC3'})},
  {index: 2, type: 'AUDIO', extra_info: JSON.stringify({language: 'fra', channels: '2', sample_rate: '48000', fourCC: 'AAC'})},
  {index: 3, type: 'TEXT', extra_info: JSON.stringify({track_num: '0', track_lang: 'eng', subtitle_type: '0', fourCC: 'SRT'})},
];

export class FakeAvPlay implements AvPlay {
  state: AvPlayState = 'NONE';
  url = '';
  position = 0;
  speed = 1;
  listener: AvPlayListener | undefined;
  /** The state AVPlay was in when its listener was last set. */
  listenerSetIn: AvPlayState | undefined;
  rect: [number, number, number, number] | undefined;
  displayMethod: string | undefined;
  streaming: Record<string, string> = {};
  selected: Record<'AUDIO' | 'TEXT', number> = {AUDIO: 1, TEXT: -1};
  silentSubtitle = true;
  suspended: {state: AvPlayState; position: number} | undefined;
  restored: {url: string; resumeTime?: number; prepare?: boolean} | undefined;
  /** Every call, in order, by name. */
  readonly calls: string[] = [];
  /** Calls made while a seek was under way (each also threw). */
  readonly busyViolations: string[] = [];
  /** Calls the set refuses (with `InvalidStateError`) when made, as a test chooses. */
  readonly refuse = new Set<string>();
  readonly pending: Pending[] = [];
  readonly options: Required<Omit<FakeAvPlayOptions, 'prepareError'>> & Pick<FakeAvPlayOptions, 'prepareError'>;

  constructor(options: FakeAvPlayOptions = {}) {
    this.options = {durationMs: 600_000, tracks: SAMPLE_TRACKS, answers: 'auto', restoreSupported: true, ...options};
  }

  private allow(name: string, states: readonly AvPlayState[]): void {
    this.calls.push(name);
    if (this.pending.some(pending => pending.kind === 'seek')) {
      this.busyViolations.push(name);
      throw new AvPlayFailure('InvalidAccessError', `${name} during a seek`);
    }
    if (!states.includes(this.state)) throw new AvPlayFailure('InvalidStateError', `${name} in ${this.state}`);
    if (this.refuse.has(name)) throw new AvPlayFailure('InvalidStateError', `${name} refused`);
  }

  private later(pending: Pending): void {
    this.pending.push(pending);
    if (this.options.answers === 'auto') setImmediate(() => this.answer(pending));
  }

  /** Answers the oldest (or the given) waiting prepare or seek. */
  answer(pending: Pending | undefined = this.pending[0]): void {
    if (!pending) throw new Error('nothing is waiting for an answer');
    const at = this.pending.indexOf(pending);
    if (at < 0) return;
    this.pending.splice(at, 1);
    if (pending.kind === 'prepare') {
      if (this.state !== 'IDLE' && this.state !== 'READY') return;
      if (this.options.prepareError) { pending.fail?.(new AvPlayFailure(this.options.prepareError)); return; }
      this.state = 'READY';
      pending.ok?.();
    } else {
      this.position = pending.target ?? 0;
      pending.ok?.();
    }
  }

  open(url: string): void {
    this.allow('open', ['NONE', 'IDLE']);
    if (!/^https?:\/\//.test(url)) throw new AvPlayFailure('InvalidValuesError', 'not a media address');
    this.url = url;
    this.position = 0;
    this.selected = {AUDIO: 1, TEXT: -1};
    this.silentSubtitle = true;
    this.state = 'IDLE';
  }

  close(): void {
    this.calls.push('close');
    this.pending.splice(0);
    this.state = 'NONE';
    this.listener = undefined;
    this.suspended = undefined;
  }

  prepareAsync(ok?: Callback, fail?: Failure): void {
    this.allow('prepareAsync', ['IDLE', 'READY']);
    this.later({kind: 'prepare', ok, fail});
  }

  play(): void {
    this.allow('play', ['READY', 'PLAYING', 'PAUSED']);
    this.state = 'PLAYING';
  }

  pause(): void {
    this.allow('pause', ['PLAYING', 'PAUSED']);
    this.state = 'PAUSED';
  }

  stop(): void {
    this.allow('stop', ALL);
    if (this.state !== 'NONE') this.state = 'IDLE';
    this.position = 0;
  }

  seekTo(ms: number, ok?: Callback, fail?: Failure): void {
    this.allow('seekTo', ['IDLE', 'READY', 'PLAYING', 'PAUSED']);
    if (ms < 0 || ms > this.options.durationMs) { setImmediate(() => fail?.(new AvPlayFailure('PLAYER_ERROR_SEEK_FAILED'))); return; }
    this.later({kind: 'seek', target: ms, ok, fail});
  }

  setSpeed(speed: number): void {
    this.allow('setSpeed', ['READY', 'PLAYING', 'PAUSED']);
    if (!SPEEDS.has(speed)) throw new AvPlayFailure('InvalidValuesError', 'PLAYER_ERROR_INVALID_PARAMETER');
    this.speed = speed;
  }

  setDisplayRect(x: number, y: number, width: number, height: number): void {
    this.allow('setDisplayRect', ['IDLE', 'READY', 'PLAYING', 'PAUSED']);
    this.rect = [x, y, width, height];
  }

  setDisplayMethod(method: string): void {
    this.allow('setDisplayMethod', ['IDLE', 'READY', 'PLAYING', 'PAUSED']);
    this.displayMethod = method;
  }

  getState(): AvPlayState { return this.state; }
  getCurrentTime(): number { return this.position; }
  getDuration(): number { return this.state === 'NONE' || this.state === 'IDLE' ? 0 : this.options.durationMs; }

  getTotalTrackInfo(): readonly AvPlayTrackInfo[] {
    if (!['READY', 'PLAYING', 'PAUSED'].includes(this.state)) throw new AvPlayFailure('InvalidStateError');
    return this.options.tracks;
  }

  getCurrentStreamInfo(): readonly AvPlayTrackInfo[] {
    if (!['READY', 'PLAYING', 'PAUSED'].includes(this.state)) throw new AvPlayFailure('InvalidStateError');
    return this.options.tracks.filter(track => track.type === 'VIDEO' || (track.type === 'AUDIO' && track.index === this.selected.AUDIO) || (track.type === 'TEXT' && track.index === this.selected.TEXT));
  }

  setSelectTrack(type: 'AUDIO' | 'TEXT', index: number): void {
    this.allow('setSelectTrack', ['PLAYING', 'PAUSED']);
    if (!this.options.tracks.some(track => track.type === type && track.index === index)) throw new AvPlayFailure('InvalidValuesError', 'no such track');
    this.selected[type] = index;
  }

  setSilentSubtitle(silent: boolean): void {
    this.allow('setSilentSubtitle', ['IDLE', 'READY', 'PLAYING', 'PAUSED']);
    this.silentSubtitle = silent;
  }

  setListener(listener: AvPlayListener): void {
    this.allow('setListener', ALL);
    this.listener = listener;
    this.listenerSetIn = this.state;
  }

  setStreamingProperty(name: string, value: string): void {
    this.allow('setStreamingProperty', ['IDLE']);
    this.streaming[name] = value;
  }

  suspend(): void {
    this.allow('suspend', ['READY', 'PLAYING', 'PAUSED']);
    this.suspended = {state: this.state, position: this.position};
  }

  restore(url: string, resumeTime?: number, prepare?: boolean): void {
    this.calls.push('restore');
    if (!this.options.restoreSupported) throw new AvPlayFailure('NotSupportedError');
    if (!this.suspended) throw new AvPlayFailure('InvalidStateError', 'restore without suspend');
    this.restored = {url, resumeTime, prepare};
    this.state = this.suspended.state;
    this.position = resumeTime || this.suspended.position;
    this.suspended = undefined;
  }

  // What the set does on its own.

  /** Playback moves on by `ms`: the current time is reported, and the end of the stream. */
  advance(ms: number): void {
    if (this.state !== 'PLAYING') return;
    this.position = Math.min(this.options.durationMs, this.position + ms);
    this.listener?.oncurrentplaytime?.(this.position);
    if (this.position >= this.options.durationMs) this.listener?.onstreamcompleted?.();
  }

  failWith(error: string): void { this.listener?.onerror?.(error); }
  subtitle(text: string, durationMs: number): void { this.listener?.onsubtitlechange?.(String(durationMs), text, '0', []); }
}

/** Lets every waiting callback and queued command run. */
export async function settle(turns = 6): Promise<void> {
  for (let n = 0; n < turns; n++) await new Promise(resolve => setImmediate(resolve));
}

/** Timers a test moves by hand. */
export function manualTimers() {
  let next = 1;
  const waiting = new Map<number, {run: () => void; at: number}>();
  let now = 0;
  return {
    setTimeout(run: () => void, ms: number): unknown { const id = next++; waiting.set(id, {run, at: now + ms}); return id; },
    clearTimeout(handle: unknown): void { waiting.delete(handle as number); },
    advance(ms: number): void {
      now += ms;
      for (const [id, timer] of [...waiting].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        waiting.delete(id);
        timer.run();
      }
    },
    get pending(): number { return waiting.size; },
  };
}
