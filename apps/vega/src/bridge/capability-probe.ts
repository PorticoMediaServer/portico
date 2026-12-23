import {MediaSource, decodingInfo} from '@amazon-devices/react-native-w3cmedia';
import {capabilityDocumentProblem, probeWebProfile, type CapabilityDocument, type DecodingAnswer, type VideoDecodingQuestion} from '../../../../packages/client-core/src/client-profile';
import {trace} from '../debug';
import {boundedVegaProbe, probeVegaOutputs, yieldProbeSlice, type OutputProbeOptions} from './capability-output';
import {normalizeVegaOsVersion, VEGA_FALLBACK_OS_VERSION} from './capability-profile';
import {readRecord, writeRecord} from './storage';

export type VegaSystemInfoLike = Readonly<{
  getOperatingSystemInfo?: () => {
    getVersion?: () => Promise<unknown>;
    getBuildInfo?: () => {
      getId?: () => Promise<unknown>;
      getDisplayName?: () => Promise<unknown>;
    } | null | undefined;
  } | null | undefined;
}>;

export type VegaOsVersionSources = Readonly<{
  getSystemInfo?: () => VegaSystemInfoLike | null | undefined;
  deviceInfo?: {
    getSystemVersion?: () => unknown;
    getBuildIdSync?: () => unknown;
    getBuildId?: () => unknown;
  };
  platformConstants?: {Release?: unknown};
  platformVersion?: unknown;
}>;

const usableOsVersion = (value: unknown): string => {
  const normalized = normalizeVegaOsVersion(value);
  return normalized === VEGA_FALLBACK_OS_VERSION ? '' : normalized;
};

/**
 * Resolves the real Vega OS/build version from `@amazon-devices/kepler-system-info` and
 * `DeviceInfo` with bounded timeouts, falling back cleanly rather than returning `""`.
 */
export async function resolveVegaOsVersion(sources?: VegaOsVersionSources): Promise<string> {
  try {
    const osInfo = sources?.getSystemInfo?.()?.getOperatingSystemInfo?.();
    if (osInfo) {
      const version = typeof osInfo.getVersion === 'function'
        ? usableOsVersion(await boundedVegaProbe(Promise.resolve(osInfo.getVersion()), 500))
        : '';
      const buildInfo = typeof osInfo.getBuildInfo === 'function' ? osInfo.getBuildInfo() : null;
      const buildId = typeof buildInfo?.getId === 'function'
        ? usableOsVersion(await boundedVegaProbe(Promise.resolve(buildInfo.getId()), 500))
        : '';
      if (version && buildId && !version.includes(buildId)) {
        const combined = usableOsVersion(`${version} (${buildId})`);
        if (combined) return combined;
      }
      if (version) return version;
      if (typeof buildInfo?.getDisplayName === 'function') {
        const display = usableOsVersion(await boundedVegaProbe(Promise.resolve(buildInfo.getDisplayName()), 500));
        if (display) return display;
      }
      if (buildId) return buildId;
    }
  } catch { /* optional Kepler system-info module */ }
  const deviceInfo = sources?.deviceInfo;
  for (const read of [deviceInfo?.getSystemVersion, deviceInfo?.getBuildIdSync, deviceInfo?.getBuildId]) {
    if (typeof read !== 'function') continue;
    try {
      const value = await boundedVegaProbe(Promise.resolve(read.call(deviceInfo)), 500);
      const candidate = usableOsVersion(value);
      if (candidate) return candidate;
    } catch { /* optional SDK call */ }
  }
  return usableOsVersion(sources?.platformConstants?.Release)
    || usableOsVersion(sources?.platformVersion)
    || VEGA_FALLBACK_OS_VERSION;
}

/**
 * Probes Vega OS hardware media decoders via `@amazon-devices/react-native-w3cmedia`.
 *
 * Important SDK 0.24 / `w3cmedia` 2.3.2 facts:
 * - `decodingInfo()` queries `KeplerMediaDescriptor` (hardware video/audio decoder support only)
 *   and does **NOT** include connected HDMI display EDID or AVR speaker channel capabilities.
 * - SDK 2.3.2 ignores `spatialRendering` and drops `hdrMetadataType` internally, so neither
 *   Atmos nor HDR10+ can be inferred from `decodingInfo()` alone.
 * - Actual connected HDMI display resolution and HDR modes (`IDisplayConfig#getSupportedHdrType`)
 *   are queried separately via `@amazon-devices/kepler-graphics` in `display-hdr.ts` with
 *   graceful fallback to SDR.
 */
