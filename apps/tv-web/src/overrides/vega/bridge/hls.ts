/**
 * The stream reader the shared playback engine (`apps/vega/src/bridge/playback.ts`) constructs as
 * `HlsSource`. A television browser has two: Portico's patched hls.js (`media/hls-js-source.ts`)
 * and the Fire TV app's own reader (`apps/vega/src/bridge/hls.ts`). The platform adapter chooses one
 * for titles and one for live channels (`playback.streamReader`, `playback.liveStreamReader`);
 * everything else this module exports is the Fire TV reader's, unchanged.
 */
import {HlsSource as PorticoReader} from '../../../../../vega/src/bridge/hls';
import {HlsJsSource} from '../../../media/hls-js-source';
import {platform} from '../../../platform/active';
import type {TvWebStreamReader} from '../../../platform/adapter';

export * from '../../../../../vega/src/bridge/hls';

/** Which reader plays a title (no `originMs`) or a live channel (with one). */
export function streamReaderFor(live: boolean): TvWebStreamReader {
  return live ? platform.playback.liveStreamReader ?? 'portico' : platform.playback.streamReader;
}

type ReaderArgs = ConstructorParameters<typeof PorticoReader>;

/** Constructed exactly as the Fire TV reader is; answers with the reader the platform chose. */
export const HlsSource = new Proxy(PorticoReader, {
  construct(target, args: ReaderArgs) {
    const [player, url, failed, originMs, now] = args;
    if (streamReaderFor(originMs !== undefined) === 'hls.js') return new HlsJsSource(player as never, url, failed, originMs, now) as unknown as object;
    return new target(...args);
  },
}) as typeof PorticoReader;
export type HlsSource = PorticoReader;
