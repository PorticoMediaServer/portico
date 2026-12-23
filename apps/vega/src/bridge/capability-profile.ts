import {capabilityDocumentProblem, vegaDeclaredProfile, withViewerSettings, type CapabilityDocument, type CapabilityOverrides, type ClientVideoCodec, type DynamicRange, type EngineCapabilities} from '../../../../packages/client-core/src/client-profile';
import type {AudioDecodeCapability} from '../../../../packages/client-core/src/playback-v1/audio-render';

// Pure output declarations; loading a profile must not start the retired native UI's stores.
// `undefined` preserves native display detection (`@amazon-devices/kepler-graphics`); explicit
// `true`/`false` reflects the viewer's Settings override (`tvHdr` / `tvSurround`).
export type DeclaredOutputs = Readonly<{hdr?: boolean; surround?: boolean}>;
const noDeclaredOutputs: DeclaredOutputs = Object.freeze({});

/**
 * The most the app's HLS reader can keep playing, whatever the decoder says it takes. The reader
 * holds the stream in 128 MiB (`hls.ts`): the segment being played, one behind it that the
 * element has not let go of and the next one arriving. At this rate three segments of six seconds
 * come to about 107 MiB, which leaves room for the peaks an average hides. A title above it is
 * converted by the server, instead of stopping every few seconds here.
 */
export const VEGA_MAX_BITRATE_BPS = 50_000_000;

/** What `PorticoCapabilities.facts()` answers on Vega. */
export type VegaFacts = Readonly<{model?: string; osVersion?: string; deviceName?: string; appVersion?: string}>;

/**
 * What the app's own audio engine decodes (spec §3 `audioDecode`, §18.1). Music and audiobooks
 * play through the media element here, not through an engine of the app's that decodes samples,
 * so nothing is declared: the server plans listening as ordinary playback.
 */
export const vegaAudioDecode: readonly AudioDecodeCapability[] = Object.freeze([]);

const HDR_VIDEO_CODECS = new Set(['hevc', 'av1', 'vp9']);
const VEGA_FRAME_RATE_MODES: readonly ('constant' | 'variable')[] = ['constant', 'variable'];
export const VEGA_FALLBACK_OS_VERSION = 'vega';

/** Normalizes a Vega OS/build version string, falling back cleanly rather than emitting `""`. */
export function normalizeVegaOsVersion(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return String(raw);
  if (typeof raw !== 'string') return VEGA_FALLBACK_OS_VERSION;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || trimmed.toLowerCase() === 'unknown') return VEGA_FALLBACK_OS_VERSION;
  return trimmed;
}

function normalizeVegaVideoCodec(codec: ClientVideoCodec): ClientVideoCodec {
  const frameRateModes = codec.frameRateModes?.length ? codec.frameRateModes : [...VEGA_FRAME_RATE_MODES];
  if (codec.codec === 'h264' && codec.bitDepths?.includes(10)) {
    const hasProbedTenBitLimit = codec.evidence === 'probed'
      && !!codec.limits?.some(limit => limit.bitDepths?.includes(10));
    if (!hasProbedTenBitLimit) {
      const eightBit = codec.bitDepths.filter(depth => depth !== 10);
      return {...codec, bitDepths: eightBit.length ? eightBit : [8], frameRateModes};
    }
  }
  return {...codec, frameRateModes};
}

/**
 * Conservative unprobed Vega fallback floor: 1080p60 8-bit SDR H.264/HEVC over fMP4 HLS with
 * stereo audio and no unprobed passthrough or `hls_ts`. Safe for 1080p Fire TV Stick HD during
 * first-ever cold boot before the deferred probe or `/data` cache populates exact device limits.
 */