const H264 = 'video/mp4; codecs="avc1.640028"';
const CAPABILITY_CACHE_ACCOUNT = 'probed-v1';
const CAPABILITY_CACHE_SCHEMA = 2;
const CACHE_HYDRATE_TIMEOUT_MS = 250;
const H264_HIGH10_PATTERN = /\bavc1\.6e[0-9a-f]{4}\b/i;

/**
 * Vega `w3cmedia` falsely answers `MediaSource.isTypeSupported` true for H.264 High 10
 * (`avc1.6e0028`) even though Fire TV Stick HD hardware H.264 decoders are strictly 8-bit.
 */
export function isH264TenBitCodec(contentType: string): boolean {
  return H264_HIGH10_PATTERN.test(contentType);
}

export type CapabilityCacheKey = Readonly<{osVersion: string; appVersion: string}>;
export type CapabilityProfileCache = Readonly<{
  load: () => Promise<CapabilityDocument | null>;
  save: (document: CapabilityDocument) => Promise<void>;
}>;

type PersistedCapabilityRecord = Readonly<{
  schema: number;
  osVersion: string;
  appVersion: string;
  document: CapabilityDocument;
}>;

/** Reads the last valid probed Vega capability document from `/data` when OS and app versions match. */
export async function readCachedVegaProfile(key: CapabilityCacheKey): Promise<CapabilityDocument | null> {
  try {
    const raw = await readRecord('capabilities', CAPABILITY_CACHE_ACCOUNT);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedCapabilityRecord> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schema !== CAPABILITY_CACHE_SCHEMA) return null;
    if (parsed.osVersion !== key.osVersion || parsed.appVersion !== key.appVersion) return null;
    const doc = parsed.document;
    if (!doc || typeof doc !== 'object') return null;
    if (doc.engines?.native?.evidence !== 'probed') return null;
    if (capabilityDocumentProblem(doc)) return null;
    return doc;
  } catch (error) {
    trace(`capability cache read ignored: ${String((error as Error)?.message ?? error)}`);
    return null;
  }
}

/** Persists a valid probed Vega capability document to `/data` for instant cold-boot honesty. */
export async function writeCachedVegaProfile(key: CapabilityCacheKey, document: CapabilityDocument): Promise<void> {
  if (document.engines?.native?.evidence !== 'probed' || capabilityDocumentProblem(document)) return;
  try {
    const payload: PersistedCapabilityRecord = {
      schema: CAPABILITY_CACHE_SCHEMA,
      osVersion: key.osVersion,
      appVersion: key.appVersion,
      document,
    };
    await writeRecord('capabilities', CAPABILITY_CACHE_ACCOUNT, JSON.stringify(payload));
  } catch (error) {
    trace(`capability cache write ignored: ${String((error as Error)?.message ?? error)}`);
  }
}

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
async function decoding(question: VideoDecodingQuestion, yieldSlice: () => Promise<void>, stopped: () => boolean): Promise<DecodingAnswer> {
  await yieldSlice();
  if (stopped()) return {supported: false, smooth: false, powerEfficient: false};
  const {contentType, width, height, bitrate, framerate, transferFunction, colorGamut, hdrMetadataType} = question;
  const answer = await boundedVegaProbe(decodingInfo({
    type: 'media-source',
    video: {contentType, width, height, bitrate, framerate, hasAlphaChannel: false, ...(transferFunction ? {transferFunction} : {}), ...(colorGamut ? {colorGamut} : {}), ...(hdrMetadataType ? {hdrMetadataType} : {})},
  } as never));
  const supported = answer?.supported === true;
  return {supported, smooth: supported, powerEfficient: answer?.powerEfficient === true};
}

/**
 * Tracks foreground resume transitions so the display is asked again only after returning from
 * background/inactive, never on cold-launch `'unknown' | 'inactive' | 'background' -> 'active'`
 * or redundant `'active'` events.
 */
