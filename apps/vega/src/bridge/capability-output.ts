import {MediaSource, decodingInfo} from '@amazon-devices/react-native-w3cmedia';
import type {CapabilityDocument, ClientAudioCodec, DynamicRange} from '../../../../packages/client-core/src/client-profile';
import {probeVegaDisplay, type VegaDisplayProbeResult} from './display-hdr';

/** Yields one frame turn so Kepler's JSReactThread watchdog services heartbeats between native queries. */
export function yieldProbeSlice(ms = 16): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    (timer as {unref?: () => void}).unref?.();
  });
}

/** A hung device query is bounded, and completed queries leave no timeout behind. */
export async function boundedVegaProbe<T>(question: Promise<T>, ms = 1500): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([question.catch(() => null), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}

type OutputConfiguration = Omit<Parameters<typeof decodingInfo>[0], 'audio' | 'video'> & Partial<Pick<Parameters<typeof decodingInfo>[0], 'audio' | 'video'>>;
type OutputProbe = (configuration: OutputConfiguration) => Promise<Pick<Awaited<ReturnType<typeof decodingInfo>>, 'supported'>>;
export type OutputProbeOptions = Readonly<{
  yieldSlice?: () => Promise<void>;
  mediaSourceSupports?: (type: string) => boolean;
  displayProbe?: () => VegaDisplayProbeResult | null;
}>;

function defaultMediaSourceSupports(type: string): boolean {
  try { return MediaSource.isTypeSupported(type) === true; } catch { return false; }
}

function safeDisplayProbe(probe: () => VegaDisplayProbeResult | null): VegaDisplayProbeResult | null {
  try { return probe(); } catch { return null; }
}

/**
 * The document with the television's part of it: its size, and the HDR modes it shows of those
 * this device decodes, so an SDR-only decoder never claims HDR presentation. Asking the display
 * is one cheap call that touches no decoder, so it can be done while a title plays. A display that
 * does not answer (switching modes, unplugged) leaves what the document said.
 */
export function withDisplayFacts(document: CapabilityDocument, info: VegaDisplayProbeResult | null): CapabilityDocument {
  if (!info) return document;
  const decoded = new Set<DynamicRange>(document.engines.native.video?.flatMap(codec => codec.dynamicRanges ?? []));
  return {
    ...document,
    display: {
      ...document.display,
      ...(info.width ? {width: info.width} : {}),
      ...(info.height ? {height: info.height} : {}),
      dynamicRanges: ['sdr', ...info.dynamicRanges.filter((range, index, all) => range !== 'sdr' && all.indexOf(range) === index
        && decoded.has(range === 'hdr10plus' ? 'hdr10' : range))],
    },
  };
}

/**
 * Probes exact Vega decoder and display output facts without inventing HDMI audio routes,
 * passthrough, or Atmos support.
 *
 * - `w3cmedia.decodingInfo` on Vega OS SDK 0.24 queries `KeplerMediaDescriptor` (hardware decoder
 *   capabilities) and does NOT inspect HDMI display EDID or AVR speaker channels.
 * - Dolby Vision profiles require `MediaSource.isTypeSupported` confirmation (`dvh1`) so MSE
 *   never receives a container sample entry that `addSourceBuffer` rejects.
 * - Display HDR ranges and native display dimensions come from `@amazon-devices/kepler-graphics`
 *   (`IDisplayConfig#getSupportedHdrType`), intersected with probed decoder support and strictly
 *   wrapped with graceful fallback to `['sdr']` when unavailable or failing.
 * - `audioOutput.maxChannels` remains honest stereo (`2`) unless explicitly declared via Settings.
 */
export async function probeVegaOutputs(
  document: CapabilityDocument,
  ask: OutputProbe = configuration => decodingInfo(configuration as Parameters<typeof decodingInfo>[0]),
  options: OutputProbeOptions = {},
): Promise<CapabilityDocument> {
  const native = document.engines.native;
  const yieldSlice = options.yieldSlice ?? yieldProbeSlice;
  const supportsMediaSource = options.mediaSourceSupports ?? defaultMediaSourceSupports;
  const displayProbe = options.displayProbe ?? (() => probeVegaDisplay());
  const supported = async (configuration: OutputConfiguration) => {
    await yieldSlice();
    try { return (await boundedVegaProbe(ask(configuration)))?.supported === true; } catch { return false; }
  };
  // Query sequentially with macrotask yields instead of Promise.all bursts so native
  // MediaTransform decodingInfo calls never starve JSReactThread or trip the 300 lps log limiter.
  const video = [];
  for (const codec of native.video ?? []) {
    const contentType = ({hevc: 'video/mp4; codecs="hvc1.2.4.L153.B0"', av1: 'video/mp4; codecs="av01.0.12M.10.0.110.09.16.09.0"', vp9: 'video/webm; codecs="vp09.02.51.10"'} as Record<string, string>)[codec.codec];
    const dynamicRanges: DynamicRange[] = ['sdr'];
    const profiles: number[] = [];
    const question = {width: Math.min(codec.maxWidth ?? 1920, 3840), height: Math.min(codec.maxHeight ?? 1080, 2160), bitrate: 25_000_000, framerate: 30, hasAlphaChannel: false};
    if (contentType && codec.bitDepths?.includes(10)) {
      for (const [range, transferFunction] of [['hdr10', 'pq'], ['hlg', 'hlg']] as const) {
        if (await supported({type: 'media-source', video: {...question, contentType, transferFunction, colorGamut: 'rec2020'}})) dynamicRanges.push(range);
      }
    }
    if (codec.codec === 'hevc') {
      for (const profile of [5, 7, 8]) {
        const dvMime = `video/mp4; codecs="dvh1.${String(profile).padStart(2, '0')}.07"`;
        if (supportsMediaSource(dvMime) && await supported({type: 'media-source', video: {...question, contentType: dvMime}})) profiles.push(profile);
      }
      if (profiles.length) dynamicRanges.push('dolby_vision');
    }
    video.push({...codec, frameRateModes: codec.frameRateModes ?? ['constant', 'variable'], dynamicRanges, dolbyVisionProfiles: profiles});
  }
  // The SDK uses `samplerate` (lowercase) and a string channel count. Test the channel/rate
  // combination together: a stereo hi-res answer must not raise a surround format's ceiling.
  // Omit `alac` and `pcm` (`lpcm`) which never resolve in Vega SDK 2.3.2 `w3cmedia`.
  const types: Record<string, string> = {aac: 'mp4a.40.2', mp3: 'mp4a.69', ac3: 'ac-3', eac3: 'ec-3', flac: 'fLaC', opus: 'Opus', vorbis: 'vorbis'};
  const audio: ClientAudioCodec[] = [];
  for (const codec of native.audio ?? []) {
    const contentType = codec.codec === 'vorbis' ? 'audio/webm; codecs="vorbis"' : `audio/mp4; codecs="${types[codec.codec]}"`;
    const query = (channels: number, samplerate: number) => supported({type: 'media-source', audio: {contentType, channels: String(channels), samplerate, bitrate: codec.codec === 'flac' ? 8_000_000 : 768_000, spatialRendering: false}});
    let maxChannels = 2, maxSampleRate: number | undefined;
    let answered = false;
    for (const channels of [8, 6, 2]) { if (types[codec.codec] && await query(channels, 48000)) { maxChannels = channels; answered = true; break; } }
    for (const rate of [192000, 176400, 96000, 88200, 48000, 44100]) {
      if (!types[codec.codec]) break;
      if (rate === 48000 && answered) { maxSampleRate = 48000; break; }
      if (await query(maxChannels, rate)) { maxSampleRate = rate; break; }
    }
    const {objectAudio: _unverifiedObjects, ...plain} = codec;
    audio.push({...plain, maxChannels, ...(maxSampleRate ? {maxSampleRate} : {}), evidence: answered ? 'probed' as const : 'declared' as const});
  }
  // Only advertise `hls_ts` when MediaSource actually accepts `video/mp2t`.
  const supportsTs = supportsMediaSource('video/mp2t') || supportsMediaSource('video/mp2t; codecs="avc1.640028,mp4a.40.2"');
  const transports = (native.transports ?? []).filter(transport => transport.transport !== 'hls_ts' || supportsTs);

  // Decoder channel counts must not inflate `audioOutput.maxChannels`: Vega `decodingInfo` does
  // not inspect HDMI AVR channel capability. Keep stereo (`2`) until explicitly opted in.
  // The display itself stays at SDR when it does not answer (`display-hdr.ts`).
  return withDisplayFacts({
    ...document,
    display: {...document.display, dynamicRanges: ['sdr']},
    audioOutput: {maxChannels: 2},
    engines: {native: {...native, video, audio, audioPassthrough: [], transports}},
  }, safeDisplayProbe(displayProbe));
}
