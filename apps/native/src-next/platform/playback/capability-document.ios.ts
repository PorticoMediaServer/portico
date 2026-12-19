import {appleProfile, capabilityDocumentProblem, withViewerSettings, type AppleNativeFacts, type CapabilityDocument, type CapabilityOverrides, type EngineCapabilities} from '../../../../../packages/client-core/src/client-profile';
import {appleAudioDecodeFor, appleSubtitleRendering} from './audio-decode.ios';
import type {NativeFacts} from './device-profile';

export type {CapabilityDocument};
export type CapabilityDocumentInput = Readonly<{
  overrides?: CapabilityOverrides;
  native: NativeFacts | null;
  appVersion: string;
  device: Readonly<{television: boolean; pad: boolean; osVersion?: string}>;
}>;

/** AVPlayer is the only Apple video engine and supports in-player audio selection on direct files and HLS. */
export function nativeEngineCapabilities(document: CapabilityDocument, facts?: unknown): EngineCapabilities {
  const native = document.engines.native;
  const raw = facts && typeof facts === 'object' ? facts as {model?: string; hardwareDecode?: {hevc?: boolean}; audio?: {hlsFmp4Mp3?: boolean}} : undefined;
  const model = raw?.model ?? '';
  const legacyChip = /^AppleTV5,/.test(model) || raw?.hardwareDecode?.hevc === false;
  const preA11Phone = /^iPhone[89],/.test(model);
  // C-5: add H.264 maxLevel (42 on Apple TV HD / non-HEVC, 51 otherwise) and pre-A11 4K30 ceiling.
  const video = native.video?.map(entry => {
    if (entry.codec === 'h264') {
      const limits = preA11Phone ? [{maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60}, {maxWidth: 3840, maxHeight: 2160, maxFrameRate: 30}] : entry.limits;
      return {...entry, maxLevel: legacyChip ? 42 : 51, ...(limits ? {limits} : {})};
    }
    if (entry.codec === 'hevc' && preA11Phone) {
      return {...entry, limits: [{maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60}, {maxWidth: 3840, maxHeight: 2160, maxFrameRate: 30}]};
    }
    return entry;
  });
  // C-6: only declare MP3 in fMP4 HLS when probed as playable by AVURLAsset.
  const allowFmp4Mp3 = !raw || raw.audio?.hlsFmp4Mp3 === true;
  const transports = native.transports?.map(t => t.transport === 'hls_fmp4' && !allowFmp4Mp3 && t.audio
    ? {...t, audio: t.audio.filter(codec => codec !== 'mp3')}
    : t);
  return {...native, ...(video ? {video} : {}), ...(transports ? {transports} : {}), subtitleRendering: appleSubtitleRendering(facts), embeddedAudioSwitching: true};
}

export function deviceCapabilityDocument(input: CapabilityDocumentInput): CapabilityDocument {
  const shared = appleProfile({television: input.device.television, phone: !input.device.pad,
    osVersion: input.native?.osVersion ?? input.device.osVersion, model: input.native?.model, appVersion: input.appVersion}, input.native as AppleNativeFacts | null);
  const settings = {engine: 'native' as const, overrides: input.overrides ?? {}};
  // C-2: when iOS spatial audio is active (AirPods / iPhone speakers), allow 5.1 surround conversion
  // rather than clamping to 2ch stereo, unless the viewer explicitly requested forceStereo.
  const audioOutput = shared.audioOutput?.spatial === true && (shared.audioOutput.maxChannels ?? 2) < 6 && input.overrides?.forceStereo !== true
    ? {...shared.audioOutput, maxChannels: 6}
    : shared.audioOutput;
  const document = withViewerSettings({...shared,
    ...(audioOutput ? {audioOutput} : {}),
    client: {...shared.client, ...(input.appVersion ? {appVersion: input.appVersion} : {})},
    engines: {native: nativeEngineCapabilities(shared, input.native)},
    audioDecode: [...appleAudioDecodeFor(input.native)].map(value => ({...value, containers: [...value.containers], sampleRates: value.sampleRates ? [...value.sampleRates] : undefined})),
  }, settings);
  return capabilityDocumentProblem(document) ? withViewerSettings(shared, settings) : document;
}

export function probedDevice(document: CapabilityDocument): Readonly<{audioPassthrough: boolean; hdr: boolean}> {
  const native = document.engines.native;
  const hdr = (ranges: readonly string[] | undefined) => !!ranges?.some(range => range !== 'sdr');
  return {audioPassthrough: !!native.audioPassthrough?.length,
    hdr: hdr(document.display?.dynamicRanges) || !!native.video?.some(value => hdr(value.dynamicRanges))};
}