export function createForegroundRefreshGuard(initialState: string | null | undefined): (nextState: string) => boolean {
  let seenActive = initialState === 'active';
  let wasBackgrounded = false;
  return (nextState: string) => {
    if (nextState === 'background' || nextState === 'inactive') {
      if (seenActive) wasBackgrounded = true;
      return false;
    }
    if (nextState !== 'active') return false;
    if (!seenActive) {
      seenActive = true;
      return false;
    }
    if (!wasBackgrounded) return false;
    wasBackgrounded = false;
    return true;
  };
}

const DEFERRED_PROBE_DELAY_MS = 5000;
const CACHED_DEFERRED_PROBE_DELAY_MS = 35_000;

/**
 * Keeps what this device can play. The decoders are asked once per start of the app, after it has
 * settled; the television can change at any time and is asked whenever it might have:
 * - A start serves the last profile kept in `/data` at once and asks the decoders again later.
 * - The first start of all (nothing kept) serves `null`, which maps to the safe 1080p60 8-bit SDR
 *   floor, until that first answer arrives and is kept.
 * - Asking the decoders is thirty or more native questions to the same service that is playing the
 *   title, so it waits while something plays (`busy`), and is given up and done later when
 *   something starts to play halfway.
 * - Coming back to the app or a change of display asks for the display's facts only
 *   (`withDisplay`). `portico.capabilities` is sent only when the document really changed, and a
 *   profile in hand never goes back to `null`.
 */
export function createCapabilityController(
  runProbe: (stopped: () => boolean) => Promise<CapabilityDocument | null>,
  emitChange: () => void,
  deferMs = DEFERRED_PROBE_DELAY_MS,
  cache?: CapabilityProfileCache,
  withDisplay: (document: CapabilityDocument) => CapabilityDocument = document => document,
  busy: () => boolean = () => false,
) {
  let playerProfile: CapabilityDocument | null = null;
  let lastEmittedJson: string | null = null;
  let lastSavedJson: string | null = null;
  let probing: Promise<CapabilityDocument | null> | undefined;
  let hydrating: Promise<CapabilityDocument | null> | undefined;
  let deferredTimer: ReturnType<typeof setTimeout> | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let probedFresh = false;
  let hydrateTimedOut = false;
  let disposed = false;

  const clearDeferred = () => { clearTimeout(deferredTimer); deferredTimer = undefined; };
  const clearDebounce = () => { clearTimeout(debounceTimer); debounceTimer = undefined; };

  const scheduleDeferred = () => {
    if (probedFresh || probing || deferredTimer || disposed) return;
    // When a cached profile already hydrated on boot, defer background re-probing well past
    // cold-boot Home mount so 30+ decoder queries cannot contend with startup on busy sticks.
    const effectiveDelay = playerProfile && deferMs >= DEFERRED_PROBE_DELAY_MS
      ? Math.max(deferMs, CACHED_DEFERRED_PROBE_DELAY_MS)
      : deferMs;
    deferredTimer = setTimeout(() => {
      deferredTimer = undefined;
      if (busy()) scheduleDeferred();
      else void startProbe();
    }, effectiveDelay);
    (deferredTimer as {unref?: () => void}).unref?.();
  };

  const hydrate = (): Promise<CapabilityDocument | null> => {
    if (!cache) return Promise.resolve(playerProfile);
    if (hydrating) return hydrating;
    let settledBeforeTimeout = false;
    const loadPromise = cache.load().then(kept => {
      if (kept && !playerProfile && !disposed) {
        const cached = withDisplay(kept), cachedJson = JSON.stringify(cached);
        playerProfile = cached;
        lastSavedJson = JSON.stringify(kept);
        if (hydrateTimedOut && cachedJson !== lastEmittedJson) {
          lastEmittedJson = cachedJson;
          emitChange();
        } else if (!hydrateTimedOut) {
          lastEmittedJson = cachedJson;
        }
      }
      settledBeforeTimeout = true;
      return playerProfile;
    });
    hydrating = boundedVegaProbe(loadPromise, CACHE_HYDRATE_TIMEOUT_MS).then(result => {
      if (!settledBeforeTimeout && result === null) hydrateTimedOut = true;
      return result ?? playerProfile;
    });
    return hydrating;
  };

  const accept = (profile: CapabilityDocument): void => {
    const nextJson = JSON.stringify(profile), changed = nextJson !== lastEmittedJson;
    playerProfile = profile;
    lastEmittedJson = nextJson;
    if (cache && nextJson !== lastSavedJson) {
      lastSavedJson = nextJson;
      void cache.save(profile).catch(() => {});
    }
    if (changed) emitChange();
  };

  const startProbe = (): Promise<CapabilityDocument | null> => {
    if (probing) return probing;
    clearDeferred();
    let cut = false;
    probing = runProbe(() => cut ||= busy()).then(profile => {
      probing = undefined;
      if (disposed) return null;
      // An answer cut short says nothing of the decoders.
      if (cut) { scheduleDeferred(); return playerProfile; }
      probedFresh = true;
      // The display may have changed since the probe asked it.
      if (profile) accept(withDisplay(profile));
      return playerProfile;
    });
    return probing;
  };

  const readImmediate = (): CapabilityDocument | null => {
    scheduleDeferred();
    if (!playerProfile && lastEmittedJson === null) lastEmittedJson = 'fallback';
    return playerProfile;
  };

  const refreshDisplay = (): void => {
    if (disposed) return;
    if (playerProfile) { accept(withDisplay(playerProfile)); return; }
    // Nothing in hand to refresh: the decoders gave no answer yet, or none last time.
    probedFresh = false;
    scheduleDeferred();
  };

  const scheduleRefresh = (delayMs = 1000): void => {
    clearDebounce();
    debounceTimer = setTimeout(refreshDisplay, delayMs);
    (debounceTimer as {unref?: () => void}).unref?.();
  };

  const dispose = (): void => {
    disposed = true;
    clearDeferred();
    clearDebounce();
  };

  return {hydrate, readImmediate, startProbe, refreshDisplay, scheduleRefresh, dispose};
}

