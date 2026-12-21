/**
 * The parts of Samsung's Tizen TV web APIs this app uses, typed, and read from the page without
 * assuming they exist.
 *
 * `tizen` is the Tizen web runtime's own object (always present on a set). `webapis` is Samsung's
 * product API, present only when the page loads `$WEBAPIS/webapis/webapis.js` (the packaging step
 * adds that script, `scripts/package-wgt.mjs`). Desktop Chromium has neither, so every reader here
 * answers `undefined` there and each caller keeps working without them.
 */

/** AVPlay's player states, as `getState()` names them. */
export type AvPlayState = 'NONE' | 'IDLE' | 'READY' | 'PLAYING' | 'PAUSED';

/** One stream inside the opened media, as `getTotalTrackInfo()` lists it. */
export type AvPlayTrackInfo = Readonly<{
  index: number;
  type: string;
  /** A JSON object as text: language, channels and codec for audio, language for text, size for video. */
  extra_info: string;
}>;

/** AVPlay's event listener (`setListener`). Every member is optional. */
export type AvPlayListener = {
  onbufferingstart?(): void;
  onbufferingprogress?(percent: number): void;
  onbufferingcomplete?(): void;
  oncurrentplaytime?(milliseconds: number): void;
  onstreamcompleted?(): void;
  onevent?(eventType: string, eventData: string): void;
  onerror?(eventType: string): void;
  /** Tizen 6.0 and later: the error with the set's own description. */
  onerrormsg?(eventType: string, message: string): void;
  /** `duration` is milliseconds, sent as text. */
  onsubtitlechange?(duration: string | number, text: string, type?: string, attributes?: unknown): void;
  ondrmevent?(drmEvent: string, drmData: unknown): void;
};

/** `webapis.avplay`: the set's own media pipeline, one player per app. */
export interface AvPlay {
  open(url: string): void;
  close(): void;
  prepareAsync(onSuccess?: () => void, onError?: (error: unknown) => void): void;
  play(): void;
  pause(): void;
  stop(): void;
  seekTo(milliseconds: number, onSuccess?: () => void, onError?: (error: unknown) => void): void;
  setSpeed(speed: number): void;
  setDisplayRect(x: number, y: number, width: number, height: number): void;
  setDisplayMethod?(method: string): void;
  getState(): AvPlayState;
  getCurrentTime(): number;
  getDuration(): number;
  getTotalTrackInfo(): readonly AvPlayTrackInfo[];
  getCurrentStreamInfo?(): readonly AvPlayTrackInfo[];
  setSelectTrack(type: 'AUDIO' | 'TEXT', index: number): void;
  setSilentSubtitle?(silent: boolean): void;
  setListener(listener: AvPlayListener): void;
  setStreamingProperty?(name: string, value: string): void;
  suspend(): void;
  restore(url: string, resumeTimeMs?: number, prepare?: boolean): void;
}

/** `webapis.productinfo`: what the set is. */
export type ProductInfo = Partial<{
  getModel(): string;
  getRealModel(): string;
  getModelCode(): string;
  getFirmware(): string;
  isUdPanelSupported(): boolean;
  is8KPanelSupported(): boolean;
}>;

/** `webapis.avinfo`: what the panel shows. */
export type AvInfo = Partial<{
  isHdrTvSupport(): boolean;
}>;

export type Webapis = Partial<{
  avplay: AvPlay;
  productinfo: ProductInfo;
  avinfo: AvInfo;
}>;

/** `tizen.tvinputdevice`: which remote keys reach the app. */
export type TvInputDevice = Partial<{
  getSupportedKeys(): readonly Readonly<{name: string; code: number}>[];
  registerKey(keyName: string): void;
  registerKeyBatch(keyNames: readonly string[], onSuccess?: () => void, onError?: (error: unknown) => void): void;
}>;

export type Tizen = Partial<{
  tvinputdevice: TvInputDevice;
  application: Partial<{getCurrentApplication(): Partial<{exit(): void; hide(): void}>}>;
  systeminfo: Partial<{
    getCapability(key: string): unknown;
    getTotalMemory(): number;
  }>;
}>;

type TizenWindow = {tizen?: Tizen; webapis?: Webapis};

const host = (): TizenWindow => globalThis as unknown as TizenWindow;

/** The Tizen runtime object, or undefined outside a Samsung set. */
export function tizenApi(): Tizen | undefined {
  const value = host().tizen;
  return value && typeof value === 'object' ? value : undefined;
}

/** Samsung's product API, or undefined when the page has none (desktop, or the script is missing). */
export function webapisApi(): Webapis | undefined {
  const value = host().webapis;
  return value && typeof value === 'object' ? value : undefined;
}

/** The set's AVPlay, when it has one. */
export function avplayApi(): AvPlay | undefined {
  const value = webapisApi()?.avplay;
  return value && typeof value.open === 'function' ? value : undefined;
}

/** Calls `read`, answering undefined when the platform throws or answers nothing usable. */
export function ask<T>(read: () => T): T | undefined {
  try {
    const value = read();
    return value === null || value === undefined ? undefined : value;
  } catch {
    return undefined;
  }
}