function vegaFallbackEngine(table: EngineCapabilities): EngineCapabilities {
  const video: ClientVideoCodec[] = [
    {
      codec: 'h264',
      profiles: ['baseline', 'main', 'high'],
      chromaSubsampling: ['4:2:0'],
      bitDepths: [8],
      maxLevel: 42,
      maxWidth: 1920,
      maxHeight: 1080,
      maxFrameRate: 60,
      frameRateModes: [...VEGA_FRAME_RATE_MODES],
      dynamicRanges: ['sdr'],
      evidence: 'declared',
    },
    {
      codec: 'hevc',
      profiles: ['main'],
      chromaSubsampling: ['4:2:0'],
      bitDepths: [8],
      maxLevel: 123,
      maxWidth: 1920,
      maxHeight: 1080,
      maxFrameRate: 60,
      frameRateModes: [...VEGA_FRAME_RATE_MODES],
      dynamicRanges: ['sdr'],
      evidence: 'declared',
    },
  ];
  return {
    name: table.name ?? 'w3cmedia',
    evidence: 'declared',
    video,
    audio: [
      {codec: 'aac', maxChannels: 2, evidence: 'declared'},
      {codec: 'mp3', maxChannels: 2, evidence: 'declared'},
    ],
    audioPassthrough: [],
    transports: [
      {transport: 'hls_fmp4', containers: ['fmp4'], video: ['h264', 'hevc'], audio: ['aac', 'mp3']},
    ],
    subtitleRendering: ['text'],
    toneMapsHdr: false,
    embeddedAudioSwitching: false,
  };
}

/**
 * The device's capability document: the one description of what this device plays, which the
 * server plans every title from. It has one player engine, the platform's media element
 * (`engines.native`); there is no mpv here, so there is no second profile and the Player setting
 * is always Automatic.
 *
 * Where it comes from:
 *
 * - Until the device has been probed (or hydrated from Vega's `/data` capability cache), a
 *   conservative 1080p60 8-bit SDR floor stands so a 1080p stick never over-claims 4K on boot.
 * - `probed` is what this very device answered when asked (`capability-probe.ts`): which codecs
 *   its hardware decoders take, at what size, in which containers.
 *
 * And what is true of this app's player whatever the device answers, stated on top:
 *
 * - **Subtitles: plain text only.** The app draws the server's cue document and nothing else, so
 *   the server burns styled (ASS) and image (PGS, VobSub, DVB) subtitles into the picture for this
 *   device. With "Styled subtitles" off, a styled track arrives as its plain words instead.
 * - **It does not switch between the audio tracks inside an original file.** The app switches
 *   between the named tracks of a stream, and asks the server for the title again for anything else.
 * - **Decoder vs. output honesty.** `w3cmedia.decodingInfo` on Vega SDK 0.24 queries hardware
 *   decoders only (`KeplerMediaDescriptor`), NOT HDMI display EDID or AVR speaker channels.
 *   Display HDR modes and native resolution come from `@amazon-devices/kepler-graphics`
 *   (`IDisplayConfig#getSupportedHdrType`) with graceful fallback to SDR, or from an explicit
 *   viewer Settings override (`tvHdr` / `tvSurround`). `audioOutput.maxChannels` stays at 2
 *   unless explicitly opted in, and no passthrough/Atmos route is invented from decoder probes.
 * - **Media passes through the app's HLS reader.** The platform media element does not expose
 *   the final address of a directly opened file. HLS lets the app check every response and
 *   contain grant exposure; the server can use a plain remux without converting the picture.
 */
export function vegaCapabilityDocument(
  facts: VegaFacts | null,
  origin: string | null = null,
  overrides: CapabilityOverrides = {},
  probed: CapabilityDocument | null = null,
  declared: DeclaredOutputs = noDeclaredOutputs,
): CapabilityDocument {
  const effectiveDeclared: DeclaredOutputs = overrides.disableHdr === true
    ? {...declared, hdr: false}
    : declared;
  return withDeclaredOutputs(vegaDocument(facts, origin, overrides, probed), effectiveDeclared);
}