let asked: Promise<CapabilityDocument | null> | undefined;

export function probeVegaPlayer(
  refresh = false,
  options?: Readonly<{
    yieldSlice?: () => Promise<void>;
    displayProbe?: OutputProbeOptions['displayProbe'];
    /** Asked before every native question: once true, no more are put and the probe answers `null`. */
    stopped?: () => boolean;
  }>,
): Promise<CapabilityDocument | null> {
  if (refresh) asked = undefined;
  const yieldSlice = options?.yieldSlice ?? yieldProbeSlice;
  const stopped = options?.stopped ?? (() => false);
  asked ??= (async () => {
    try {
      const supportCache = new Map<string, boolean>();
      const cachedSupports = (type: string) => (isH264TenBitCodec(type) ? false : supports(type, supportCache));
      await yieldSlice();
      if (!cachedSupports(H264)) { trace('capability probe: the device did not answer; using the declared floor'); return null; }
      const askDecoding = (question: VideoDecodingQuestion) => decoding(question, yieldSlice, stopped);
      const document = await probeWebProfile({
        canPlayType: type => (type === 'application/vnd.apple.mpegurl' ? '' : cachedSupports(type) ? 'probably' : ''),
        mediaSourceSupports: cachedSupports,
        decodingInfo: askDecoding,
        identity: {engine: 'w3cmedia'},
      });
      if (stopped()) return null;
      const native = document.engines.native;
      const askOutput: Parameters<typeof probeVegaOutputs>[1] = async configuration => stopped() ? {supported: false} : decodingInfo(configuration as Parameters<typeof decodingInfo>[0]);
      const outputs = await probeVegaOutputs(document, askOutput, {
        yieldSlice,
        mediaSourceSupports: cachedSupports,
        displayProbe: options?.displayProbe,
      });
      if (stopped()) return null;
      trace(`capability probe: video ${native.video?.map(codec => `${codec.codec} ${codec.maxHeight ?? '?'}p ${codec.bitDepths?.join('/') ?? ''}`).join(', ')}; audio ${native.audio?.map(codec => codec.codec).join(', ')}; display ${outputs.display?.dynamicRanges?.join('/') ?? 'sdr'}`);
      return native.evidence === 'probed' ? outputs : null;
    } catch (error) {
      trace(`capability probe failed: ${String((error as Error)?.message ?? error)}`, true);
      return null;
    }
  })();
  return asked;
}
