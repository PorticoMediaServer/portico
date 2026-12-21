/**
 * The Tizen player's `<video>` form, for a page without AVPlay (desktop Chromium, the browser
 * tests): the same commands and events as the AVPlay player (`avplay.ts`), over a stream source
 * that feeds the element. The source is passed in (`video-fallback.ts` gives the shared core's
 * hls.js reader), so the player is tested with a stand-in element and source.
 */
import {mediaAddressProblem, PLAYBACK_SPEEDS, TizenPlayerError, type OpenOptions, type Rect, type TizenPlayer, type TizenPlayerEvent, type TizenPlayerState, type TizenTrack} from './avplay';

/** What feeds the element a stream. */
export interface StreamSource {
  /** Settles once the element can play from `startSeconds`. */
  open(startSeconds: number): Promise<void>;
  close(): void;
  audio(): readonly Readonly<{language?: string}>[];
  /** The audio being played, or -1 while a switch is under way. */
  audioIndex(): number;
  /** Settles once the stream plays the chosen audio; `current` says whether the choice still stands. */
  selectAudio(index: number, current: () => boolean): Promise<void>;
}

export type StreamSourceFactory = (element: HTMLVideoElement, url: string, failed: (error: Readonly<{message?: string}>) => void) => StreamSource;

const OPEN_STATES: readonly TizenPlayerState[] = ['ready', 'playing', 'paused', 'ended'];

export class MediaElementPlayer implements TizenPlayer {
  readonly engine = 'video' as const;
  private source: StreamSource | undefined;
  private current: TizenPlayerState = 'closed';
  private url = '';
  private resumePlaying = false;
  /** Settles the seek under way: false when a later seek, a stop or a close takes its place. */
  private seekDone: ((landed: boolean) => void) | undefined;
  private readonly listeners = new Set<(event: TizenPlayerEvent) => void>();

  constructor(private readonly element: HTMLVideoElement, private readonly container: HTMLElement, private readonly createSource: StreamSourceFactory) {
    element.setAttribute('playsinline', '');
    element.setAttribute('data-testid', 'tizen-video');
    element.preload = 'auto';
    element.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;background:#000';
    const on = (type: string, run: () => void) => element.addEventListener(type, () => { if (this.current !== 'closed') run(); });
    on('timeupdate', () => this.emit({type: 'time', ms: this.currentTimeMs()}));
    on('waiting', () => this.emit({type: 'buffering', phase: 'start'}));
    on('playing', () => { this.emit({type: 'buffering', phase: 'complete'}); this.set('playing'); });
    on('pause', () => { if (this.current === 'playing') this.set('paused'); });
    on('ended', () => { this.set('ended'); this.emit({type: 'ended'}); });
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

  private failed(code: string): void {
    this.set('error');
    this.emit({type: 'error', code, fatal: true});
  }

  async open(url: string, options: OpenOptions = {}): Promise<void> {
    const problem = mediaAddressProblem(url);
    if (problem) throw new TizenPlayerError('PLAYER_ERROR_INVALID_URI', `Only http and https media are played (${problem}).`);
    this.close();
    this.url = url;
    this.set('opening');
    if (!this.element.isConnected) this.container.appendChild(this.element);
    if (options.rect) this.setDisplayRect(options.rect);
    const source = this.createSource(this.element, url, error => this.failed(error.message || 'PLAYER_ERROR_CONNECTION_FAILED'));
    this.source = source;
    await source.open(Math.max(0, options.startMs ?? 0) / 1000);
    if (this.source !== source) throw new TizenPlayerError('closed');
    if (this.current === 'error') throw new TizenPlayerError('PLAYER_ERROR_CONNECTION_FAILED');
    this.set('ready');
  }

  play(): void {
    if (this.current === 'suspended') { this.resumePlaying = true; return; }
    if (this.current === 'stopped') {
      void this.open(this.url).then(() => this.play(), () => {});
      return;
    }
    if (!['ready', 'paused', 'ended'].includes(this.current)) return;
    this.element.play().catch((error: unknown) => this.emit({type: 'error', code: (error as Error)?.name || 'PLAYER_ERROR_INVALID_STATE', fatal: false}));
  }

  pause(): void {
    if (this.current === 'suspended') { this.resumePlaying = false; return; }
    this.element.pause();
  }

  stop(): void {
    // Stopped while hidden too: showing the app again then plays nothing.
    if (!this.is('suspended', ...OPEN_STATES)) return;
    this.element.pause();
    this.detach();
    this.set('stopped');
  }

  private is(...states: TizenPlayerState[]): boolean {
    return states.includes(this.current);
  }

  private detach(): void {
    this.seekDone?.(false);
    this.source?.close();
    this.source = undefined;
    this.element.removeAttribute('src');
    try { this.element.load(); } catch { /* nothing was loaded */ }
  }

  close(): void {
    if (this.current === 'closed') return;
    this.element.pause();
    this.detach();
    this.element.remove();
    this.set('closed');
  }

  seekTo(ms: number): Promise<boolean> {
    if (!this.is(...OPEN_STATES)) return Promise.resolve(false);
    const element = this.element;
    const target = Math.max(0, ms) / 1000;
    // A seek still under way is taken over by this one: its caller hears false.
    this.seekDone?.(false);
    // Without media, or already there, the element fires no `seeked` to wait for.
    if (element.readyState === 0 || Math.abs((Number(element.currentTime) || 0) - target) < 0.0005) {
      if (element.currentTime !== target) element.currentTime = target;
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const done = (landed: boolean) => {
        if (this.seekDone !== done) return;
        this.seekDone = undefined;
        element.removeEventListener('seeked', seeked);
        element.removeEventListener('emptied', gone);
        resolve(landed);
      };
      const seeked = () => done(true);
      const gone = () => done(false);
      this.seekDone = done;
      element.addEventListener('seeked', seeked);
      element.addEventListener('emptied', gone);
      element.currentTime = target;
    });
  }

