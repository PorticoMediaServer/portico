/**
 * The generic TV-web adapter: the core in any desktop Chromium, for development and the browser
 * tests. It is the reference a family's adapter (`apps/webos`, `apps/tizen`, `apps/xbox`) follows,
 * and it deliberately claims nothing a desktop browser cannot back up: a web browser's declared
 * capability table, stereo SDR output, and no way to close itself.
 *
 * It answers every family's remote codes at once (LG's Back 461, Samsung's 10009, Xbox's
 * controller codes and a keyboard), so one desktop build can be driven as any of them.
 */
import {webDeclaredProfile} from '../../../../packages/client-core/src/client-profile';
import {mergeKeymaps, standardKeymap, tizenKeymap, webosKeymap, xboxKeymap} from '../input/keymap';
import {standardGamepadButtons} from '../input/gamepad';
import {defineTvWebPlatform, type TvWebDeviceInfo, type TvWebStreamReader} from './adapter';
import {chromiumVersion} from './user-agent';

/** Sent on the window when the app asks to close: a desktop page cannot close itself. */
export const EXIT_REQUEST_EVENT = 'portico-tv-exit';

/** `?streamReader=portico` plays titles through the Fire TV reader instead of hls.js (development). */
function requestedReader(): TvWebStreamReader {
  const asked = new URLSearchParams(globalThis.location?.search ?? '').get('streamReader');
  return asked === 'portico' ? 'portico' : 'hls.js';
}

export default defineTvWebPlatform({
  platformId: 'tv-web',
  deviceKindName: 'TV',
  deviceNoun: 'device.noun.tv',
  keymap: mergeKeymaps(standardKeymap, webosKeymap, tizenKeymap, xboxKeymap),
  gamepad: {buttons: standardGamepadButtons},
  pointer: false,
  playback: {streamReader: requestedReader(), liveStreamReader: 'portico'},
  exitApp(): void {
    const root = document.documentElement;
    root.dataset.tvExitRequests = String(Number(root.dataset.tvExitRequests ?? '0') + 1);
    window.dispatchEvent(new CustomEvent(EXIT_REQUEST_EVENT));
  },
  getDeviceInfo(): Promise<TvWebDeviceInfo> {
    const ratio = globalThis.devicePixelRatio || 1;
    return Promise.resolve({
      chromium: chromiumVersion(),
      display: {width: Math.round(screen.width * ratio), height: Math.round(screen.height * ratio)},
      audio: {maxChannels: 2},
    });
  },
  capabilityProfile(info) {
    return webDeclaredProfile({family: 'tv-web', form: 'tv', platform: 'tv-web', os: 'web', app: 'portico-tv-web',
      ...(info.chromium ? {platformVersion: String(info.chromium)} : {}), engine: 'hls.js'});
  },
});
