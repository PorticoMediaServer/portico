/**
 * The television browser behind the shared capability probe (`probeWebProfile`). Each question
 * has a safe "no": an engine that cannot be asked is described as one that cannot, and the server
 * converts for it.
 *
 * The TV-web player always feeds `<video>` through media source extensions, so the browser's own
 * HLS playback is never used (`nativeHlsPolicy: 'never'`) even where `canPlayType` says "maybe".
 */
import type {DecodingAnswer, WebProbeEnvironment} from '../../../../packages/client-core/src/client-profile';

function outputChannels(): number | undefined {
  try {
    const Context = window.AudioContext ?? (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
    if (!Context) return undefined;
    const context = new Context();
    const channels = context.destination.maxChannelCount;
    void context.close().catch(() => {});
    return Number.isSafeInteger(channels) && channels > 0 ? channels : undefined;
  } catch {
    return undefined;
  }
}

export function tvWebProbeEnvironment(): WebProbeEnvironment {
  const element = document.createElement('video');
  const Source = typeof MediaSource === 'undefined' ? undefined : MediaSource;
  const capabilities = (navigator as Navigator & {mediaCapabilities?: MediaCapabilities}).mediaCapabilities;
  const ratio = globalThis.devicePixelRatio || 1;
  const answer = (value: MediaCapabilitiesDecodingInfo): DecodingAnswer => ({supported: value.supported, smooth: value.smooth, powerEfficient: value.powerEfficient});
  return {
    canPlayType: type => { try { return element.canPlayType(type); } catch { return ''; } },
    mediaSourceSupports: Source ? type => { try { return Source.isTypeSupported(type); } catch { return false; } } : null,
    decodingInfo: capabilities?.decodingInfo
      ? async (question, type = 'media-source') => answer(await capabilities.decodingInfo({type, video: question as VideoConfiguration}))
      : undefined,
    audioDecodingInfo: capabilities?.decodingInfo
      ? async (question, type = 'media-source') => answer(await capabilities.decodingInfo({type, audio: question as AudioConfiguration}))
      : undefined,
    nativeHlsPolicy: 'never',
    matchMedia: query => { try { return matchMedia(query).matches; } catch { return false; } },
    screen: {width: Math.round(screen.width * ratio), height: Math.round(screen.height * ratio)},
    audioOutputChannels: outputChannels(),
    embeddedAudioTracks: false,
    tonemapsHdr: false,
  };
}

/** Whether the browser's media source takes MPEG-TS itself (some television engines do). */
export function mediaSourceTakesTs(): boolean {
  try {
    return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp2t; codecs="avc1.42E01E,mp4a.40.2"');
  } catch {
    return false;
  }
}
