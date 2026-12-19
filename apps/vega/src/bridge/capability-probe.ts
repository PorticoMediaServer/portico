import {MediaSource, decodingInfo} from '@amazon-devices/react-native-w3cmedia';
import {probeWebProfile, type CapabilityDocument, type DecodingAnswer, type VideoDecodingQuestion} from '../../../../packages/client-core/src/client-profile';
import {trace} from '../debug';
import {boundedVegaProbe, probeVegaOutputs, yieldProbeSlice} from './capability-output';

/** The SDK's decodingInfo includes the connected screen/AVR, unlike a browser's decoder-only
 * answer. Ask exact transfer functions, Dolby Vision profiles and audio configurations. Failed
 * or missing probes contribute no output facts. SDK 2.3.2 ignores spatialRendering and drops
 * hdrMetadataType internally, so neither Atmos nor HDR10+ can be inferred from those switches.
 * https://developer.amazon.com/docs/vega/0.24/media-capabilities
 */
const H264 = 'video/mp4; codecs="avc1.640028"';

function isW3cMediaProbeNoise(args: readonly unknown[]): boolean {
  const joined = args.map(arg => (typeof arg === 'string' ? arg : '')).join(' ');
  return joined.includes('is not supported by platform')
    || joined.includes('only supports audio codecs')
    || joined.includes('not a valid audio codec');
}

function supports(type: string, cache?: Map<string, boolean>): boolean {
  if (cache?.has(type)) return cache.get(type)!;
  const originalError = console.error;
  let wrapped = false;
  try {
    console.error = (...args: unknown[]) => {
      if (isW3cMediaProbeNoise(args)) return;
      originalError.apply(console, args as never);
    };
    wrapped = true;
  } catch {
    // Non-writable console.error in restricted runtimes: fall through cleanly.
  }
  let result = false;
  try {
    result = MediaSource.isTypeSupported(type) === true;
  } catch {
    result = false;
  } finally {
    if (wrapped) {
      try { console.error = originalError; } catch {}
    }
  }
  cache?.set(type, result);
  return result;
}

/**
 * Whether a picture of this size and frame rate decodes. The SDK asks the device's decoders for
 * exactly the codec, profile, level, size and frame rate named, so `supported` already means "at
 * this size, at this rate". Its own `smooth` is never filled in for a picture (SDK 0.24 leaves it
 * false whatever the decoders answer), so a supported picture is taken to play smoothly: the
 * decoders on these devices are hardware ones, and one that lists a size plays it.
 *
 * Yields a macrotask turn before every native `decodingInfo` call so Kepler's `JSReactThread`
 * watchdog always drains its heartbeat queue between synchronous MediaTransform JSON parses.
 */
async function decoding(question: VideoDecodingQuestion, yieldSlice: () => Promise<void> = yieldProbeSlice): Promise<DecodingAnswer> {
  await yieldSlice();
  const {contentType, width, height, bitrate, framerate, transferFunction, colorGamut, hdrMetadataType} = question;
  const answer = await boundedVegaProbe(decodingInfo({
    type: 'media-source',
    video: {contentType, width, height, bitrate, framerate, hasAlphaChannel: false, ...(transferFunction ? {transferFunction} : {}), ...(colorGamut ? {colorGamut} : {}), ...(hdrMetadataType ? {hdrMetadataType} : {})},
  } as never));
  const supported = answer?.supported === true;
  return {supported, smooth: supported, powerEfficient: answer?.powerEfficient === true};
}

/**
 * Tracks foreground resume transitions so output capabilities re-probe only after returning from
 * background/inactive, never on cold-launch `'unknown' -> 'active'` or redundant `'active'` events.
 */
export function createForegroundRefreshGuard(initialState: string | null | undefined): (nextState: string) => boolean {
  let seenActive = initialState === 'active';
  let wasBackgrounded = initialState === 'background' || initialState === 'inactive';
  return (nextState: string) => {
    if (nextState === 'background' || nextState === 'inactive') {
      wasBackgrounded = true;
      return false;
    }
    if (nextState !== 'active') return false;
    if (!seenActive) {
      seenActive = true;
      // Cold launch on Kepler can report 'unknown' before the first 'active'; only treat an
      // explicit background/inactive -> active transition as a resume.
      if (!wasBackgrounded) return false;
    }
    if (!wasBackgrounded) return false;
    wasBackgrounded = false;
    return true;
  };
}