function vegaDocument(
  facts: VegaFacts | null,
  _origin: string | null,
  overrides: CapabilityOverrides,
  probed: CapabilityDocument | null,
): CapabilityDocument {
  const model = typeof facts?.model === 'string' ? facts.model.trim() : '';
  // A missing platform answer is not a model name. Keep the actual system value only.
  const observedModel = model && model.length <= 64 && model.toLowerCase() !== 'unknown' ? model : undefined;
  const osVersion = normalizeVegaOsVersion(facts?.osVersion);
  const declared = vegaDeclaredProfile({osVersion, model: observedModel});
  if (facts?.appVersion) declared.client.appVersion = facts.appVersion;
  const fallback = vegaFallbackEngine(declared.engines.native);
  const asked = probed?.engines.native;
  const native: EngineCapabilities = asked
    ? {
        ...asked,
        name: fallback.name,
        evidence: 'probed',
        video: asked.video?.map(normalizeVegaVideoCodec),
        transports: (asked.transports ?? []).filter(transport => transport.transport !== 'direct'),
        subtitleRendering: ['text'],
        toneMapsHdr: false,
        embeddedAudioSwitching: false,
      }
    : fallback;
  const settings = {engine: 'automatic' as const, overrides};
  const baseDisplay = asked ? (probed?.display ?? {dynamicRanges: ['sdr' as const]}) : {dynamicRanges: ['sdr' as const]};
  const stamped = withViewerSettings({
    ...declared,
    display: overrides?.disableHdr === true ? {...baseDisplay, dynamicRanges: ['sdr' as const]} : baseDisplay,
    audioOutput: asked ? (probed?.audioOutput ?? {maxChannels: 2}) : {maxChannels: 2},
    maxBitrateBps: Math.min(asked && probed?.maxBitrateBps || VEGA_MAX_BITRATE_BPS, VEGA_MAX_BITRATE_BPS),
    engines: {native},
  }, settings);
  if (!capabilityDocumentProblem(stamped)) return stamped;
  // A document the server would refuse is never sent. What the device answered is the newest
  // part, so it is the part left out; the conservative fallback floor is always a valid document.
  const tabled = withViewerSettings({
    ...declared,
    display: {dynamicRanges: ['sdr']},
    audioOutput: {maxChannels: 2},
    maxBitrateBps: VEGA_MAX_BITRATE_BPS,
    engines: {native: fallback},
  }, settings);
  return capabilityDocumentProblem(tabled)
    ? withViewerSettings({...declared, maxBitrateBps: VEGA_MAX_BITRATE_BPS, display: {dynamicRanges: ['sdr']}, audioOutput: {maxChannels: 2}, engines: {native: fallback}}, settings)
    : tabled;
}

const hdrRanges: readonly DynamicRange[] = ['sdr', 'hdr10', 'hlg'];
const surroundChannels: Readonly<Record<string, number>> = {aac: 6, ac3: 6, eac3: 8};

/** True only when the device has a probed 10-bit PQ hardware video decoder (HEVC, AV1, or VP9). */
export function hasProbedTenBitPqDecode(document: CapabilityDocument): boolean {
  const native = document.engines.native;
  if (native.evidence !== 'probed') return false;
  return !!native.video?.some(
    codec => HDR_VIDEO_CODECS.has(codec.codec)
      && codec.bitDepths?.includes(10)
      && codec.dynamicRanges?.some(range => range === 'hdr10' || range === 'hdr10plus'),
  );
}

function mergeRanges(existing: readonly DynamicRange[] | undefined, additions: readonly DynamicRange[]): DynamicRange[] {
  const out: DynamicRange[] = ['sdr'];
  for (const range of existing ?? []) {
    if (!out.includes(range)) out.push(range);
  }
  for (const range of additions) {
    if (!out.includes(range)) out.push(range);
  }
  return out;
}

