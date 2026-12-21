/**
 * The debugging build of the Samsung app (`npm run build:debug`, written to `debug/dist`): the
 * release adapter, plus `globalThis.porticoPlayer` for opening a title in AVPlay directly from the
 * set's web inspector or the browser tests. The release build never imports this file, and the
 * packaging step refuses a release package that carries the hook (`DEBUG_HOOK`, `scripts/wgt.mjs`).
 */
import {defineTvWebPlatform} from '../../../tv-web/src/platform/adapter';
import {activeAvPlayPlayer, createTizenPlayer, showSubtitles} from '../../src/avplay';
import {readDeviceInfo} from '../../src/device';
import release from '../../src/platform';

/** What the debugging build puts on `globalThis.porticoPlayer`. */
export const debugPlayer = Object.freeze({create: createTizenPlayer, active: activeAvPlayPlayer, device: readDeviceInfo, subtitles: showSubtitles});

export default defineTvWebPlatform({
  ...release,
  start(): void | Promise<void> {
    (globalThis as {porticoPlayer?: unknown}).porticoPlayer = debugPlayer;
    return release.start?.();
  },
});
