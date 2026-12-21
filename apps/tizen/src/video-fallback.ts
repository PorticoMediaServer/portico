/**
 * The Tizen player where the page has no AVPlay (desktop Chromium, the browser tests): a `<video>`
 * element fed by the shared core's hls.js reader (`apps/tv-web/src/media/hls-js-source.ts`), with
 * the same commands and events as the AVPlay player (`avplay.ts`). Loaded only when needed.
 */
import {HlsJsSource} from '../../tv-web/src/media/hls-js-source';
import type {VideoPlayer} from '../../tv-web/src/sdk/w3cmedia';
import {PLAYBACK_SPEEDS, TizenPlayerError, type OpenOptions, type Rect, type TizenPlayer, type TizenPlayerEvent, type TizenPlayerState, type TizenTrack} from './avplay';

export class VideoElementPlayer implements TizenPlayer {
  readonly engine = 'video' as const;
  private readonly element: HTMLVideoElement;
  private source: HlsJsSource | undefined;
  private current: TizenPlayerState = 'closed';
  private url = '';
  private resumePlaying = false;
  private readonly listeners = new Set<(event: TizenPlayerEvent) => void>();

  constructor(private readonly container: HTMLElement = document.body) {
    const element = document.createElement('video');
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
    this.element = element;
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
    this.close();
    this.url = url;
    this.set('opening');
    if (!this.element.isConnected) this.container.appendChild(this.element);
    if (options.rect) this.setDisplayRect(options.rect);
    const source = new HlsJsSource({element: this.element} as unknown as VideoPlayer, url, error => this.failed(error.message || 'PLAYER_ERROR_CONNECTION_FAILED'));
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
    if (!['ready', 'playing', 'paused', 'ended'].includes(this.current)) return;
    this.element.pause();
    this.detach();
    this.set('stopped');
  }

  private detach(): void {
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
    if (!['ready', 'playing', 'paused', 'ended'].includes(this.current)) return Promise.resolve(false);
    const element = this.element;
    return new Promise(resolve => {
      const done = (landed: boolean) => { element.removeEventListener('seeked', seeked); element.removeEventListener('emptied', gone); resolve(landed); };
      const seeked = () => done(true);
      const gone = () => done(false);
      element.addEventListener('seeked', seeked);
      element.addEventListener('emptied', gone);
      element.currentTime = Math.max(0, ms) / 1000;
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
    source.selectAudio(index, {current: () => this.source === source, sourceCurrent: () => this.source === source, willMutate: () => {}}).done
      .catch(() => this.emit({type: 'error', code: 'PLAYER_ERROR_INVALID_PARAMETER', fatal: false}));
  }

  setSubtitlesVisible(_visible: boolean): void {}

  suspend(): void {
    if (!['ready', 'playing', 'paused', 'ended'].includes(this.current)) return;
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
