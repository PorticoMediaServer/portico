/**
 * `@amazon-devices/react-native-w3cmedia` on a browser's own media APIs, so the Fire TV player
 * engine (`apps/vega/src/bridge/playback.ts`, written to the engine contract) runs unchanged:
 *
 * - `VideoPlayer` is one `<video>` element. The engine never moves it; it hands it a surface
 *   (`setSurfaceHandle`), which here is the element of a mounted `KeplerVideoSurfaceView`. Without
 *   a surface the element waits, still playing, in a hidden holder (a media element taken out of
 *   the document is paused by the browser).
 * - `MediaSource`, `decodingInfo`: the browser's media source extensions and media capabilities.
 *   A media source given as `srcObject` is attached by an object URL, which every TV browser
 *   supports (Chromium takes a media source as `srcObject` only in recent versions).
 * - `KeplerMediaControlHandler`: the playing video's transport keys. The engine gives its handler
 *   with `setMediaControlFocus`; the remote dispatcher hands it Play, Pause, Fast-forward and the
 *   rest (`dispatchTransportKey`).
 */
import React, {useLayoutEffect, useRef} from 'react';
import * as Web from 'react-native-web';

const BrowserMediaSource: typeof MediaSource | undefined = (globalThis as {MediaSource?: typeof MediaSource; WebKitMediaSource?: typeof MediaSource}).MediaSource
  ?? (globalThis as {WebKitMediaSource?: typeof MediaSource}).WebKitMediaSource;

/** The browser's `MediaSource`; constructing it where there is none fails as the SDK's would. */
const MissingMediaSource = function MissingMediaSource() {
  throw new Error('Media source extensions are not available.');
} as unknown as typeof MediaSource;
export const MediaSource: typeof globalThis.MediaSource = BrowserMediaSource ?? MissingMediaSource;
export type MediaSource = globalThis.MediaSource;
export type SourceBuffer = globalThis.SourceBuffer;

export type DecodingConfiguration = Parameters<MediaCapabilities['decodingInfo']>[0];
export type DecodingInfo = {supported: boolean; smooth: boolean; powerEfficient: boolean};

/** Media capabilities' answer, or media source extensions' type check where the API is absent. */
export async function decodingInfo(configuration: DecodingConfiguration): Promise<DecodingInfo> {
  const capabilities = (globalThis.navigator as {mediaCapabilities?: MediaCapabilities} | undefined)?.mediaCapabilities;
  if (typeof capabilities?.decodingInfo === 'function') {
    try {
      const info = await capabilities.decodingInfo(configuration);
      return {supported: info.supported, smooth: info.smooth, powerEfficient: info.powerEfficient};
    } catch {
      // An unknown configuration on an older engine: fall through to the type check.
    }
  }
  const types = [configuration.video?.contentType, configuration.audio?.contentType].filter((type): type is string => !!type);
  const supported = types.length > 0 && !!BrowserMediaSource && types.every(type => BrowserMediaSource.isTypeSupported(type));
  return {supported, smooth: supported, powerEfficient: supported};
}

type Time = {seconds?: number; nanoseconds?: number} | number;

/** The transport keys of the playing video. Every handler answers; the engine's override them. */
export class KeplerMediaControlHandler {
  handlePlay(): Promise<void> { return Promise.resolve(); }
  handlePause(): Promise<void> { return Promise.resolve(); }
  handleTogglePlayPause(): Promise<void> { return Promise.resolve(); }
  handleStop(): Promise<void> { return Promise.resolve(); }
  handleStartOver(): Promise<void> { return Promise.resolve(); }
  handleFastForward(): Promise<void> { return Promise.resolve(); }
  handleRewind(): Promise<void> { return Promise.resolve(); }
  handleSeek(_position: Time): Promise<void> { return Promise.resolve(); }
  handleSkipForward(_delta: Time): Promise<void> { return Promise.resolve(); }
  handleSkipBackward(_delta: Time): Promise<void> { return Promise.resolve(); }
  handleNext(): Promise<void> { return Promise.resolve(); }
  handlePrevious(): Promise<void> { return Promise.resolve(); }
  handleSetPlaybackSpeed(): Promise<void> { return Promise.resolve(); }
  handleSetAudioVolume(): Promise<void> { return Promise.resolve(); }
  handleSetAudioTrack(): Promise<void> { return Promise.resolve(); }
  handleEnableTextTrack(): Promise<void> { return Promise.resolve(); }
  handleDisableTextTrack(): Promise<void> { return Promise.resolve(); }
}

let focused: {player: VideoPlayer; handler: KeplerMediaControlHandler} | undefined;

export type TransportKey = 'play' | 'pause' | 'playPause' | 'stop' | 'fastForward' | 'rewind' | 'next' | 'previous';

/** Hands a media key to the playing video. Answers whether a video took it. */
export function dispatchTransportKey(key: TransportKey): boolean {
  const handler = focused?.handler;
  if (!handler) return false;
  const run: Record<TransportKey, () => Promise<void>> = {
    play: () => handler.handlePlay(),
    pause: () => handler.handlePause(),
    playPause: () => handler.handleTogglePlayPause(),
    stop: () => handler.handleStop(),
    fastForward: () => handler.handleFastForward(),
    rewind: () => handler.handleRewind(),
    next: () => handler.handleNext(),
    previous: () => handler.handlePrevious(),
  };
  void run[key]().catch(() => {});
  return true;
}

