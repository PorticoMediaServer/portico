/**
 * Playback through a Samsung set's own media pipeline, AVPlay (`webapis.avplay`), with the shared
 * hls.js and `<video>` player standing in where AVPlay is absent (desktop Chromium, the browser
 * tests).
 *
 * AVPlay is one player per app, drawn on the set's video plane beneath the page, and it has rules a
 * `<video>` element does not:
 *
 * - **States.** `open` (NONE → IDLE), `prepareAsync` (IDLE → READY), `play` (READY or PAUSED →
 *   PLAYING), `pause` (PLAYING → PAUSED), `stop` (→ IDLE), `close` (→ NONE). A call in the wrong state
 *   throws, so every call here is made only in a state that allows it.
 * - **One call at a time.** While `prepareAsync` or `seekTo` is under way, no other call may be
 *   made until its callback arrives. Every command therefore goes through one queue, and seeks
 *   asked for while one is under way collapse into the last.
 * - **Listeners in IDLE.** Buffering, error and event listeners are honoured only when set before
 *   preparing, so the listener is set straight after `open`.
 * - **A 1920×1080 screen.** `setDisplayRect` takes coordinates on a 1920×1080 screen whatever size
 *   the page is (`avplayRect`).
 * - **Background.** When the app is hidden the set's decoder is taken away: `suspend()` keeps the
 *   position and `restore()` reopens the media there, playing again only if it was playing.
 *
 * Everything outside this module (the AVPlay object, timers, the page's size) is passed in, so the
 * state machine is tested against a fake AVPlay without a television.
 */
import {avplayApi, ask, type AvPlay, type AvPlayListener, type AvPlayTrackInfo} from './tizen-api';

export type Rect = Readonly<{x: number; y: number; width: number; height: number}>;
export type Viewport = Readonly<{width: number; height: number}>;

export type TizenPlayerState = 'closed' | 'opening' | 'ready' | 'playing' | 'paused' | 'stopped' | 'ended' | 'suspended' | 'error';
export type TizenTrackKind = 'video' | 'audio' | 'text';

export type TizenTrack = Readonly<{
  kind: TizenTrackKind;
  /** The index AVPlay (or the reader) knows the track by. */
  index: number;
  language?: string;
  codec?: string;
  channels?: number;
  width?: number;
  height?: number;
  selected: boolean;
}>;

export type TizenPlayerEvent =
  | Readonly<{type: 'state'; state: TizenPlayerState}>
  | Readonly<{type: 'time'; ms: number}>
  | Readonly<{type: 'buffering'; phase: 'start' | 'progress' | 'complete'; percent?: number}>
  | Readonly<{type: 'subtitle'; text: string; durationMs: number}>
  | Readonly<{type: 'ended'}>
  /** `fatal`: playback cannot go on and the player must be closed; otherwise one command failed. */
  | Readonly<{type: 'error'; code: string; fatal: boolean}>;

export type OpenOptions = Readonly<{
  /** Where playback begins, in milliseconds. */
  startMs?: number;
  /** Where the picture goes, in the page's own pixels (`avplayRect` maps it). The whole screen when absent. */
  rect?: Rect;
  /** The title is 2160p: AVPlay is told before preparing, as UHD adaptive streams require. */
  uhd?: boolean;
}>;

/** The player the Tizen app plays titles with: AVPlay on a set, the shared `<video>` player elsewhere. */
export interface TizenPlayer {
  readonly engine: 'avplay' | 'video';
  /** Opens and prepares `url`, settled once playback can begin at `startMs`. Rejects with a `TizenPlayerError`. */
  open(url: string, options?: OpenOptions): Promise<void>;
  play(): void;
  pause(): void;
  /** Stops playback and lets the decoder go; `play()` prepares the media again from its beginning. */
  stop(): void;
  /** Ends the session: everything waiting is dropped and the decoder is released. */
  close(): void;
  /** Settles true once the picture is at `ms`, false when a later seek, a close or a failure took its place. */
  seekTo(ms: number): Promise<boolean>;
  /** Trick play: one of `PLAYBACK_SPEEDS`. */
  setSpeed(speed: number): void;
  setDisplayRect(rect: Rect): void;
  currentTimeMs(): number;
  durationMs(): number;
  tracks(): readonly TizenTrack[];
  selectTrack(kind: 'audio' | 'text', index: number): void;
  setSubtitlesVisible(visible: boolean): void;
  /** The app went to the background: release the decoder, keeping the position. */
  suspend(): void;
  /** The app is back: reopen at the kept position, playing only if it was playing. */
  restore(): Promise<void>;
  state(): TizenPlayerState;
  subscribe(listener: (event: TizenPlayerEvent) => void): () => void;
}

