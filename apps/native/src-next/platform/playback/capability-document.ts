import {limitPassthroughFormats, type PassthroughFormats} from './passthrough-formats';
import {androidProfile, appleProfile, capabilityDocumentProblem, withViewerSettings, type AndroidNativeFacts, type AppleNativeFacts, type CapabilityDocument, type CapabilityOverrides, type EngineCapabilities as DocumentEngine} from '../../../../../packages/client-core/src/client-profile';
import type {SubtitleRendering} from '../../../../../packages/client-core/src/subtitles';
import {androidAudioDecodeFor, appleAudioDecode} from './audio-decode';
import type {NativeFacts} from './device-profile';

export type {CapabilityDocument};

/** How much software video decoding an Android device can keep up with. */
type SoftwareDeviceClass = 'light' | 'standard' | 'strong';
type Limit = Readonly<{maxWidth: number; maxHeight: number; maxFrameRate: number}>;

const GiB = 1024 ** 3;
const hd60: Limit = {maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60};
const hd30: Limit = {maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30};
const uhd30: Limit = {maxWidth: 4096, maxHeight: 2304, maxFrameRate: 30};
const heavySoftware: Record<SoftwareDeviceClass, Limit | null> = {light: null, standard: hd30, strong: uhd30};
const lightSoftware: Record<SoftwareDeviceClass, Limit> = {light: hd30, standard: hd60, strong: hd60};
const heavyCodecs = new Set(['hevc', 'vp9', 'av1']);

function softwareDeviceClass(facts: AndroidNativeFacts | null): SoftwareDeviceClass {
  const memory = facts?.memoryBytes, cores = facts?.processorCount;
  if (!memory || !Number.isFinite(memory) || memory <= 0) return 'light';
  if (memory <= 2.5 * GiB || (!!cores && cores <= 2)) return 'light';
  if (memory > 5 * GiB && (!cores || cores >= 6)) return 'strong';
  return 'standard';
}

function softwareLimit(codec: string, tier: SoftwareDeviceClass): Limit | null {
  if (heavyCodecs.has(codec)) return heavySoftware[tier];
  if (codec === 'h264') return tier === 'strong' ? uhd30 : tier === 'standard' ? hd60 : hd30;
  return lightSoftware[tier];
}

/** Native Media3 subtitle rendering baseline: text plus embedded bitmap subtitles (PGS/VobSub/DVB). */
const androidBaseSubtitleRendering: readonly SubtitleRendering[] = Object.freeze(['text', 'pgs', 'vobsub', 'dvb']);
const validSubtitleKinds = new Set<SubtitleRendering>(['text', 'ass', 'pgs', 'vobsub', 'dvb']);

function androidSubtitleRendering(facts: AndroidNativeFacts | null): SubtitleRendering[] {
  const kinds = new Set<SubtitleRendering>(androidBaseSubtitleRendering);
  if (facts?.libassAvailable === true) kinds.add('ass');
  if (Array.isArray(facts?.subtitleRendering)) {
    for (const kind of facts.subtitleRendering) {
      if (kind === 'ass' && facts.libassAvailable === false) continue;
      if (validSubtitleKinds.has(kind)) kinds.add(kind);
    }
  }
  return [...kinds];
}

/**
 * The device's capability document (`PUT /v1/me/devices/current/capabilities`): the one
 * description of what this device can play on its native engine (Media3 on Android, AVPlayer on
 * Apple), with the viewer's overrides, screen and audio output.
 *
 * - Android Media3 draws plain text via Portico's cue overlay, native bitmap subtitles (`pgs`,
 *   `vobsub`, `dvb`) via Media3's bundled parsers (gated server-side to Direct Play MKV/TS),
 *   and styled ASS/SSA (`ass`) dynamically when native `libass` is loaded.
 * - It switches between embedded audio tracks inside direct-played original files (verified by
 *   audio-ordinal and stream metadata on Android Media3, with server re-plan fallback on mismatch)
 *   as well as named tracks of a stream.
 * - Android: unprobed video codecs fall back conservatively to 1080p30 (never 4K60), `hdr10plus`
 *   requires both display and codec support, and a codec with only a software decoder is held to
 *   what software keeps up with on this class of device, or left out where it does not keep up.
 */