/** Where a surface's video is drawn: the element of a mounted `KeplerVideoSurfaceView`. */
const surfaces = new Map<string, HTMLElement>();
let surfaceCount = 0;

let holder: HTMLElement | undefined;
function parking(): HTMLElement {
  if (holder?.isConnected) return holder;
  holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  holder.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
  document.body.appendChild(holder);
  return holder;
}

/** One `<video>` element with the SDK player's surface and lifecycle calls. */
export class VideoPlayer {
  readonly element: HTMLVideoElement;
  private objectUrl: string | undefined;
  private source: unknown = null;
  private surface: string | null = null;

  constructor() {
    const element = document.createElement('video');
    element.setAttribute('playsinline', '');
    element.setAttribute('data-testid', 'tv-web-video');
    element.disablePictureInPicture = true;
    element.preload = 'auto';
    element.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;background:#000';
    this.element = element;
  }

  initialize(): Promise<void> {
    parking().appendChild(this.element);
    return Promise.resolve();
  }

  deinitialize(): Promise<void> {
    if (focused?.player === this) focused = undefined;
    this.srcObject = null;
    this.element.remove();
    return Promise.resolve();
  }

  setSurfaceHandle(handle: string): void {
    const container = surfaces.get(handle);
    if (!container) throw new Error('The surface is gone.');
    this.surface = handle;
    container.appendChild(this.element);
  }

  clearSurfaceHandle(handle: string): void {
    if (this.surface !== handle) return;
    this.surface = null;
    if (this.element.isConnected) parking().appendChild(this.element);
  }

  setMediaControlFocus(_component: unknown, handler: KeplerMediaControlHandler): Promise<void> {
    focused = {player: this, handler};
    return Promise.resolve();
  }

  get srcObject(): unknown {
    return this.source;
  }

  set srcObject(value: unknown) {
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
    this.source = value;
    if (value && BrowserMediaSource && value instanceof BrowserMediaSource) {
      this.objectUrl = URL.createObjectURL(value);
      this.element.src = this.objectUrl;
    } else if (value) {
      // Whatever the Fire TV reader hands over (a stream, a source); the element refuses what it cannot play.
      (this.element as unknown as {srcObject: unknown}).srcObject = value;
    } else {
      this.element.removeAttribute('src');
      this.element.srcObject = null;
      try { this.element.load(); } catch { /* nothing was loaded */ }
    }
  }

  get src(): string { return this.element.src; }
  set src(value: string) { this.element.src = value; }
  get currentTime(): number { return this.element.currentTime; }
  set currentTime(value: number) { this.element.currentTime = value; }
  get paused(): boolean { return this.element.paused; }
  get ended(): boolean { return this.element.ended; }
  get seeking(): boolean { return this.element.seeking; }
  get duration(): number { return this.element.duration; }
  get readyState(): number { return this.element.readyState; }
  get buffered(): TimeRanges { return this.element.buffered; }
  get error(): MediaError | null { return this.element.error; }
  get videoWidth(): number { return this.element.videoWidth; }
  get videoHeight(): number { return this.element.videoHeight; }
  get autoplay(): boolean { return this.element.autoplay; }
  set autoplay(value: boolean) { this.element.autoplay = value; }
  get volume(): number { return this.element.volume; }
  set volume(value: number) { this.element.volume = value; }
  get muted(): boolean { return this.element.muted; }
  set muted(value: boolean) { this.element.muted = value; }
  get playbackRate(): number { return this.element.playbackRate; }
  set playbackRate(value: number) { this.element.playbackRate = value; }

  play(): Promise<void> { return this.element.play(); }
  pause(): void { this.element.pause(); }

  getVideoPlaybackQuality(): VideoPlaybackQuality | undefined {
    return typeof this.element.getVideoPlaybackQuality === 'function' ? this.element.getVideoPlaybackQuality() : undefined;
  }

  addEventListener(type: string, listener: EventListener): void { this.element.addEventListener(type, listener); }
  removeEventListener(type: string, listener: EventListener): void { this.element.removeEventListener(type, listener); }
}

type SurfaceProps = Web.ViewProps & {onSurfaceViewCreated?: (handle: string) => void; onSurfaceViewDestroyed?: (handle: string) => void};

/** Where a video is drawn: an element the engine's player is moved into while it is mounted. */
export function KeplerVideoSurfaceView({onSurfaceViewCreated, onSurfaceViewDestroyed, style, ...props}: SurfaceProps): React.ReactElement {
  const host = useRef<HTMLElement | null>(null);
  const callbacks = useRef({onSurfaceViewCreated, onSurfaceViewDestroyed});
  callbacks.current = {onSurfaceViewCreated, onSurfaceViewDestroyed};
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const handle = `tv-web-surface-${++surfaceCount}`;
    surfaces.set(handle, element);
    callbacks.current.onSurfaceViewCreated?.(handle);
    return () => {
      callbacks.current.onSurfaceViewDestroyed?.(handle);
      surfaces.delete(handle);
    };
  }, []);
  return <Web.View {...props} style={[{overflow: 'hidden'}, style]} ref={host as never}/>;
}