export class TizenPlayerError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
    this.name = 'TizenPlayerError';
  }
}

/** The speeds AVPlay accepts (HTTP progressive streams stop at 8). */
export const PLAYBACK_SPEEDS: readonly number[] = Object.freeze([-16, -8, -4, -2, 1, 2, 4, 8, 16]);
/** AVPlay's coordinate screen for `setDisplayRect`. */
export const AVPLAY_SCREEN: Viewport = Object.freeze({width: 1920, height: 1080});
const PREPARE_TIMEOUT_MS = 30_000;
/** A seek this close to the end would finish the stream before a frame is shown. */
const END_MARGIN_MS = 500;

/**
 * `rect`, in the page's pixels on a page of `viewport` size, as AVPlay's `setDisplayRect` arguments:
 * whole pixels on a 1920×1080 screen, kept on that screen.
 */
export function avplayRect(rect: Rect, viewport: Viewport): [number, number, number, number] {
  const sx = viewport.width > 0 ? AVPLAY_SCREEN.width / viewport.width : 1;
  const sy = viewport.height > 0 ? AVPLAY_SCREEN.height / viewport.height : 1;
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(Number.isFinite(value) ? value : 0)));
  const x = clamp(rect.x * sx, AVPLAY_SCREEN.width), y = clamp(rect.y * sy, AVPLAY_SCREEN.height);
  const right = clamp((rect.x + rect.width) * sx, AVPLAY_SCREEN.width), bottom = clamp((rect.y + rect.height) * sy, AVPLAY_SCREEN.height);
  return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
}

/** A track's description (`extra_info`, JSON as text). Key names differ between firmware versions. */
function extra(info: AvPlayTrackInfo): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(info.extra_info || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key.toLowerCase(), String(value)]));
  } catch {
    return {};
  }
}

const count = (value: string | undefined): number | undefined => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
};

/** AVPlay's track list as tracks, marking those `current` names as selected. */
export function tracksFrom(all: readonly AvPlayTrackInfo[], current: readonly AvPlayTrackInfo[] = []): TizenTrack[] {
  const kinds: Record<string, TizenTrackKind> = {VIDEO: 'video', AUDIO: 'audio', TEXT: 'text'};
  const selected = new Set(current.map(track => `${String(track.type).toUpperCase()}:${track.index}`));
  const tracks: TizenTrack[] = [];
  for (const track of all) {
    const kind = kinds[String(track.type).toUpperCase()];
    if (!kind || !Number.isSafeInteger(track.index)) continue;
    const details = extra(track);
    const language = details.language || details.track_lang || details.lang;
    const codec = details.fourcc;
    tracks.push(Object.freeze({
      kind, index: track.index,
      ...(language ? {language} : {}),
      ...(codec ? {codec: codec.toLowerCase()} : {}),
      ...(kind === 'audio' && count(details.channels) ? {channels: count(details.channels)} : {}),
      ...(kind === 'video' && count(details.width) ? {width: count(details.width)} : {}),
      ...(kind === 'video' && count(details.height) ? {height: count(details.height)} : {}),
      selected: selected.has(`${String(track.type).toUpperCase()}:${track.index}`),
    }));
  }
  return tracks;
}

/** The name of whatever AVPlay threw or reported. */
function codeOf(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error) return error;
  if (error instanceof TizenPlayerError) return error.code;
  const named = error as {name?: unknown; code?: unknown} | null;
  if (named && typeof named.name === 'string' && named.name && named.name !== 'Error') return named.name;
  return fallback;
}

