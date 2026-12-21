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
 * - **A hole in the page.** The picture shows through Samsung's `<object type="application/avplayer">`,
 *   which the player puts beneath the page while a session is open.
 * - **Background.** When the app is hidden the set's decoder is taken away: `suspend()` keeps the
 *   position and `restore()` reopens the media there, playing again only if it was playing. Nothing
 *   starts playing while the app is hidden, whatever is asked meanwhile.
 * - **Network media only.** AVPlay opens files too; the player takes `http:` and `https:` addresses
 *   only, so a title can never name a file on the set.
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
  /** A subtitle line to show for `durationMs`; empty text clears the line (a seek, hiding the app, subtitles off). */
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
/** A seek the set never answers would hold every later command: it is given up after this. */
const SEEK_TIMEOUT_MS = 20_000;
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

/**
 * Why `url` is not an address the player opens, or undefined when it is. Only `http:` and `https:`
 * media are played: AVPlay would otherwise open files on the set itself.
 */
export function mediaAddressProblem(url: string): string | undefined {
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return 'not an address';
  }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') return `${address.protocol} addresses are not played`;
  if (!address.hostname) return 'no host';
  return undefined;
}

/** What the player needs of the page: a place for AVPlay's `<object>`, and whether the page is hidden. */
export type AvPlayPage = Readonly<{
  createElement(tag: 'object'): HTMLElement;
  body: Pick<HTMLElement, 'insertBefore' | 'firstChild'> | null;
  visibilityState?: string;
}>;

export type AvPlayPlayerOptions = Readonly<{
  /** The page's size, to map display areas onto AVPlay's screen. Defaults to the window's. */
  viewport?: () => Viewport;
  timers?: Timers;
  prepareTimeoutMs?: number;
  seekTimeoutMs?: number;
  /** The page (the window's document by default; none outside a browser). */
  page?: () => AvPlayPage | undefined;
}>;

const pageViewport = (): Viewport => ({
  width: globalThis.document?.documentElement?.clientWidth || globalThis.innerWidth || AVPLAY_SCREEN.width,
  height: globalThis.document?.documentElement?.clientHeight || globalThis.innerHeight || AVPLAY_SCREEN.height,
});

const windowPage = (): AvPlayPage | undefined => globalThis.document as AvPlayPage | undefined;

/**
 * Samsung's `<object type="application/avplayer">`: the hole in the page that AVPlay's picture, on
 * the video plane beneath the page, shows through. One per page, there while a session is open.
 */
let surface: HTMLElement | undefined;

function mountSurface(page: AvPlayPage | undefined): void {
  if (surface?.isConnected || !page?.body) return;
  const element = page.createElement('object');
  element.setAttribute('type', 'application/avplayer');
  element.setAttribute('aria-hidden', 'true');
  // Beneath everything the page draws, and never in the way of focus or the pointer.
  element.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;margin:0;padding:0;border:0;pointer-events:none;z-index:-1';
  page.body.insertBefore(element, page.body.firstChild);
  surface = element;
}