  setSpeed(speed: number): void {
    if (!PLAYBACK_SPEEDS.includes(speed)) throw new RangeError(`Playback speed ${speed} is not one AVPlay offers.`);
    // A media element cannot play backwards.
    if (speed < 0) { this.emit({type: 'error', code: 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT', fatal: false}); return; }
    this.element.playbackRate = speed;
  }

  setDisplayRect(rect: Rect): void {
    Object.assign(this.element.style, {left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px`});
  }

  currentTimeMs(): number {
    return this.current === 'closed' ? 0 : Math.max(0, Math.round((Number(this.element.currentTime) || 0) * 1000));
  }

  durationMs(): number {
    const duration = this.element.duration;
    return this.current !== 'closed' && Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : 0;
  }

  tracks(): readonly TizenTrack[] {
    const source = this.source;
    if (!source) return [];
    const chosen = source.audioIndex();
    return source.audio().map((rendition, index) => Object.freeze({kind: 'audio' as const, index, ...(rendition.language ? {language: rendition.language} : {}), selected: index === chosen}));
  }

  selectTrack(kind: 'audio' | 'text', index: number): void {
    // The core draws subtitles from the server's cue document: a stream here carries none to choose.
    if (kind !== 'audio' || !this.source) return;
    const source = this.source;
    source.selectAudio(index, () => this.source === source)
      .catch(() => this.emit({type: 'error', code: 'PLAYER_ERROR_INVALID_PARAMETER', fatal: false}));
  }

  setSubtitlesVisible(_visible: boolean): void {}

  suspend(): void {
    if (!this.is(...OPEN_STATES)) return;
    this.resumePlaying = this.current === 'playing';
    this.element.pause();
    this.set('suspended');
  }

  async restore(): Promise<void> {
    if (this.current !== 'suspended') return;
    this.set(this.resumePlaying ? 'playing' : 'paused');
    if (this.resumePlaying) {
      await this.element.play().catch((error: unknown) => this.emit({type: 'error', code: (error as Error)?.name || 'PLAYER_ERROR_INVALID_STATE', fatal: false}));
    }
  }
}
