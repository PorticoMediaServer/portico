/**
 * The Tizen player where the page has no AVPlay: the `<video>` player (`video-player.ts`) fed by
 * the shared core's hls.js reader (`apps/tv-web/src/media/hls-js-source.ts`). Loaded only when
 * needed (`createTizenPlayer`), and type-checked only by the build: the reader reaches the Fire TV
 * bridge, whose platform modules only the build replaces.
 */
import {HlsJsSource} from '../../tv-web/src/media/hls-js-source';
import type {VideoPlayer} from '../../tv-web/src/sdk/w3cmedia';
import {MediaElementPlayer, type StreamSource} from './video-player';

function hlsSource(element: HTMLVideoElement, url: string, failed: (error: Readonly<{message?: string}>) => void): StreamSource {
  const source = new HlsJsSource({element} as unknown as VideoPlayer, url, failed);
  return {
    open: startSeconds => source.open(startSeconds),
    close: () => source.close(),
    audio: () => source.audio(),
    audioIndex: () => source.audioIndex(),
    selectAudio: (index, current) => source.selectAudio(index, {current, sourceCurrent: current, willMutate: () => {}}).done,
  };
}

export class VideoElementPlayer extends MediaElementPlayer {
  constructor(container: HTMLElement = document.body) {
    super(document.createElement('video'), container, hlsSource);
  }
}