export function nativeEngineCapabilities(document: CapabilityDocument, android?: Readonly<{facts: AndroidNativeFacts | null}>): DocumentEngine {
  const base = document.engines.native;
  let video = base.video ?? [];
  let transports = base.transports ?? [];
  if (android) {
    const probedByCodec = new Map((android.facts?.decoders ?? []).map(d => [d.codec, d]));
    const displayHasHdr10Plus = (document.display?.dynamicRanges ?? []).includes('hdr10plus');
    const codecHasHdr10Plus = (android.facts?.decoders ?? []).some(d => (d.hdr ?? []).includes('hdr10plus'));
    const allowHdr10Plus = displayHasHdr10Plus && codecHasHdr10Plus;
    video = video.map(v => {
      const probed = probedByCodec.get(v.codec);
      // Never default unprobed Media3 codecs (or missing VideoCapabilities fields) to 4K60 or unbounded:
      // reflect verified VideoCapabilities, falling back conservatively to 1080p30 when probe fails.
      const maxWidth = probed
        ? (typeof v.maxWidth === 'number' && v.maxWidth > 0 ? v.maxWidth : 1920)
        : Math.min(v.maxWidth ?? 1920, 1920);
      const maxHeight = probed
        ? (typeof v.maxHeight === 'number' && v.maxHeight > 0 ? v.maxHeight : 1080)
        : Math.min(v.maxHeight ?? 1080, 1080);
      const maxFrameRate = probed
        ? (typeof v.maxFrameRate === 'number' && v.maxFrameRate > 0 ? v.maxFrameRate : 30)
        : Math.min(v.maxFrameRate ?? 30, 30);
      const dynamicRanges = v.dynamicRanges
        ? (allowHdr10Plus ? v.dynamicRanges : v.dynamicRanges.filter(r => r !== 'hdr10plus'))
        : undefined;
      return {
        ...v,
        maxWidth,
        maxHeight,
        maxFrameRate,
        ...(dynamicRanges ? {dynamicRanges} : {}),
      };
    });
  }
  const software = new Set((android?.facts?.decoders ?? []).filter(d => d.hardware === false).map(d => d.codec));
  if (android && software.size) {
    const tier = softwareDeviceClass(android.facts);
    video = video.flatMap(v => {
      if (!software.has(v.codec)) return [v];
      const limit = softwareLimit(v.codec, tier);
      if (!limit) return [];
      // The software estimate replaces the decoder's own operating points.
      const narrowed = {...v};
      delete narrowed.limits;
      return [{...narrowed, maxWidth: Math.min(v.maxWidth ?? limit.maxWidth, limit.maxWidth), maxHeight: Math.min(v.maxHeight ?? limit.maxHeight, limit.maxHeight), maxFrameRate: Math.min(v.maxFrameRate ?? limit.maxFrameRate, limit.maxFrameRate), evidence: 'declared' as const}];
    });
    const names = new Set(video.map(v => v.codec));
    transports = transports.map(t => (t.video ? {...t, video: t.video.filter(name => names.has(name))} : t));
  }
  const subtitleRendering: SubtitleRendering[] = android ? androidSubtitleRendering(android.facts) : ['text'];
  return {...base, video, transports, subtitleRendering, embeddedAudioSwitching: true};
}

export type CapabilityDocumentInput = Readonly<{
  /** The viewer's overrides (force stereo, no passthrough, no HDR). Absent: none. */
  overrides?: CapabilityOverrides;
  /** `PorticoCapabilities.facts()`, or null when it could not be asked. */
  native: NativeFacts | null;
  appVersion: string;
  /** What kind of device this is. `family` is set on Android (and absent on Apple). */
  device: Readonly<{television: boolean; pad: boolean; family?: 'android' | 'androidtv' | 'firetv'; osVersion?: string}>;
}>;

export function deviceCapabilityDocument(input: CapabilityDocumentInput & {passthroughFormats?: PassthroughFormats}): CapabilityDocument {
  const document = baseDeviceCapabilityDocument(input);
  return input.passthroughFormats ? limitPassthroughFormats(document, input.passthroughFormats) : document;
}

function baseDeviceCapabilityDocument(input: CapabilityDocumentInput): CapabilityDocument {
  const device = input.device;
  const osVersion = input.native?.osVersion ?? device.osVersion;
  const apple = !device.family;
  const shared = apple
    ? appleProfile({television: device.television, phone: !device.pad, osVersion, model: input.native?.model, appVersion: input.appVersion}, input.native as AppleNativeFacts | null)
    : androidProfile({family: device.family, television: device.television, tablet: device.pad, osVersion, model: input.native?.model}, input.native as AndroidNativeFacts | null);
  const native = nativeEngineCapabilities(shared, apple ? undefined : {facts: input.native as AndroidNativeFacts | null});
  const display = !apple && shared.display?.dynamicRanges?.includes('hdr10plus') && !native.video?.some(v => v.dynamicRanges?.includes('hdr10plus'))
    ? {...shared.display, dynamicRanges: shared.display.dynamicRanges.filter(r => r !== 'hdr10plus')}
    : shared.display;
  const settings = {engine: 'automatic' as const, overrides: input.overrides ?? {}};
  const base: CapabilityDocument = {
    ...shared,
    ...(display ? {display} : {}),
    client: {...shared.client, ...(input.appVersion ? {appVersion: input.appVersion} : {})},
    engines: {native},
    audioDecode: (apple ? appleAudioDecode : androidAudioDecodeFor(input.native as AndroidNativeFacts | null)).map(({sampleRates, ...d}) => ({...d, containers: [...d.containers], ...(sampleRates ? {sampleRates: [...sampleRates]} : {})})),
  };
  const document = withViewerSettings(base, settings);
  return capabilityDocumentProblem(document) ? withViewerSettings(shared, settings) : document;
}

/** What Settings needs to know of the document: whether there is a receiver to pass sound through
 * to, and whether this device shows or decodes HDR at all. */
export function probedDevice(document: CapabilityDocument): Readonly<{audioPassthrough: boolean; hdr: boolean}> {
  const native = document.engines.native;
  const hdr = (ranges: readonly string[] | undefined) => !!ranges?.some(r => r !== 'sdr');
  return {
    audioPassthrough: !!native.audioPassthrough?.length,
    hdr: hdr(document.display?.dynamicRanges) || !!native.video?.some(v => hdr(v.dynamicRanges)),
  };
}
