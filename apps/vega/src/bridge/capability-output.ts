import {decodingInfo} from '@amazon-devices/react-native-w3cmedia';
import type {CapabilityDocument, ClientAudioCodec, DynamicRange} from '../../../../packages/client-core/src/client-profile';

/** Yields one macrotask turn so Kepler's JSReactThread watchdog services heartbeats between native queries. */
export function yieldProbeSlice(ms = 0): Promise<void> {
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
type OutputProbeOptions = Readonly<{yieldSlice?: () => Promise<void>}>;

/** Keep the device's exact output answers on the document; never turn codec support into an
 * invented HDMI route, bit-perfect output, or Atmos support. Exported for controlled SDK tests. */
export async function probeVegaOutputs(
  document: CapabilityDocument,
  ask: OutputProbe = configuration => decodingInfo(configuration as Parameters<typeof decodingInfo>[0]),
  options: OutputProbeOptions = {},
): Promise<CapabilityDocument> {
  const native = document.engines.native;
  const yieldSlice = options.yieldSlice ?? yieldProbeSlice;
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
        if (await supported({type: 'media-source', video: {...question, contentType: `video/mp4; codecs="dvh1.${String(profile).padStart(2, '0')}.07"`}})) profiles.push(profile);
      }
      if (profiles.length) dynamicRanges.push('dolby_vision');
    }
    video.push({...codec, dynamicRanges, dolbyVisionProfiles: profiles});
  }
  // The SDK uses `samplerate` (lowercase) and a string channel count. Test the channel/rate
  // combination together: a stereo hi-res answer must not raise a surround format's ceiling.
  const types: Record<string, string> = {aac: 'mp4a.40.2', mp3: 'mp4a.69', ac3: 'ac-3', eac3: 'ec-3', flac: 'fLaC', opus: 'Opus', vorbis: 'vorbis', alac: 'alac', pcm: 'lpcm'};
  const audio: ClientAudioCodec[] = [];
  for (const codec of native.audio ?? []) {
    const contentType = codec.codec === 'vorbis' ? 'audio/webm; codecs="vorbis"' : `audio/mp4; codecs="${types[codec.codec]}"`;
    const query = (channels: number, samplerate: number) => supported({type: 'media-source', audio: {contentType, channels: String(channels), samplerate, bitrate: codec.codec === 'flac' || codec.codec === 'pcm' ? 8_000_000 : 768_000, spatialRendering: false}});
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
  // Keep `display.dynamicRanges` at the declared SDR floor (`['sdr']`). On Vega OS SDK 0.24,
  // `w3cmedia.decodingInfo` only queries `KeplerMediaDescriptor` (hardware video decoder support)
  // and does NOT inspect HDMI display EDID / HDR output modes. Promoting decoder-only HDR10/HLG
  // answers onto `display.dynamicRanges` tells the server an SDR stick/TV can display raw
  // bt2100-pq HDR10, skipping server-side HDR->SDR tone mapping and freezing `kepler_viddec_hw_h265`.
  // Viewers with HDR displays explicitly opt in via Settings (`withDeclaredOutputs(..., {hdr: true})`).
  const displayRanges = document.display?.dynamicRanges?.length ? [...document.display.dynamicRanges] : ['sdr' as const];
  // The player accepts Dolby through the SDK; its answer does not distinguish decode from
  // passthrough. Declare playable audio, without asserting an unobserved receiver route.
  return {...document, display: {...document.display, dynamicRanges: displayRanges}, audioOutput: {maxChannels: Math.max(2, ...audio.map(codec => codec.maxChannels ?? 2))}, engines: {native: {...native, video, audio, audioPassthrough: []}}};
}
