/**
 * The TV-web capability document: what this television plays through the TV-web player, which the
 * server plans every title from.
 *
 * Three sources, each trusted only for what it knows:
 *
 * - **The family's declared document** (the adapter's `capabilityProfile`): who the device is
 *   (family, platform, model) and the sound formats the set can hand on to a receiver.
 * - **The browser's own answers** (`probeWebProfile`): which codecs the media source extensions
 *   decode at what sizes. The declared table describes the platform's native player; the TV-web
 *   player feeds `<video>` through media source extensions, which can differ, so only the browser's
 *   answers name codecs.
 * - **The device's word** (`TvWebDeviceInfo`): the panel's size and HDR modes, and the sound output.
 *   Television browsers older than Chromium 98 cannot answer `(dynamic-range: high)`, so the set's
 *   own HDR answer stands in for it.
 *
 * And what is true of the player whatever the device answers:
 *
 * - **Streams only.** The player reads the server's HLS and checks every response against the
 *   credential boundary; a whole file handed to `<video>` would hide its final address and
 *   redirects from the app. A file the device decodes is therefore copied into HLS by the server
 *   without converting the picture (Copy Remux), never transcoded.
 * - **Plain-text subtitles.** The app draws the server's cue document; styled and image subtitles
 *   are burned in by the server.
 * - **No switching between the audio tracks inside an original file.** The player switches between
 *   the named renditions of a stream.
 */
import {capabilityDocumentProblem, probeWebProfile, type CapabilityDocument, type ClientAudioCodec, type ClientTransport, type ClientVideoCodec, type DynamicRange, type EngineCapabilities, type WebProbeEnvironment} from '../../../../packages/client-core/src/client-profile';
import type {TvWebDeviceInfo} from '../platform/adapter';

export type TvWebCapabilityInput = Readonly<{
  /** The adapter's declared document for this device. */
  declared: CapabilityDocument;
  info: TvWebDeviceInfo;
  /** What the browser decodes through media source extensions, or null before it was asked. */
  probed: CapabilityDocument | null;
  /** Whether every stream reader in use turns MPEG-TS segments into fragmented MP4 itself. */
  transmuxesTs: boolean;
  engine: Readonly<{name: string; version?: string}>;
  appVersion?: string;
}>;

const floorVideo: readonly ClientVideoCodec[] = Object.freeze([
  {codec: 'h264', profiles: ['baseline', 'main', 'high'], chromaSubsampling: ['4:2:0'], bitDepths: [8], maxWidth: 1920, maxHeight: 1080, maxFrameRate: 60, dynamicRanges: ['sdr'], evidence: 'declared'},
]);
const floorAudio: readonly ClientAudioCodec[] = Object.freeze([
  {codec: 'aac', maxChannels: 2, evidence: 'declared'},
  {codec: 'mp3', maxChannels: 2, evidence: 'declared'},
]);
const MAX_OUTPUT_CHANNELS = 8;

const positive = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 32768 ? value : undefined;

/** The display's HDR modes, as the set says them. */
function setRanges(info: TvWebDeviceInfo): DynamicRange[] | undefined {
  const hdr = info.display?.hdr;
  if (!hdr) return undefined;
  return ['sdr', ...(hdr.hdr10 ? ['hdr10' as const] : []), ...(hdr.hlg ? ['hlg' as const] : []), ...(hdr.dolbyVision ? ['dolby_vision' as const] : [])];
}

/** True when the set says it shows some HDR mode. */
export function setShowsHdr(info: TvWebDeviceInfo): boolean {
  return (setRanges(info)?.length ?? 0) > 1;
}

/**
 * The browser probe, with the set's own HDR answer standing in where the engine cannot say. Never
 * throws: a browser that cannot be asked contributes nothing, and the floor stands.
 */
