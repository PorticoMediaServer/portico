/**
 * Portico on Samsung Tizen televisions: the platform adapter the shared TV-web core builds with
 * (`node apps/tv-web/scripts/build-platform.mjs apps/tizen`). The contract is
 * `apps/tv-web/src/platform/adapter.ts`; what is Samsung's:
 *
 * - **Keys** (`keys.ts`): Samsung's codes (Back 10009, the media keys, colours, Tools), registered
 *   with the set at start; Exit and the on-screen keyboard's Done and Cancel.
 * - **Closing** through the Tizen application API.
 * - **Device facts** (`device.ts`): model, Tizen version, panel size and HDR, memory; the declared
 *   AVPlay capability table held to them.
 * - **Background and foreground**: the page's visibility, which Tizen raises when the app is hidden
 *   or shown (and when a pre-launched app is first opened). An AVPlay session (`avplay.ts`) gives up
 *   the set's decoder while hidden and takes it back where it was.
 *
 * Outside a Samsung set (desktop Chromium) every platform call is skipped, so the same build runs
 * in the browser tests.
 */
import {defineTvWebPlatform, type TvWebLifecycleState} from '../../tv-web/src/platform/adapter';
import genericAdapter from '../../tv-web/src/platform/default-adapter';
import {activeAvPlayPlayer, createTizenPlayer, showSubtitles} from './avplay';
import {readDeviceInfo, tizenCapabilityProfile} from './device';
import {installPlatformKeys, registerRemoteKeys, tizenRemoteKeymap} from './keys';
import {ask, tizenApi} from './tizen-api';

/** Follows the page's visibility; the AVPlay session, if any, is suspended first and restored first. */
export function subscribeVisibility(listener: (state: TvWebLifecycleState) => void, page: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> = document): () => void {
  const changed = () => {
    const player = activeAvPlayPlayer();
    if (page.visibilityState === 'hidden') {
      player?.suspend();
      listener('background');
    } else {
      if (player) void player.restore();
      listener('active');
    }
  };
  page.addEventListener('visibilitychange', changed);
  return () => page.removeEventListener('visibilitychange', changed);
}

/** Closes the app through Tizen; outside a set, the core's development exit signal. */
export function exitTizenApp(): void {
  activeAvPlayPlayer()?.close();
  const application = ask(() => tizenApi()?.application?.getCurrentApplication?.());
  if (application && typeof application.exit === 'function') {
    try {
      application.exit();
      return;
    } catch {
      // Fall through: the page cannot close itself, so the request is at least visible.
    }
  }
  genericAdapter.exitApp();
}

export default defineTvWebPlatform({
  platformId: 'tizen',
  deviceKindName: 'Samsung TV',
  deviceNoun: 'device.noun.samsungTV',
  keymap: tizenRemoteKeymap,
  pointer: false,
  // The core's readers feed `<video>` through media source extensions; AVPlay plays only through
  // `createTizenPlayer` until the core lets an adapter supply the player (README, "AVPlay").
  playback: {streamReader: 'hls.js', liveStreamReader: 'portico'},
  start(): void {
    registerRemoteKeys(tizenApi()?.tvinputdevice);
    installPlatformKeys(window, exitTizenApp);
    // `?debugplayer` lets a debugging session (the set's web inspector, or the browser tests)
    // open a title in AVPlay directly and show its subtitles over the page.
    if (new URLSearchParams(globalThis.location?.search ?? '').has('debugplayer')) {
      (globalThis as {porticoPlayer?: unknown}).porticoPlayer = {create: createTizenPlayer, active: activeAvPlayPlayer, device: readDeviceInfo, subtitles: showSubtitles};
    }
  },
  exitApp: exitTizenApp,
  getDeviceInfo: () => Promise.resolve(readDeviceInfo()),
  capabilityProfile: tizenCapabilityProfile,
  subscribeLifecycle: listener => subscribeVisibility(listener),
});