/** What the viewer said the TV shows and plays, laid over the document (see above). */
export function withDeclaredOutputs(document: CapabilityDocument, declared: DeclaredOutputs): CapabilityDocument {
  if (declared.hdr === undefined && declared.surround === undefined) return document;
  const native = document.engines.native;
  const enableHdr = declared.hdr === true && hasProbedTenBitPqDecode(document);
  // Note: `declared.hdr === false` comes from the existing "none"/"surround" TV-output setting
  // (which means "not overriding HDR on"), NOT "force SDR". Explicit SDR forcing uses
  // `overrides.disableHdr: true`, applied by `withViewerSettings` and server `applyOverrides`.
  const video = enableHdr
    ? native.video?.map(codec => (
        HDR_VIDEO_CODECS.has(codec.codec)
          && codec.bitDepths?.includes(10)
          && codec.dynamicRanges?.some(range => range === 'hdr10' || range === 'hdr10plus')
          ? {...codec, dynamicRanges: mergeRanges(codec.dynamicRanges, hdrRanges)}
          : codec
      ))
    : native.video;

  let audio = native.audio;
  let transports = native.transports;
  if (declared.surround === true) {
    const listed = new Set((audio ?? []).map(codec => codec.codec));
    audio = [
      ...(audio ?? []).map(codec => (surroundChannels[codec.codec] ? {...codec, maxChannels: Math.max(codec.maxChannels ?? 2, surroundChannels[codec.codec])} : codec)),
      ...(['ac3', 'eac3'] as const).filter(codec => !listed.has(codec)).map(codec => ({codec, maxChannels: surroundChannels[codec], evidence: 'declared' as const})),
    ];
    transports = (transports ?? []).map(transport => {
      if (transport.transport !== 'hls_fmp4' && transport.transport !== 'hls_ts') return transport;
      const merged = [...(transport.audio ?? [])];
      for (const codec of ['ac3', 'eac3'] as const) {
        if (!merged.includes(codec)) merged.push(codec);
      }
      return {...transport, audio: merged};
    });
  }

  const display = enableHdr
    ? {...document.display, dynamicRanges: mergeRanges(document.display?.dynamicRanges, hdrRanges)}
    : document.display;

  const audioOutput = declared.surround === true
    ? {...document.audioOutput, maxChannels: 8}
    : declared.surround === false
      ? {...document.audioOutput, maxChannels: 2}
      : document.audioOutput;

  const next: CapabilityDocument = {
    ...document,
    ...(display ? {display} : {}),
    ...(audioOutput ? {audioOutput} : {}),
    engines: {
      ...document.engines,
      native: {
        ...native,
        ...(video ? {video} : {}),
        ...(audio ? {audio} : {}),
        ...(transports ? {transports} : {}),
      },
    },
  };
  // What the viewer said never makes the document one the server would refuse.
  return capabilityDocumentProblem(next) ? document : next;
}

const receiverRoutes: readonly string[] = ['hdmi', 'arc', 'earc', 'optical', 'spdif'];

/**
 * What Settings needs to know of the document, so that it offers only switches that do
 * something on this device: whether sound is being handed to a receiver undecoded ("Don't pass
 * sound through"), and whether the device shows or decodes HDR at all ("Turn off HDR").
 */
export function probedSettings(document: CapabilityDocument): Readonly<{audioPassthrough: boolean; hdr: boolean}> {
  const hdr = (ranges: readonly string[] | undefined) => !!ranges?.some(range => range !== 'sdr');
  const native = document.engines.native;
  return {
    audioPassthrough: !!native.audioPassthrough?.length && receiverRoutes.includes(document.audioOutput?.route ?? ''),
    // Only offer "Turn off HDR" when the display (or native tone-mapper) actually claims HDR output;
    // decoder-only HDR support on an SDR display already requests server-side HDR->SDR tone mapping.
    hdr: hdr(document.display?.dynamicRanges) || native.toneMapsHdr === true,
  };
}