export type Timers = Readonly<{
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

const realTimers: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type AvPlayPlayerOptions = Readonly<{
  /** The page's size, to map display areas onto AVPlay's screen. Defaults to the window's. */
  viewport?: () => Viewport;
  timers?: Timers;
  prepareTimeoutMs?: number;
}>;

const pageViewport = (): Viewport => ({
  width: globalThis.document?.documentElement?.clientWidth || globalThis.innerWidth || AVPLAY_SCREEN.width,
  height: globalThis.document?.documentElement?.clientHeight || globalThis.innerHeight || AVPLAY_SCREEN.height,
});

/** The AVPlay session holding the set's one player, so a new one closes the last. */
let holder: AvPlayPlayer | undefined;

/** The AVPlay player that holds the set's decoder now, if any (the app's lifecycle suspends it). */
export function activeAvPlayPlayer(): AvPlayPlayer | undefined {
  return holder;
}

type Suspension = {positionMs: number; playing: boolean};
type PendingSeek = {target: number; waiters: ((landed: boolean) => void)[]};

const OPEN_STATES: readonly TizenPlayerState[] = ['ready', 'playing', 'paused', 'ended'];

export class AvPlayPlayer implements TizenPlayer {
  readonly engine = 'avplay' as const;
  private current: TizenPlayerState = 'closed';
  private session = 0;
  private queue: Promise<void> = Promise.resolve();
  private url = '';
  private uhd = false;
  private rect: Rect | undefined;
  private lastTimeMs = 0;
  /** Where the picture is going while a seek is asked for or under way. */
  private seeking: number | undefined;
  private pendingSeek: PendingSeek | undefined;
  private suspension: Suspension | undefined;
  private failed = false;
  /** Tracks chosen before playback began: AVPlay switches tracks only while playing or paused. */
  private readonly chosenTracks = new Map<'audio' | 'text', number>();
  /** Ends each AVPlay callback still awaited (a prepare, a seek) when the session closes. */
  private readonly inflight = new Set<() => void>();
  private readonly listeners = new Set<(event: TizenPlayerEvent) => void>();
  private readonly viewport: () => Viewport;
  private readonly timers: Timers;
  private readonly prepareTimeoutMs: number;

  constructor(private readonly api: AvPlay, options: AvPlayPlayerOptions = {}) {
    this.viewport = options.viewport ?? pageViewport;
    this.timers = options.timers ?? realTimers;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
  }

  state(): TizenPlayerState { return this.current; }

  subscribe(listener: (event: TizenPlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: TizenPlayerEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }

  private set(state: TizenPlayerState): void {
    if (state === this.current) return;
    this.current = state;
    this.emit({type: 'state', state});
  }

  private is(...states: TizenPlayerState[]): boolean {
    return states.includes(this.current);
  }

  /** Runs `step` after every command before it, unless the session it belongs to has ended. */
  private enqueue(step: (session: number) => void | Promise<void>): Promise<void> {
    const session = this.session;
    const run = this.queue.then(() => (session === this.session ? step(session) : undefined));
    this.queue = run.catch(() => {});
    return run;
  }

  /** A command that failed without ending playback: reported, never thrown at the caller. */
  private refused(error: unknown, fallback: string): void {
    this.emit({type: 'error', code: codeOf(error, fallback), fatal: false});
  }

  private fail(code: string): void {
    if (this.failed) return;
    this.failed = true;
    this.set('error');
    this.emit({type: 'error', code, fatal: true});
  }

  private listener(session: number): AvPlayListener {
    const live = () => session === this.session;
    return {
      onbufferingstart: () => { if (live()) this.emit({type: 'buffering', phase: 'start'}); },
      onbufferingprogress: percent => { if (live()) this.emit({type: 'buffering', phase: 'progress', percent: Number(percent) || 0}); },
      onbufferingcomplete: () => { if (live()) this.emit({type: 'buffering', phase: 'complete'}); },
      oncurrentplaytime: ms => {
        if (!live()) return;
        this.lastTimeMs = Number(ms) || 0;
        if (this.seeking === undefined) this.emit({type: 'time', ms: this.lastTimeMs});
      },
      onstreamcompleted: () => {
        if (!live()) return;
        this.set('ended');
        this.emit({type: 'ended'});
      },
      onerror: type => { if (live()) this.fail(codeOf(type, 'PLAYER_ERROR_UNKNOWN')); },
      onerrormsg: type => { if (live()) this.fail(codeOf(type, 'PLAYER_ERROR_UNKNOWN')); },
      onsubtitlechange: (duration, text) => {
        if (live()) this.emit({type: 'subtitle', text: String(text ?? ''), durationMs: Math.max(0, Number(duration) || 0)});
      },
    };
  }

  /**
   * An AVPlay call that answers through callbacks, as a promise: rejected with the set's error, on
   * `timeoutMs` when the set never answers, or with `closed` when the session ends first.
   */
  private answer(start: (done: () => void, failed: (error?: unknown) => void) => void, fallback: string, timeoutMs?: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: unknown;
      const finish = (error?: TizenPlayerError) => {
        if (!this.inflight.delete(abort)) return;
        if (timer !== undefined) this.timers.clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(new TizenPlayerError('closed'));
      this.inflight.add(abort);
      if (timeoutMs !== undefined) timer = this.timers.setTimeout(() => finish(new TizenPlayerError(`${fallback}_TIMEOUT`)), timeoutMs);
      const failed = (error?: unknown) => finish(error instanceof TizenPlayerError ? error : new TizenPlayerError(codeOf(error, fallback)));
      try { start(() => finish(), failed); } catch (error) { failed(error); }
    });
  }

  private prepare(): Promise<void> {
    return this.answer((done, failed) => this.api.prepareAsync(done, failed), 'PLAYER_ERROR_PREPARE', this.prepareTimeoutMs);
  }

  private seekNow(ms: number): Promise<void> {
    return this.answer((done, failed) => this.api.seekTo(ms, done, failed), 'PLAYER_ERROR_SEEK_FAILED');
  }

  private applyRect(): void {
    const [x, y, width, height] = this.rect ? avplayRect(this.rect, this.viewport()) : [0, 0, AVPLAY_SCREEN.width, AVPLAY_SCREEN.height];
    this.api.setDisplayRect(x, y, width, height);
  }

  /** Opens `url` in AVPlay and prepares it: NONE → IDLE (listener, picture area) → READY. */
  private load(url: string, session: number): Promise<void> {
    this.api.open(url);
    this.api.setListener(this.listener(session));
    try { this.api.setDisplayMethod?.('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch { /* the set's default fits the picture already */ }
    this.applyRect();
    if (this.uhd) {
      try { this.api.setStreamingProperty?.('SET_MODE_4K', 'TRUE'); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER'); }
    }
    return this.prepare();
  }

  /** Lets the set's decoder go, whatever state AVPlay is in. */
  private release(): void {
    try { this.api.stop(); } catch { /* nothing was playing */ }
    try { this.api.close(); } catch { /* nothing was open */ }
  }

  open(url: string, options: OpenOptions = {}): Promise<void> {
    if (holder && holder !== this) holder.close();
    this.close();
    holder = this;
    this.session++;
    this.url = url;
    this.uhd = options.uhd === true;
    this.rect = options.rect;
    this.failed = false;
    this.lastTimeMs = 0;
    this.chosenTracks.clear();
    this.set('opening');
    const start = Math.max(0, Math.round(options.startMs ?? 0));
    return this.enqueue(async session => {
      try {
        await this.load(url, session);
      } catch (error) {
        if (session !== this.session) throw new TizenPlayerError('closed');
        this.release();
        const failure = error instanceof TizenPlayerError ? error : new TizenPlayerError(codeOf(error, 'PLAYER_ERROR_INVALID_URI'));
        this.fail(failure.code);
        throw failure;
      }
      if (start > 0) {
        this.seeking = start;
        try {
          await this.seekNow(start);
          this.lastTimeMs = start;
        } catch (error) {
          if (session === this.session) this.refused(error, 'PLAYER_ERROR_SEEK_FAILED');
        }
        if (!this.pendingSeek) this.seeking = undefined;
      }
      if (session !== this.session) throw new TizenPlayerError('closed');
      this.set('ready');
    });
  }

  play(): void {
    if (this.suspension) { this.suspension.playing = true; return; }
    void this.enqueue(async session => {
      try {
        if (this.is('ended')) await this.seekNow(0);
        if (this.is('stopped')) await this.prepare();
      } catch (error) {
        if (session === this.session) this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
        return;
      }
      if (session !== this.session || !this.is('ready', 'paused', 'ended', 'stopped')) return;
      try {
        this.api.play();
        this.set('playing');
      } catch (error) {
        this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
        return;
      }
      for (const [kind, index] of this.chosenTracks) this.applyTrack(kind, index);
      this.chosenTracks.clear();
    });
  }

  pause(): void {
    if (this.suspension) { this.suspension.playing = false; return; }
    void this.enqueue(() => {
      if (!this.is('playing')) return;
      try {
        this.api.pause();
        this.set('paused');
      } catch (error) {
        this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
      }
    });
  }

  stop(): void {
    void this.enqueue(() => {
      if (!this.is(...OPEN_STATES)) return;
      try { this.api.stop(); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_STATE'); return; }
      this.lastTimeMs = 0;
      this.set('stopped');
    });
  }

  close(): void {
    if (this.current === 'closed') return;
    this.session++;
    this.queue = Promise.resolve();
    const waiting = this.pendingSeek?.waiters ?? [];
    this.pendingSeek = undefined;
    this.seeking = undefined;
    this.suspension = undefined;
    this.chosenTracks.clear();
    for (const abort of [...this.inflight]) abort();
    for (const settle of waiting) settle(false);
    this.release();
    if (holder === this) holder = undefined;
    this.set('closed');
  }

  seekTo(ms: number): Promise<boolean> {
    const duration = this.durationMs();
    const target = Math.max(0, Math.round(duration > 0 ? Math.min(ms, duration - END_MARGIN_MS) : ms));
    if (this.suspension) {
      this.suspension.positionMs = target;
      return Promise.resolve(true);
    }
    if (!this.is('opening', ...OPEN_STATES)) return Promise.resolve(false);
    this.seeking = target;
    if (this.pendingSeek) {
      // Not begun yet: the newest target is the one that runs, and every caller hears how it went.
      this.pendingSeek.target = target;
      return new Promise(resolve => this.pendingSeek!.waiters.push(resolve));
    }
    const pending: PendingSeek = {target, waiters: []};
    this.pendingSeek = pending;
    const landed = new Promise<boolean>(resolve => pending.waiters.push(resolve));
    void this.enqueue(async session => {
      if (this.pendingSeek === pending) this.pendingSeek = undefined;
      let ok = this.is(...OPEN_STATES);
      if (ok) {
        try {
          await this.seekNow(pending.target);
          this.lastTimeMs = pending.target;
          if (this.is('ended')) this.set('paused');
        } catch (error) {
          ok = false;
          if (session === this.session) this.refused(error, 'PLAYER_ERROR_SEEK_FAILED');
        }
      }
      if (!this.pendingSeek) this.seeking = undefined;
      for (const settle of pending.waiters) settle(ok);
      if (ok && session === this.session) this.emit({type: 'time', ms: this.lastTimeMs});
    });
    return landed;
  }

  setSpeed(speed: number): void {
    if (!PLAYBACK_SPEEDS.includes(speed)) throw new RangeError(`AVPlay plays at ${PLAYBACK_SPEEDS.join(', ')} times, not ${speed}.`);
    void this.enqueue(() => {
      if (!this.is('ready', 'playing', 'paused')) return;
      try { this.api.setSpeed(speed); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER'); }
    });
  }

  setDisplayRect(rect: Rect): void {
    this.rect = rect;
    void this.enqueue(() => {
      if (!this.is('opening', 'stopped', ...OPEN_STATES)) return;
      try { this.applyRect(); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER'); }
    });
  }

  currentTimeMs(): number {
    if (this.current === 'closed') return 0;
    if (this.suspension) return this.suspension.positionMs;
    if (this.seeking !== undefined) return this.seeking;
    const now = ask(() => this.api.getCurrentTime());
    return typeof now === 'number' && Number.isFinite(now) && now >= 0 ? now : this.lastTimeMs;
  }

  durationMs(): number {
    if (this.current === 'closed') return 0;
    const duration = ask(() => this.api.getDuration());
    return typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  tracks(): readonly TizenTrack[] {
    if (!this.is('ready', 'playing', 'paused')) return [];
    return tracksFrom(ask(() => this.api.getTotalTrackInfo()) ?? [], ask(() => this.api.getCurrentStreamInfo?.()) ?? []);
  }

  private applyTrack(kind: 'audio' | 'text', index: number): void {
    try {
      this.api.setSelectTrack(kind === 'audio' ? 'AUDIO' : 'TEXT', index);
      if (kind === 'text') this.api.setSilentSubtitle?.(false);
    } catch (error) {
      this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER');
    }
  }

  selectTrack(kind: 'audio' | 'text', index: number): void {
    void this.enqueue(() => {
      if (this.is('ready')) this.chosenTracks.set(kind, index);
      else if (this.is('playing', 'paused')) this.applyTrack(kind, index);
    });
  }

  setSubtitlesVisible(visible: boolean): void {
    void this.enqueue(() => {
      if (!this.is('ready', 'playing', 'paused')) return;
      try { this.api.setSilentSubtitle?.(!visible); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_STATE'); }
      if (!visible) this.emit({type: 'subtitle', text: '', durationMs: 0});
    });
  }

  /**
   * Called as the app is hidden, so it acts at once rather than after queued commands: the page
   * stops running as soon as it is in the background.
   */
  suspend(): void {
    if (this.suspension || !this.is(...OPEN_STATES)) return;
    const avplayState = ask(() => this.api.getState());
    if (avplayState !== 'READY' && avplayState !== 'PLAYING' && avplayState !== 'PAUSED') return;
    const positionMs = this.currentTimeMs();
    try {
      this.api.suspend();
    } catch (error) {
      this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
      return;
    }
    this.suspension = {positionMs, playing: this.current === 'playing'};
    this.set('suspended');
  }

  restore(): Promise<void> {
    return this.enqueue(async session => {
      const kept = this.suspension;
      if (!kept || !this.is('suspended')) return;
      this.suspension = undefined;
      let restored = false;
      try {
        // AVPlay reopens the media at the kept position and resumes as it was (bPrepare false).
        this.api.restore(this.url, kept.positionMs, false);
        restored = true;
      } catch {
        // Firmware without restore: open the session again by hand below.
      }
      try {
        if (restored) {
          this.applyRect();
          const state = ask(() => this.api.getState());
          if (kept.playing && state !== 'PLAYING') this.api.play();
          else if (!kept.playing && state === 'PLAYING') this.api.pause();
        } else {
          this.release();
          await this.load(this.url, session);
          if (kept.positionMs > 0) await this.seekNow(kept.positionMs);
          if (kept.playing) this.api.play();
        }
      } catch (error) {
        if (session !== this.session) return;
        if (restored) this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
        else {
          this.release();
          this.fail(codeOf(error, 'PLAYER_ERROR_RESTORE_FAILED'));
          return;
        }
      }
      if (session !== this.session) return;
      this.lastTimeMs = kept.positionMs;
      this.set(kept.playing ? 'playing' : 'paused');
    });
  }
}

/** Shows the subtitle text a player reports in `element`, each line for as long as the player says. */
export function showSubtitles(player: TizenPlayer, element: HTMLElement, timers: Timers = realTimers): () => void {
  let timer: unknown;
  const clear = () => { if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
  const stop = player.subscribe(event => {
    if (event.type === 'state' && (event.state === 'closed' || event.state === 'stopped')) { clear(); element.textContent = ''; return; }
    if (event.type !== 'subtitle') return;
    clear();
    element.textContent = event.text;
    if (event.text && event.durationMs > 0) timer = timers.setTimeout(() => { element.textContent = ''; timer = undefined; }, event.durationMs);
  });
  return () => { clear(); stop(); element.textContent = ''; };
}

export type CreatePlayerOptions = AvPlayPlayerOptions & Readonly<{
  /** The set's AVPlay; read from the page when absent. */
  avplay?: AvPlay | null;
  /** Where the `<video>` player draws when there is no AVPlay. */
  container?: HTMLElement;
  /** The `<video>` player, for a page without AVPlay (the shared hls.js player by default). */
  fallback?: (container: HTMLElement | undefined) => TizenPlayer | Promise<TizenPlayer>;
}>;

type FallbackModule = Readonly<{VideoElementPlayer: new (container?: HTMLElement) => TizenPlayer}>;

/**
 * The `<video>` player's module, loaded only on a page without AVPlay. It reaches the shared core's
 * hls.js reader and the Fire TV bridge beneath it, which only the build resolves (Amazon's SDK is
 * replaced there), so it is found by the build's file pattern rather than imported by name: the
 * type check stops at this contract, as the core's own does at its reader.
 */
function loadFallback(): Promise<FallbackModule> {
  const modules = import.meta.glob<FallbackModule>('./video-fallback.ts');
  const load = modules['./video-fallback.ts'];
  if (!load) return Promise.reject(new TizenPlayerError('PLAYER_ERROR_NOT_SUPPORTED', 'No player is available on this page.'));
  return load();
}

/**
 * The player for this device: AVPlay when the page has it, otherwise the shared hls.js and
 * `<video>` player, loaded only then.
 */
export async function createTizenPlayer(options: CreatePlayerOptions = {}): Promise<TizenPlayer> {
  const api = options.avplay === undefined ? avplayApi() : options.avplay ?? undefined;
  if (api) return new AvPlayPlayer(api, options);
  if (options.fallback) return options.fallback(options.container);
  const {VideoElementPlayer} = await loadFallback();
  return new VideoElementPlayer(options.container);
}