/** Puts the hole where the picture is, in the page's own pixels; the whole page when no area is given. */
function placeSurface(rect: Rect | undefined): void {
  if (!surface) return;
  Object.assign(surface.style, rect
    ? {left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px`}
    : {left: '0', top: '0', width: '100%', height: '100%'});
}

function unmountSurface(): void {
  surface?.remove();
  surface = undefined;
}

/** The AVPlay session holding the set's one player, so a new one closes the last. */
let holder: AvPlayPlayer | undefined;

/** The AVPlay player that holds the set's decoder now, if any (the app's lifecycle suspends it). */
export function activeAvPlayPlayer(): AvPlayPlayer | undefined {
  return holder;
}

type Suspension = {
  positionMs: number;
  /** Plays once the app is shown again; a play or pause asked for while hidden changes it. */
  playing: boolean;
  /** The state before hiding: coming back, AVPlay's own state decides between ready, paused and ended. */
  from: TizenPlayerState;
  /**
   * The decoder was let go by closing the session rather than by AVPlay's `suspend` (AVPlay was
   * busy, or refused): showing the app again opens the media by hand.
   */
  released: boolean;
};
type PendingSeek = {target: number; waiters: ((landed: boolean) => void)[]};

const OPEN_STATES: readonly TizenPlayerState[] = ['ready', 'playing', 'paused', 'ended'];

/** Why an awaited AVPlay callback was given up on purpose: closed, hidden, or stopped while hidden. */
const INTERRUPTIONS: ReadonlySet<string> = new Set(['closed', 'suspended', 'stopped']);
const isInterruption = (error: unknown) => error instanceof TizenPlayerError && INTERRUPTIONS.has(error.code);

export class AvPlayPlayer implements TizenPlayer {
  readonly engine = 'avplay' as const;
  private current: TizenPlayerState = 'closed';
  private session = 0;
  private queue: Promise<void> = Promise.resolve();
  private url = '';
  private uhd = false;
  private rect: Rect | undefined;
  private lastTimeMs = 0;
  private knownDurationMs = 0;
  /** Where the picture is going while a seek is asked for or under way. */
  private seeking: number | undefined;
  /** The newest seek asked for that has not begun. */
  private pendingSeek: PendingSeek | undefined;
  /** The seek AVPlay is carrying out. */
  private activeSeek: PendingSeek | undefined;
  private suspension: Suspension | undefined;
  /**
   * The app is hidden, from `suspend()` until `restore()`: nothing starts playing meanwhile. A closed
   * player no longer hears either, so it forgets this, and `open()` reads it from the page.
   */
  private hidden = false;
  /** Why playback failed, once it has. */
  private failure: string | undefined;
  /**
   * Subtitles turned off (true) or on (false) by `setSubtitlesVisible`; undefined until then. Kept for
   * one title: closing forgets it, and a choice made while closed is for the next title opened.
   */
  private subtitlesHidden: boolean | undefined;
  /** Tracks chosen that AVPlay has not switched to yet: it switches only while playing or paused. */
  private readonly chosenTracks = new Map<'audio' | 'text', number>();
  /** Tracks AVPlay switched to this session, chosen again when the media is opened again. */
  private readonly appliedTracks = new Map<'audio' | 'text', number>();
  /** Ends each AVPlay callback still awaited (a prepare, a seek), with why it was given up. */
  private readonly inflight = new Set<(error?: TizenPlayerError) => void>();
  private readonly listeners = new Set<(event: TizenPlayerEvent) => void>();
  private readonly viewport: () => Viewport;
  private readonly timers: Timers;
  private readonly prepareTimeoutMs: number;
  private readonly seekTimeoutMs: number;
  private readonly page: () => AvPlayPage | undefined;

  constructor(private readonly api: AvPlay, options: AvPlayPlayerOptions = {}) {
    this.viewport = options.viewport ?? pageViewport;
    this.timers = options.timers ?? realTimers;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
    this.seekTimeoutMs = options.seekTimeoutMs ?? SEEK_TIMEOUT_MS;
    this.page = options.page ?? windowPage;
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

  /** Whether a failed command is reported: not once the session moved on or failed, nor when given up on purpose. */
  private reportable(error: unknown, session: number): boolean {
    return session === this.session && this.failure === undefined && !isInterruption(error);
  }

  /**
   * Playback cannot go on: reported once. Every callback still awaited is given up (the set will
   * not send it now) and every seek settles, so nothing queued waits on a failed session.
   */
  private fail(code: string): void {
    if (this.failure !== undefined) return;
    this.failure = code;
    this.interrupt(code);
    this.settleSeeks(false);
    this.suspension = undefined;
    this.set('error');
    this.emit({type: 'error', code, fatal: true});
  }

  /** Gives up every AVPlay callback still awaited, so the commands queued behind it go on. */
  private interrupt(code: string): void {
    for (const finish of [...this.inflight]) finish(new TizenPlayerError(code));
  }

  /** Settles every seek asked for and not landed yet. */
  private settleSeeks(landed: boolean): void {
    const waiting = [...(this.activeSeek?.waiters ?? []), ...(this.pendingSeek?.waiters ?? [])];
    this.activeSeek = undefined;
    this.pendingSeek = undefined;
    this.seeking = undefined;
    for (const settle of waiting) settle(landed);
  }

  private clearSubtitle(): void {
    this.emit({type: 'subtitle', text: '', durationMs: 0});
  }

  private listener(session: number): AvPlayListener {
    // Late events from a closed session, or from a decoder let go while hidden, are not this session's.
    const live = () => session === this.session && this.current !== 'suspended';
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
        this.clearSubtitle();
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
   * An AVPlay call that answers through callbacks, as a promise: rejected with the set's error,
   * with `timeout.code` when the set never answers, or with the reason it was given up (`interrupt`).
   */
  private answer(start: (done: () => void, failed: (error?: unknown) => void) => void, fallback: string, timeout: Readonly<{ms: number; code: string}>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: unknown;
      const finish = (error?: TizenPlayerError) => {
        if (!this.inflight.delete(finish)) return;
        if (timer !== undefined) this.timers.clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      this.inflight.add(finish);
      timer = this.timers.setTimeout(() => finish(new TizenPlayerError(timeout.code)), timeout.ms);
      const failed = (error?: unknown) => finish(error instanceof TizenPlayerError ? error : new TizenPlayerError(codeOf(error, fallback)));
      try { start(() => finish(), failed); } catch (error) { failed(error); }
    });
  }

  private prepare(): Promise<void> {
    return this.answer((done, failed) => this.api.prepareAsync(done, failed), 'PLAYER_ERROR_PREPARE', {ms: this.prepareTimeoutMs, code: 'PLAYER_ERROR_PREPARE_TIMEOUT'});
  }

  private seekNow(ms: number): Promise<void> {
    return this.answer((done, failed) => this.api.seekTo(ms, done, failed), 'PLAYER_ERROR_SEEK_FAILED', {ms: this.seekTimeoutMs, code: 'PLAYER_ERROR_SEEK_TIMEOUT'});
  }

  private applyRect(): void {
    const [x, y, width, height] = this.rect ? avplayRect(this.rect, this.viewport()) : [0, 0, AVPLAY_SCREEN.width, AVPLAY_SCREEN.height];
    this.api.setDisplayRect(x, y, width, height);
    placeSurface(this.rect);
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

  /**
   * Lets the set's decoder go, whatever state AVPlay is in. While AVPlay is busy with a prepare or a
   * seek only `close`, which it takes in any state, is called.
   */
  private release(busy = false): void {
    if (!busy) {
      try { this.api.stop(); } catch { /* nothing was playing */ }
    }
    try { this.api.close(); } catch { /* nothing was open */ }
  }

  open(url: string, options: OpenOptions = {}): Promise<void> {
    const problem = mediaAddressProblem(url);
    if (problem) return Promise.reject(new TizenPlayerError('PLAYER_ERROR_INVALID_URI', `Only http and https media are played (${problem}).`));
    if (holder && holder !== this) holder.close();
    this.close();
    holder = this;
    const page = this.page();
    mountSurface(page);
    this.hidden = page?.visibilityState === 'hidden';
    this.session++;
    this.url = url;
    this.uhd = options.uhd === true;
    this.rect = options.rect;
    this.failure = undefined;
    this.lastTimeMs = 0;
    this.knownDurationMs = 0;
    this.chosenTracks.clear();
    this.appliedTracks.clear();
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
      // Closed (or opened again) as the prepare answered: nothing more is asked of AVPlay for it.
      if (session !== this.session) throw new TizenPlayerError('closed');
      // A seek asked for while opening replaces the start position: it runs next, and alone.
      if (start > 0 && !this.pendingSeek) {
        this.seeking = start;
        try {
          await this.seekNow(start);
          if (session === this.session) this.lastTimeMs = start;
        } catch (error) {
          if (this.reportable(error, session)) this.refused(error, 'PLAYER_ERROR_SEEK_FAILED');
        }
        if (session === this.session && !this.pendingSeek) this.seeking = undefined;
      }
      if (session !== this.session) throw new TizenPlayerError('closed');
      if (this.failure !== undefined) throw new TizenPlayerError(this.failure);
      this.set('ready');
      // Hidden while it opened: the decoder is let go at once, and taken back when the app is shown.
      if (this.hidden) this.suspendNow(false);
    });
  }

  /** While suspended, a play or pause only says how the app comes back: true when it did. */
  private whenShown(playing: boolean): boolean {
    if (!this.suspension) return false;
    this.suspension.playing = playing;
    return true;
  }

  play(): void {
    if (this.whenShown(true)) return;
    void this.enqueue(async session => {
      if (this.whenShown(true)) return;
      if (this.hidden && this.is('stopped')) {
        // Nothing is prepared while hidden: it is opened and plays once the app is shown.
        this.suspension = {positionMs: 0, playing: true, from: 'ready', released: true};
        this.set('suspended');
        return;
      }
      try {
        if (this.is('ended')) await this.seekNow(0);
        if (this.is('stopped')) await this.prepareAgain(session);
      } catch (error) {
        if (session !== this.session) return;
        if (isInterruption(error) && this.whenShown(true)) return;
        if (this.reportable(error, session)) this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
        return;
      }
      if (session !== this.session || !this.is('ready', 'paused', 'ended', 'stopped')) return;
      if (this.hidden) {
        if (this.is('stopped')) this.set('ready');
        this.suspendNow(true);
        return;
      }
      try {
        this.api.play();
        this.set('playing');
      } catch (error) {
        this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
        return;
      }
      this.applyChosenTracks();
    });
  }

  /** After `stop`: AVPlay still holds the media (IDLE) and prepares it again; if it was let go, it is opened again. */
  private async prepareAgain(session: number): Promise<void> {
    if (ask(() => this.api.getState()) === 'IDLE') return this.prepare();
    this.release();
    return this.load(this.url, session);
  }

  pause(): void {
    if (this.whenShown(false)) return;
    void this.enqueue(() => {
      if (this.whenShown(false)) return;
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
    if (this.suspension) { this.stopSuspended(); return; }
    void this.enqueue(() => {
      if (this.suspension) { this.stopSuspended(); return; }
      if (!this.is(...OPEN_STATES)) return;
      try { this.api.stop(); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_STATE'); return; }
      this.lastTimeMs = 0;
      this.set('stopped');
    });
  }

  /** Stopped while hidden: the decoder is let go now, and showing the app again brings nothing back. */
  private stopSuspended(): void {
    const busy = this.inflight.size > 0;
    this.suspension = undefined;
    this.interrupt('stopped');
    this.release(busy);
    this.lastTimeMs = 0;
    this.set('stopped');
  }

  close(): void {
    if (this.current === 'closed') return;
    const busy = this.inflight.size > 0;
    this.session++;
    this.queue = Promise.resolve();
    this.suspension = undefined;
    this.hidden = false;
    this.subtitlesHidden = undefined;
    this.chosenTracks.clear();
    this.interrupt('closed');
    this.settleSeeks(false);
    this.release(busy);
    if (holder === this) {
      holder = undefined;
      unmountSurface();
    }
    this.set('closed');
  }

  seekTo(ms: number): Promise<boolean> {
    // No place to go: a NaN or infinite target is refused before it reaches AVPlay or a kept position.
    if (!Number.isFinite(ms)) return Promise.resolve(false);
    const duration = this.durationMs();
    const target = Math.max(0, Math.round(duration > 0 ? Math.min(ms, duration - END_MARGIN_MS) : ms));
    if (this.suspension) {
      this.suspension.positionMs = target;
      if (this.suspension.from === 'ended') this.suspension.from = 'paused';
      return Promise.resolve(true);
    }
    if (!this.is('opening', ...OPEN_STATES)) return Promise.resolve(false);
    // The line on screen belongs to where the picture was.
    this.clearSubtitle();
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
        this.activeSeek = pending;
        try {
          await this.seekNow(pending.target);
          this.lastTimeMs = pending.target;
          if (this.is('ended')) this.set('paused');
        } catch (error) {
          ok = false;
          if (this.reportable(error, session)) this.refused(error, 'PLAYER_ERROR_SEEK_FAILED');
        }
        if (this.activeSeek === pending) this.activeSeek = undefined;
      }
      if (session === this.session && !this.pendingSeek) this.seeking = undefined;
      for (const settle of pending.waiters) settle(ok);
      if (ok && session === this.session && !this.is('suspended')) this.emit({type: 'time', ms: this.lastTimeMs});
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
    if (this.current === 'suspended') return this.knownDurationMs;
    const duration = ask(() => this.api.getDuration());
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return 0;
    this.knownDurationMs = duration;
    return duration;
  }

  tracks(): readonly TizenTrack[] {
    if (!this.is('ready', 'playing', 'paused')) return [];
    return tracksFrom(ask(() => this.api.getTotalTrackInfo()) ?? [], ask(() => this.api.getCurrentStreamInfo?.()) ?? []);
  }

  private applyTrack(kind: 'audio' | 'text', index: number): void {
    try {
      this.api.setSelectTrack(kind === 'audio' ? 'AUDIO' : 'TEXT', index);
      this.appliedTracks.set(kind, index);
      // A chosen subtitle track is shown, unless subtitles were turned off.
      if (kind === 'text' && this.subtitlesHidden !== true) this.api.setSilentSubtitle?.(false);
    } catch (error) {
      this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER');
    }
  }

  private applyChosenTracks(): void {
    for (const [kind, index] of this.chosenTracks) this.applyTrack(kind, index);
    this.chosenTracks.clear();
  }

  selectTrack(kind: 'audio' | 'text', index: number): void {
    void this.enqueue(() => {
      if (this.is('ready', 'suspended')) this.chosenTracks.set(kind, index);
      else if (this.is('playing', 'paused')) this.applyTrack(kind, index);
    });
  }

  setSubtitlesVisible(visible: boolean): void {
    this.subtitlesHidden = !visible;
    if (!visible) this.clearSubtitle();
    void this.enqueue(() => {
      if (!this.is('ready', 'playing', 'paused')) return;
      try { this.api.setSilentSubtitle?.(!visible); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_STATE'); }
    });
  }

  /**
   * The app was hidden. Acts at once rather than after queued commands, as the page stops running
   * soon after: a prepare or seek under way is given up, and the decoder let go. While opening, the
   * player suspends as soon as it is prepared (`open`).
   */
  suspend(): void {
    this.hidden = true;
    if (this.suspension) {
      // Hidden again before a restore finished: the restore stops where it is and stays suspended.
      this.interrupt('suspended');
      return;
    }
    if (this.is(...OPEN_STATES)) this.suspendNow(this.current === 'playing');
  }

  /** Lets the decoder go while hidden, keeping where playback was and whether it plays when shown. */
  private suspendNow(playing: boolean): void {
    const positionMs = this.currentTimeMs();
    // AVPlay takes no other call while it is preparing or seeking, `suspend` included.
    const busy = this.inflight.size > 0;
    this.interrupt('suspended');
    this.settleSeeks(true);
    this.clearSubtitle();
    const kept: Suspension = {positionMs, playing, from: this.current, released: false};
    this.suspension = kept;
    this.set('suspended');
    this.letGo(kept, busy);
  }

  /** AVPlay's own `suspend` where it allows one; otherwise the session is closed, to be opened again when shown. */
  private letGo(kept: Suspension, busy: boolean): void {
    const state = busy ? undefined : ask(() => this.api.getState());
    if (state === 'READY' || state === 'PLAYING' || state === 'PAUSED') {
      try {
        this.api.suspend();
        return;
      } catch {
        // Closed below: the decoder is let go either way.
      }
    }
    kept.released = true;
    this.release(busy);
  }

  /** The app is shown again: AVPlay comes back where it was, playing only if it should. */
  restore(): Promise<void> {
    this.hidden = false;
    return this.enqueue(async session => {
      const kept = this.suspension;
      if (!kept || this.hidden) return;
      try {
        if (!kept.released) {
          try {
            // AVPlay reopens the media at the kept position and resumes as it was (bPrepare false).
            this.api.restore(this.url, kept.positionMs, false);
          } catch {
            // Firmware without restore: the media is opened again by hand.
            kept.released = true;
          }
        }
        if (kept.released) {
          // Still this restore's to finish: not closed, stopped, failed or hidden again since it began.
          const ours = () => session === this.session && this.suspension === kept && this.failure === undefined && !this.hidden;
          this.release();
          await this.load(this.url, session);
          // Prepared just as something else happened: it is handled below, and nothing more is asked of AVPlay.
          if (!ours()) throw new TizenPlayerError('suspended');
          for (const [kind, index] of this.appliedTracks) if (!this.chosenTracks.has(kind)) this.chosenTracks.set(kind, index);
          // Freshly opened media starts at 0. A seek asked for meanwhile (`seekTo` moves the kept
          // position while suspended) is sought after the one under way, back to 0 included.
          let at = 0;
          while (ours() && !Object.is(kept.positionMs, at)) {
            const target = kept.positionMs;
            try {
              await this.seekNow(target);
            } catch (error) {
              if (isInterruption(error) || this.failure !== undefined) throw error;
              if (this.reportable(error, session)) this.refused(error, 'PLAYER_ERROR_SEEK_FAILED');
              break;
            }
            at = target;
          }
        } else {
          this.applyRect();
        }
      } catch (error) {
        if (session !== this.session || this.suspension !== kept || this.failure !== undefined) return;
        if (this.hidden) {
          // Hidden again while it was coming back: the decoder is let go and it stays suspended.
          kept.released = true;
          this.release(true);
          return;
        }
        if (kept.released) {
          this.release();
          this.fail(codeOf(error, 'PLAYER_ERROR_RESTORE_FAILED'));
          return;
        }
        // Only the picture area was refused: playback goes on.
        this.refused(error, 'PLAYER_ERROR_INVALID_PARAMETER');
      }
      if (session !== this.session || this.suspension !== kept || this.failure !== undefined) return;
      if (this.hidden) { this.letGo(kept, false); return; }
      try {
        const now = ask(() => this.api.getState());
        if (kept.playing && now !== 'PLAYING') this.api.play();
        else if (!kept.playing && now === 'PLAYING') this.api.pause();
      } catch (error) {
        this.refused(error, 'PLAYER_ERROR_INVALID_STATE');
      }
      // The state AVPlay is really in: a session that was only prepared comes back 'ready', where
      // tracks cannot be switched yet, rather than 'paused'.
      const now = ask(() => this.api.getState());
      const next: TizenPlayerState | undefined = now === 'PLAYING' ? 'playing'
        : now === 'PAUSED' ? (kept.from === 'ended' ? 'ended' : 'paused')
        : now === 'READY' ? 'ready' : undefined;
      this.suspension = undefined;
      if (!next) {
        this.release();
        this.fail('PLAYER_ERROR_RESTORE_FAILED');
        return;
      }
      this.lastTimeMs = kept.positionMs;
      this.set(next);
      if (this.subtitlesHidden !== undefined) {
        try { this.api.setSilentSubtitle?.(this.subtitlesHidden); } catch (error) { this.refused(error, 'PLAYER_ERROR_INVALID_STATE'); }
      }
      if (next !== 'ready') this.applyChosenTracks();
    });
  }
}

/** States in which no subtitle line is on screen. */
const NO_SUBTITLES: ReadonlySet<TizenPlayerState> = new Set(['closed', 'stopped', 'ended', 'error', 'suspended']);

/** Shows the subtitle text a player reports in `element`, each line for as long as the player says. */
export function showSubtitles(player: TizenPlayer, element: HTMLElement, timers: Timers = realTimers): () => void {
  let timer: unknown;
  const clear = () => { if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
  const stop = player.subscribe(event => {
    if (event.type === 'state' && NO_SUBTITLES.has(event.state)) { clear(); element.textContent = ''; return; }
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