const DEFERRED_PROBE_DELAY_MS = 3500;

/**
 * Coordinates deferred cold-boot probing and foreground-resume re-probing without blocking
 * `JSReactThread` during app startup. Cold boot serves `null` (so client-core immediately uses the
 * declared Vega table) while scheduling a single deferred, macrotask-yielded probe after startup
 * settles, which then caches the probed document and triggers `emitChange`.
 */
export function createCapabilityController(
  runProbe: (refresh: boolean) => Promise<CapabilityDocument | null>,
  emitChange: () => void,
  deferMs = DEFERRED_PROBE_DELAY_MS,
) {
  let playerProfile: CapabilityDocument | null = null;
  let probing: Promise<CapabilityDocument | null> | undefined;
  let deferredTimer: ReturnType<typeof setTimeout> | undefined;
  let capabilityGeneration = 0;

  const clearDeferred = () => {
    if (!deferredTimer) return;
    clearTimeout(deferredTimer);
    deferredTimer = undefined;
  };

  const startProbe = (refresh = false): Promise<CapabilityDocument | null> => {
    clearDeferred();
    if (refresh) { ++capabilityGeneration; probing = undefined; playerProfile = null; }
    const generation = capabilityGeneration;
    probing ??= runProbe(refresh).then(profile => {
      if (generation !== capabilityGeneration) return null;
      playerProfile = profile;
      if (profile) emitChange();
      return profile;
    });
    return probing;
  };

  const readImmediate = (): CapabilityDocument | null => {
    if (!playerProfile && !probing && !deferredTimer) {
      deferredTimer = setTimeout(() => {
        deferredTimer = undefined;
        void startProbe(false);
      }, deferMs);
      (deferredTimer as {unref?: () => void}).unref?.();
    }
    return playerProfile;
  };

  const refreshOnResume = (): void => {
    void startProbe(true);
    emitChange();
  };

  const dispose = (): void => {
    clearDeferred();
    ++capabilityGeneration;
    probing = undefined;
  };

  return {readImmediate, startProbe, refreshOnResume, dispose};
}

let asked: Promise<CapabilityDocument | null> | undefined;

export function probeVegaPlayer(refresh = false, options?: Readonly<{yieldSlice?: () => Promise<void>}>): Promise<CapabilityDocument | null> {
  if (refresh) asked = undefined;
  const yieldSlice = options?.yieldSlice ?? yieldProbeSlice;
  asked ??= (async () => {
    try {
      const supportCache = new Map<string, boolean>();
      const cachedSupports = (type: string) => supports(type, supportCache);
      await yieldSlice();
      if (!cachedSupports(H264)) { trace('capability probe: the device did not answer; using the declared table'); return null; }
      const askDecoding = (question: VideoDecodingQuestion) => decoding(question, yieldSlice);
      const document = await probeWebProfile({
        canPlayType: type => (type === 'application/vnd.apple.mpegurl' ? '' : cachedSupports(type) ? 'probably' : ''),
        mediaSourceSupports: cachedSupports,
        decodingInfo: askDecoding,
        identity: {engine: 'w3cmedia'},
      });
      const native = document.engines.native;
      // The shared question about 4K names H.264 at level 4.0, which no decoder owes a 4K
      // picture: a device that answers by level says no. Asked again at the level 4K needs.
      const h264 = native.video?.find(codec => codec.codec === 'h264');
      if (native.evidence === 'probed' && h264 && (h264.maxHeight ?? 0) < 2160) {
        const uhd = await boundedVegaProbe(askDecoding({contentType: 'video/mp4; codecs="avc1.640033"', width: 3840, height: 2160, bitrate: 40000000, framerate: 30}));
        if (uhd?.supported) { h264.maxWidth = 4096; h264.maxHeight = 2160; }
      }
      const outputs = await probeVegaOutputs(document, undefined, {yieldSlice});
      trace(`capability probe: video ${native.video?.map(codec => `${codec.codec} ${codec.maxHeight ?? '?'}p ${codec.bitDepths?.join('/') ?? ''}`).join(', ')}; audio ${native.audio?.map(codec => codec.codec).join(', ')}`);
      return native.evidence === 'probed' ? outputs : null;
    } catch (error) {
      trace(`capability probe failed: ${String((error as Error)?.message ?? error)}`, true);
      return null;
    }
  })();
  return asked;
}
