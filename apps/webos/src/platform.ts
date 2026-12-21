/**
 * Portico on LG webOS TVs: the TV-web core's platform adapter for LG sets (webOS 6 and later,
 * Chromium 79 and newer). The core (`apps/tv-web`) runs the shared TV screens; this says only what
 * is LG's (`apps/tv-web/src/platform/adapter.ts` has the contract):
 *
 * - **Identity.** The platform word `webos`, "LG TV" when the set has no name of its own, and the
 *   LG noun in copy.
 * - **The remote.** LG's codes (Back 461, Play 415, Pause 19, Stop 413, Fast-forward 417, Rewind
 *   412, the colour keys 403-406) over the standard ones. The Magic Remote's pointer moves focus,
 *   kept from fighting the arrows (`magic-remote.ts`).
 * - **Leaving.** Back on Home's rail asks webOS to leave (`platformBack()`: on webOS 6 and later the
 *   system's own exit prompt), because the app receives Back itself (`disableBackHistoryAPI`).
 * - **What it plays.** LG's declared table (`webosDeclaredProfile`) names the set; the core then
 *   asks the browser's media source extensions and `canPlayType` what they decode, with the set's
 *   own HDR10 and Dolby Vision answer (`webos-host.ts`) standing in for the display query Chromium
 *   79-94 cannot answer. The table also lists the sound formats an LG set can hand on to a receiver
 *   (Dolby Digital, Dolby Digital Plus), but the core keeps only those the device facts say the
 *   set's sound output takes (`info.audio.passthrough`), and this adapter does not read the sound
 *   output yet: until it does, the document claims no passthrough and the server sends sound the
 *   set decodes itself. Titles play through hls.js and live channels through the Fire TV reader,
 *   the core's defaults.
 * - **Records.** The browser's `localStorage`, which webOS keeps per app across restarts and
 *   updates and removes with the app; memory only, and said so, when the set refuses it.
 * - **Signals.** Relaunch and visibility (`lifecycle.ts`), and a heap watch in place of the
 *   low-memory signal webOS does not give apps.
 */
import {webosDeclaredProfile} from '../../../packages/client-core/src/client-profile';
import {defineTvWebPlatform} from '../../tv-web/src/platform/adapter';
import {mergeKeymaps, standardKeymap, webosKeymap} from '../../tv-web/src/input/keymap';
import {browserStorage} from '../../tv-web/src/platform/storage';
import {subscribeLifecycle, subscribeMemoryPressure} from './lifecycle';
import {installMagicRemote} from './magic-remote';
import {exitApplication, readDeviceInfo} from './webos-host';

/** The standard keys (arrows, OK, a keyboard's) with LG's remote codes over them. */
export const webosRemoteKeymap = mergeKeymaps(standardKeymap, webosKeymap);

export default defineTvWebPlatform({
  platformId: 'webos',
  deviceKindName: 'LG TV',
  deviceNoun: 'device.noun.lgTV',
  keymap: webosRemoteKeymap,
  gamepad: false,
  pointer: true,
  playback: {streamReader: 'hls.js', liveStreamReader: 'portico'},
  storage: browserStorage(),
  start(): void {
    // Before the core's input starts, so the cursor rules decide first.
    installMagicRemote();
  },
  exitApp(): void {
    exitApplication();
  },
  getDeviceInfo: () => readDeviceInfo(),
  capabilityProfile(info) {
    const declared = webosDeclaredProfile({
      ...(info.osVersion ? {osVersion: info.osVersion} : {}),
      ...(info.model ? {model: info.model} : {}),
    });
    // The app is the TV-web core; the family, platform and model say it runs on an LG set.
    return {...declared, client: {...declared.client, app: 'portico-tv-web'}};
  },
  subscribeLifecycle: listener => subscribeLifecycle(listener),
  subscribeMemoryWarning: listener => subscribeMemoryPressure(listener),
});