export async function probeTvWeb(environment: WebProbeEnvironment, info: TvWebDeviceInfo, identity: WebProbeEnvironment['identity']): Promise<CapabilityDocument | null> {
  const hdr = setShowsHdr(info);
  const asked = environment.matchMedia;
  try {
    return await probeWebProfile({
      ...environment,
      identity,
      matchMedia: query => (hdr && /dynamic-range:\s*high/.test(query)) || (asked ? asked(query) : false),
    });
  } catch {
    return null;
  }
}

/** The document, from the three sources above. Always one the server accepts. */
export function tvWebCapabilityDocument(input: TvWebCapabilityInput): CapabilityDocument {
  const {declared, info, probed} = input;
  const asked = probed?.engines.native.evidence === 'probed' ? probed.engines.native : null;
  const fragmented = asked?.transports?.find(transport => transport.transport === 'hls_fmp4');
  const segmented = asked?.transports?.find(transport => transport.transport === 'hls_ts');
  const video = asked?.video?.length ? asked.video : floorVideo.map(codec => ({...codec}));
  const audio = asked?.audio?.length ? asked.audio : floorAudio.map(codec => ({...codec}));
  const streamAudio = fragmented?.audio?.length ? [...fragmented.audio] : ['aac'];
  const transports: ClientTransport[] = [
    {transport: 'hls_fmp4', containers: ['fmp4'], video: fragmented?.video?.length ? [...fragmented.video] : ['h264'], audio: streamAudio},
  ];
  if (input.transmuxesTs) transports.push({transport: 'hls_ts', containers: ['mpegts'], video: ['h264'], audio: segmented?.audio?.length ? [...segmented.audio] : ['aac', 'mp3']});

  // A format is handed to a receiver only when the set says it passes it on and the stream
  // reader can carry it (the browser's media source takes it).
  const handedOn = new Set(info.audio?.passthrough ?? []);
  const passthrough = (declared.engines.native.audioPassthrough ?? []).filter(format => handedOn.has(format.codec as 'ac3' | 'eac3') && streamAudio.includes(format.codec));
  const channels = positive(info.audio?.maxChannels) ?? probed?.audioOutput?.maxChannels ?? 2;

  const width = positive(info.display?.width) ?? probed?.display?.width;
  const height = positive(info.display?.height) ?? probed?.display?.height;
  const dynamicRanges = setRanges(info) ?? probed?.display?.dynamicRanges ?? ['sdr'];

  const native: EngineCapabilities = {
    name: input.engine.name,
    ...(input.engine.version ? {version: input.engine.version} : {}),
    evidence: asked ? 'probed' : 'declared',
    video,
    audio,
    audioPassthrough: passthrough,
    transports,
    subtitleRendering: ['text'],
    toneMapsHdr: false,
    embeddedAudioSwitching: false,
  };
  const document: CapabilityDocument = {
    ...declared,
    client: {...declared.client, form: 'tv', ...(input.appVersion ? {appVersion: input.appVersion} : {})},
    display: {...(width ? {width} : {}), ...(height ? {height} : {}), dynamicRanges: [...dynamicRanges]},
    audioOutput: {...(passthrough.length ? {route: 'hdmi'} : {}), maxChannels: Math.min(MAX_OUTPUT_CHANNELS, Math.max(2, channels))},
    engines: {native},
    audioDecode: [],
  };
  if (!capabilityDocumentProblem(document)) return document;
  // What the browser answered is the newest part, so it is the part left out: the floor is
  // always a document the server accepts.
  return input.probed ? tvWebCapabilityDocument({...input, probed: null}) : {
    version: declared.version,
    client: {family: 'tv-web', form: 'tv'},
    display: {dynamicRanges: ['sdr']},
    audioOutput: {maxChannels: 2},
    engines: {native: {...native, evidence: 'declared', video: floorVideo.map(codec => ({...codec})), audio: floorAudio.map(codec => ({...codec})), audioPassthrough: [],
      transports: [{transport: 'hls_fmp4', containers: ['fmp4'], video: ['h264'], audio: ['aac']}]}},
    audioDecode: [],
  };
}
