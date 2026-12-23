import type {PlaybackService, PlaybackSnapshot} from '@core/index.ts';
import type {AppLogRecorder} from '../app-log';
import type {ByteCache} from './audio/bytes.ts';
import type {EqualizerSettings} from './audio/equalizer.ts';
import type {BrowserAudioFacts} from './audio/output.ts';
import type {RenderEngine} from './web-playback.ts';
import type {VideoLike} from './web-media-player.ts';

type DecodeAudioRenderModule = typeof import('./DecodeAudioRender.ts');
let loaded: DecodeAudioRenderModule | undefined;
let loading: Promise<DecodeAudioRenderModule> | undefined;

function loadDecodeAudioRender(): Promise<DecodeAudioRenderModule> {
  if (loaded) return Promise.resolve(loaded);
  if (!loading) {
    loading = import('./DecodeAudioRender.ts').then(module => {
      loaded = module;
      return module;
    }, error => {
      loading = undefined;
      throw error;
    });
  }
  return loading;
}

/**
 * Keeps the WebAudio decode/resample/probe stack (~105 KB) out of the cold-boot
 * shell bundle until music playback actually engages client audio rendering.
 */
export function createLazyDecodeAudioRender(
  service: PlaybackService,
  mediaUrl: (path: string) => string,
  element: VideoLike,
  sameAlbum: (current: string | undefined, next: string) => boolean,
  audioCache: ByteCache,
  recordDiagnostic?: AppLogRecorder,
  unavailable?: () => void,
): RenderEngine {
  let inner: RenderEngine | undefined;
  let disposed = false;
  let latestSnapshot: PlaybackSnapshot | undefined;
  let latestEqualizer: EqualizerSettings | undefined;
  let started = false;
  let told = false;

  /** Said once: the element plays this song instead. */
  const giveUp = () => {
    if (disposed || told) return;
    told = true;
    unavailable?.();
  };

  const instantiate = (mod: DecodeAudioRenderModule) => {
    if (disposed || inner) return;
    inner = new mod.DecodeAudioRender(service, mediaUrl, element as HTMLVideoElement, sameAlbum, audioCache, recordDiagnostic);
    if (latestEqualizer) inner.applyEqualizer?.(latestEqualizer);
    if (latestSnapshot) inner.apply(latestSnapshot);
  };

  if (loaded) instantiate(loaded);

  return {
    apply(snapshot) {
      if (disposed) return;
      latestSnapshot = snapshot;
      if (inner) { inner.apply(snapshot); return; }
      if (started) return;
      started = true;
      // A chunk that is gone (the server was upgraded) and an audio device that will not open
      // both end here; neither may leave the song silent.
      void loadDecodeAudioRender().then(instantiate).catch(giveUp);
    },
    applyEqualizer(settings) {
      if (disposed) return;
      latestEqualizer = settings;
      inner?.applyEqualizer?.(settings);
    },
    transportPosition() {
      return inner ? inner.transportPosition() : latestSnapshot?.positionSeconds ?? 0;
    },
    audioFacts(): BrowserAudioFacts | undefined {
      return inner?.audioFacts?.();
    },
    dispose() {
      disposed = true;
      latestSnapshot = undefined;
      latestEqualizer = undefined;
      inner?.dispose();
      inner = undefined;
    },
  };
}
