/**
 * Portico on Xbox: the TV-web core's platform adapter for Xbox One and Xbox Series consoles
 * (`apps/tv-web/src/platform/adapter.ts`). The app is the shared TV screens built by the core and
 * run in a WebView2 host (`packaging/uwp`), which is Microsoft Edge's Chromium engine on the
 * console.
 *
 * - **Input.** The controller is read through the Gamepad API (`gamepad.ts`), delivered as the
 *   platform's own keys. A host that keeps the engine's gamepad-as-keyboard mode sends the same
 *   controller as key codes 195-218 instead; the keymap below reads those with the same meaning,
 *   and the Gamepad API reader stops so no press arrives twice. A keyboard, and a media remote's
 *   arrows, OK, Back and media keys, work through the standard keymap.
 * - **Device facts.** The host's (`host.ts`) when it gives them, else what the browser can tell:
 *   the model from the user agent, the window's size, the engine's version.
 * - **Capabilities.** The declared Xbox table (`xboxDeclaredProfile`) gives identity; the core
 *   asks the engine's media source extensions which codecs and HDR formats it plays, and uses the
 *   host's HDR answer where the engine cannot say.
 * - **Leaving.** Back on Home's rail asks the host to close the app; without a host, the page asks
 *   the window to close, which a browser ignores for a page it did not open.
 *
 * TV-safe area: the host draws edge to edge (so video fills the television), and the shared TV
 * screens keep their content inside the safe margins they keep on Android TV and Fire TV.
 */
import {xboxDeclaredProfile} from '../../../packages/client-core/src/client-profile';
import {defineTvWebPlatform, type TvWebDeviceInfo} from '../../tv-web/src/platform/adapter';
import {mergeKeymaps, standardKeymap, xboxKeymap, type RemoteKey, type TvKeymap} from '../../tv-web/src/input/keymap';
import {chromiumVersion} from '../../tv-web/src/platform/user-agent';
import {installXboxGamepad} from './gamepad';
import {EXIT_MESSAGE, MEMORY_WARNING_MESSAGE, hostFacts, onHostMessage, postToHost} from './host';

/**
 * The controller as key events, with the meanings the Gamepad API reader gives the same buttons
 * (`xboxGamepadButtons`): X and View the menu, Y information, Menu play and pause.
 */
export const xboxControllerKeys: TvKeymap = Object.freeze({
  codes: Object.freeze({197: 'options', 198: 'info', 207: 'playPause', 208: 'options'} satisfies Record<number, RemoteKey>),
  keys: Object.freeze({GamepadX: 'options', GamepadY: 'info', GamepadMenu: 'playPause', GamepadView: 'options'} satisfies Record<string, RemoteKey>),
});

export const xboxAppKeymap: TvKeymap = mergeKeymaps(standardKeymap, xboxKeymap, xboxControllerKeys);

/** The console model a user agent names ("… Xbox; Xbox Series X) …"), if any. */
export function xboxModel(userAgent: string): string | undefined {
  const match = /\bXbox; (Xbox[^;)]*)/.exec(userAgent);
  return match ? match[1]!.trim() : undefined;
}

type BrowserScope = {navigator?: {userAgent?: string; deviceMemory?: number}; screen?: {width: number; height: number}; devicePixelRatio?: number};

/** The engine's own estimate of the device's memory (`navigator.deviceMemory`, in GiB), in bytes. */
function engineMemoryBytes(scope: BrowserScope): number | undefined {
  const gibibytes = scope.navigator?.deviceMemory;
  return typeof gibibytes === 'number' && Number.isFinite(gibibytes) && gibibytes > 0 ? Math.round(gibibytes * 1024 ** 3) : undefined;
}

/** What the console says about itself: the host's facts first, then the browser's. */
export function xboxDeviceInfo(scope: BrowserScope = globalThis): TvWebDeviceInfo {
  const facts = hostFacts(scope);
  const userAgent = scope.navigator?.userAgent ?? '';
  const ratio = scope.devicePixelRatio || 1;
  const width = facts.display?.width ?? (scope.screen ? Math.round(scope.screen.width * ratio) : undefined);
  const height = facts.display?.height ?? (scope.screen ? Math.round(scope.screen.height * ratio) : undefined);
  const shown = facts.display;
  // HDR is taken only as the host's word: it reads the HDMI mode. Without it, the core asks the engine.
  const hdr = shown && (shown.hdr10 !== undefined || shown.hlg !== undefined || shown.dolbyVision !== undefined)
    ? {hdr10: shown.hdr10 === true, hlg: shown.hlg === true, dolbyVision: shown.dolbyVision === true} : undefined;
  const model = facts.model ?? xboxModel(userAgent);
  const chromium = chromiumVersion(userAgent);
  const memoryBytes = facts.memoryBytes ?? engineMemoryBytes(scope);
  return {
    ...(model ? {model} : {}),
    ...(facts.osVersion ? {osVersion: facts.osVersion} : {}),
    ...(facts.deviceName ? {deviceName: facts.deviceName} : {}),
    ...(chromium ? {chromium} : {}),
    ...(width || height || hdr ? {display: {...(width ? {width} : {}), ...(height ? {height} : {}), ...(hdr ? {hdr} : {})}} : {}),
    ...(memoryBytes ? {memoryBytes} : {}),
  };
}

export default defineTvWebPlatform({
  platformId: 'xbox',
  deviceKindName: 'Xbox',
  deviceNoun: 'device.noun.xbox',
  keymap: xboxAppKeymap,
  // The controller is read by `gamepad.ts` through `subscribePlatformKeys`, not the core's generic
  // reader: it adds the one-controller rule, the stick's hysteresis, and letting go when the page
  // loses focus. Text fields keep their keys through the core's gate, as for every source.
  gamepad: false,
  pointer: false,
  playback: {streamReader: 'hls.js', liveStreamReader: 'portico'},
  start(): void {
    // Edge on Xbox drives a page with a pointer by default; a TV app takes the controller itself.
    // The engine reads this switch where it has one; elsewhere it is an ordinary property.
    const engine = navigator as Navigator & {gamepadInputEmulation?: string};
    if ('gamepadInputEmulation' in engine) engine.gamepadInputEmulation = 'gamepad';
  },
  exitApp(): void {
    if (postToHost(EXIT_MESSAGE)) return;
    window.close();
  },
  getDeviceInfo(): Promise<TvWebDeviceInfo> {
    return Promise.resolve(xboxDeviceInfo());
  },
  capabilityProfile(info) {
    return xboxDeclaredProfile({...(info.model ? {model: info.model} : {}), ...(info.osVersion ? {osVersion: info.osVersion} : {})});
  },
  subscribePlatformKeys(emit) {
    return installXboxGamepad(emit);
  },
  subscribeMemoryWarning(listener) {
    return onHostMessage(MEMORY_WARNING_MESSAGE, listener);
  },
});
