/**
 * The contract between the shared TV-web core and one television family's app (`apps/webos`,
 * `apps/tizen`, `apps/xbox`). The core runs the shared TV screens (`apps/native/src-next`) in the
 * family's browser engine; an adapter says only what differs between families: what the device is
 * called, which keys its remote sends, how the app closes, what the device says about itself,
 * what it plays, and where its platform's own services are.
 *
 * Every member is plain data or a function over browser or platform APIs, so an adapter is one
 * small module with no React, and the core never names a family. The generic adapter
 * (`default-adapter.ts`) is the reference implementation; it runs in any desktop Chromium.
 */
import type {CapabilityDocument} from '../../../../packages/client-core/src/client-profile';
import type {MessageId} from '../../../../packages/i18n/src/index';
import type {GamepadOptions} from '../input/gamepad';
import type {RemoteKey, TvKeymap} from '../input/keymap';

export type TvWebPlatformId = 'webos' | 'tizen' | 'xbox' | 'tv-web';

/** What the device says about itself. Every field is optional: a family says what it can. */
export type TvWebDeviceInfo = Readonly<{
  /** The model ("OLED55C2"), never a marketing family alone. */
  model?: string;
  /** The platform's version ("6.3.0" on webOS, "6.5" on Tizen). */
  osVersion?: string;
  /** The name the owner gave the set ("Living Room"), when the platform exposes one. */
  deviceName?: string;
  /** The browser engine's major Chromium version, when known (from the user agent). */
  chromium?: number;
  /** The panel and what it shows. `hdr` claims are taken as the set's word, not probed. */
  display?: Readonly<{width?: number; height?: number; hdr?: Readonly<{hdr10?: boolean; hlg?: boolean; dolbyVision?: boolean}>}>;
  /** The sound output: channels, and the formats the set hands on to a receiver. */
  audio?: Readonly<{maxChannels?: number; passthrough?: readonly ('ac3' | 'eac3')[]}>;
  /** Total memory in bytes, when the platform says. */
  memoryBytes?: number;
}>;

/**
 * Which reader feeds the media element with the server's HLS:
 * - `hls.js`: Portico's patched hls.js (`third_party/hls.js`), the default for titles.
 * - `portico`: the Fire TV app's own HLS reader (`apps/vega/src/bridge/hls.ts`), which also follows
 *   a live channel's clock across programme changes; the default for live channels.
 */
export type TvWebStreamReader = 'hls.js' | 'portico';

export type TvWebPlaybackOptions = Readonly<{
  /** The reader for titles (films, episodes, music, audiobooks). */
  streamReader: TvWebStreamReader;
  /** The reader for live channels. Defaults to `portico`. */
  liveStreamReader?: TvWebStreamReader;
}>;

/** A key-value store that survives restarts and app updates and is removed with the app. */
export type TvWebStorage = Readonly<{
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** False when only memory is available (the platform refused storage): nothing outlives the app. */
  readonly persistent: boolean;
}>;

export type TvWebLifecycleState = 'active' | 'background';
export type TvWebMediaCommand = 'play' | 'pause' | 'playPause' | 'stop' | 'fastForward' | 'rewind' | 'next' | 'previous';

export interface TvWebPlatformAdapter {
  /** The platform word servers and Portico Accounts record for this device. */
  readonly platformId: TvWebPlatformId;
  /** What to call the device when it has no name of its own ("LG TV"). A product name; not translated. */
  readonly deviceKindName: string;
  /** The device noun in copy ("this LG TV"), from `packages/i18n`. */
  readonly deviceNoun: MessageId;
  /** The family's remote: key codes to keys (`input/keymap.ts` has each family's). */
  readonly keymap: TvKeymap;
  /** A game controller through the Gamepad API (Xbox); off when absent or false. */
  readonly gamepad?: GamepadOptions | false;
  /** A pointing remote (LG's Magic Remote): the control under the pointer takes focus. */
  readonly pointer?: boolean;
  readonly playback: TvWebPlaybackOptions;
  /** A store other than the browser's `localStorage` (with its memory fallback). */
  readonly storage?: TvWebStorage;

  /** Once, before the first screen: register keys (Tizen), read device facts, and so on. */
  start?(): void | Promise<void>;
  /** Close the app (Back on Home with nothing to close, or the app's own Exit). */
  exitApp(): void;
  /** What the device says about itself. Called once and kept; may take a moment. */
  getDeviceInfo(): Promise<TvWebDeviceInfo>;
  /**
   * The family's declared capability document (`packages/client-core` `webosDeclaredProfile`,
   * `tizenDeclaredProfile`, …) for this device. The core keeps the screen and sound outputs it
   * declares, narrows its engine to what the TV-web player does (HLS through media source
   * extensions), and replaces its codecs with what the browser's decoders answer when they answer.
   */
  capabilityProfile(info: TvWebDeviceInfo): CapabilityDocument;
  /** Keys a platform delivers outside key events (a vendor key API). `emit` takes down/up pairs. */
  subscribePlatformKeys?(emit: (key: RemoteKey, phase: 'down' | 'up') => void): () => void;
  /** System media commands outside the remote's keys (voice, a system media overlay). */
  subscribeSystemMedia?(command: (command: TvWebMediaCommand) => void): () => void;
  /** Foreground and background, when the platform's own signal is better than page visibility. */
  subscribeLifecycle?(listener: (state: TvWebLifecycleState) => void): () => void;
  /** The platform warns that memory is low: the core drops what it can rebuild. */
  subscribeMemoryWarning?(listener: () => void): () => void;
}

/** Declares an adapter with its type checked where it is written. */
export function defineTvWebPlatform<T extends TvWebPlatformAdapter>(adapter: T): T {
  return Object.freeze(adapter);
}

const PLATFORM_IDS: ReadonlySet<string> = new Set(['webos', 'tizen', 'xbox', 'tv-web']);

/** Why an adapter cannot run, or undefined when it can: checked once at start, before any screen. */
export function adapterProblem(adapter: Partial<TvWebPlatformAdapter> | null | undefined): string | undefined {
  if (!adapter || typeof adapter !== 'object') return 'no platform adapter';
  if (!adapter.platformId || !PLATFORM_IDS.has(adapter.platformId)) return `unknown platform id ${String(adapter.platformId)}`;
  if (typeof adapter.deviceKindName !== 'string' || !adapter.deviceKindName.trim()) return 'deviceKindName is required';
  if (typeof adapter.deviceNoun !== 'string' || !adapter.deviceNoun.startsWith('device.noun.')) return 'deviceNoun must be a device.noun.* message';
  if (!adapter.keymap || typeof adapter.keymap.codes !== 'object') return 'keymap is required';
  if (!adapter.playback || !['hls.js', 'portico'].includes(adapter.playback.streamReader)) return 'playback.streamReader must be hls.js or portico';
  if (adapter.playback.liveStreamReader !== undefined && !['hls.js', 'portico'].includes(adapter.playback.liveStreamReader)) return 'playback.liveStreamReader must be hls.js or portico';
  for (const name of ['exitApp', 'getDeviceInfo', 'capabilityProfile'] as const) {
    if (typeof adapter[name] !== 'function') return `${name} is required`;
  }
  return undefined;
}
