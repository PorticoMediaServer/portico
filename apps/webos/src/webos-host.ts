/**
 * What an LG webOS TV puts on an app's page, and the few calls Portico makes through it.
 *
 * Every webOS TV web app runs with `PalmSystem` (the web app runtime: device facts, `activate`,
 * `platformBack`) and `PalmServiceBridge` (calls to the set's `luna://` system services). LG's
 * optional `webOSTV.js` library (`window.webOS`) is a thin layer over those two; the TV-web core's
 * page does not load it, so this module reads the same facts the same way the library does and
 * uses the library only when a page has it.
 *
 * Everything here takes the page's globals as a parameter (`WebOsHost`), so it is tested without a
 * television, and every call has a safe answer: a fact the set does not give is left out, never
 * guessed, and the core then asks the browser instead.
 */
import type {TvWebDeviceInfo} from '../../tv-web/src/platform/adapter';
import {chromiumVersion} from '../../tv-web/src/platform/user-agent';

/** `PalmSystem`: the web app runtime's own object. */
export type PalmSystemLike = {
  /** A JSON document: `modelName`, `platformVersion`, `screenWidth`, `screenHeight`, … */
  readonly deviceInfo?: string;
  platformBack?(): void;
  /** Brings the app to the front (needed after `webOSRelaunch` when `handlesRelaunch` is set). */
  activate?(): void;
};

/** One call to a `luna://` system service. */
export type ServiceBridgeLike = {
  onservicecallback?: ((message: string) => void) | null;
  call(uri: string, parameters: string): void;
  cancel?(): void;
};

/** The facts `webOS.deviceInfo` gives (LG's `webOSTV.js`), and the shape this module reads into. */
export type WebOsFacts = Readonly<{
  modelName?: string;
  /** The webOS TV platform version, "6.3.0". */
  sdkVersion?: string;
  /** The webOS version as `webOSTV.js` names it, used when `sdkVersion` is absent. */
  version?: string;
  /** The video plane's size in pixels. */
  screenWidth?: number;
  screenHeight?: number;
  uhd?: boolean;
  uhd8K?: boolean;
  hdr10?: boolean;
  dolbyVision?: boolean;
  /** Installed memory, "1.5G", "3G". */
  ddrSize?: string;
}>;

/** LG's `webOSTV.js`, when a page loads it. */
export type WebOsLibraryLike = {
  deviceInfo?(callback: (facts: WebOsFacts) => void): void;
  platformBack?(): void;
};

export type WebOsHost = {
  readonly PalmSystem?: PalmSystemLike;
  readonly PalmServiceBridge?: new () => ServiceBridgeLike;
  readonly webOS?: WebOsLibraryLike;
  readonly navigator?: Readonly<{userAgent?: string}>;
  close?(): void;
};

export function currentHost(): WebOsHost {
  return globalThis as unknown as WebOsHost;
}

/** How long a system service or the library may take to answer before its facts are left out. */
export const SERVICE_TIMEOUT_MS = 2000;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Calls a `luna://` service method (`uri` is `luna://service/method`) once. Answers the reply, or
 * undefined when the set has no service bridge, the call fails, or no reply comes in time.
 */
export function lunaCall(host: WebOsHost, uri: string, parameters: Readonly<Record<string, unknown>>, timeoutMs = SERVICE_TIMEOUT_MS): Promise<Readonly<Record<string, unknown>> | undefined> {
  const Bridge = host.PalmServiceBridge;
  if (typeof Bridge !== 'function') return Promise.resolve(undefined);
  return new Promise(resolve => {
    let settled = false;
    let bridge: ServiceBridgeLike | undefined;
    const finish = (answer?: Readonly<Record<string, unknown>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (bridge) bridge.onservicecallback = null;
      try { bridge?.cancel?.(); } catch { /* the call is over either way */ }
      resolve(answer);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    try {
      bridge = new Bridge();
      bridge.onservicecallback = message => {
        let answer: unknown;
        try { answer = JSON.parse(message); } catch { answer = undefined; }
        finish(isRecord(answer) && answer.returnValue !== false && answer.errorCode === undefined ? answer : undefined);
      };
      bridge.call(uri, JSON.stringify(parameters));
    } catch {
      finish(undefined);
    }
  });
}

/**
 * The configuration keys LG's own `webOSTV.js` (1.2.13, `deviceInfo`) reads for the facts Portico
 * uses: the platform version, the panel, HDR10 and Dolby Vision, and installed memory.
 */
export const DEVICE_CONFIG_NAMES = Object.freeze([
  'tv.model.modelname',
  'tv.nyx.platformVersion',
  'tv.hw.panelResolution',
  'tv.model.supportTemp8K',
  'tv.model.supportHDR',
  'tv.config.supportDolbyHDRContents',
  'tv.hw.ddrSize',
]);

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const flag = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);

/** The runtime's own document (`PalmSystem.deviceInfo`), read as the library reads it. */
export function runtimeFacts(host: WebOsHost): WebOsFacts {
  try {
    const raw: unknown = JSON.parse(host.PalmSystem?.deviceInfo ?? '');
    if (!isRecord(raw)) return {};
    return {
      modelName: text(raw.modelName),
      // The runtime names the platform version `platformVersion`; the library's own names are read too when given.
      sdkVersion: text(raw.sdkVersion) ?? text(raw.platformVersion),
      version: text(raw.version),
      screenWidth: count(raw.screenWidth),
      screenHeight: count(raw.screenHeight),
    };
  } catch {
    return {};
  }
}

/** The set's configuration (`com.webos.service.config/getConfigs`), mapped as the library maps it. */
export function configFacts(configs: Readonly<Record<string, unknown>>): WebOsFacts {
  const panel = text(configs['tv.hw.panelResolution']);
  const eightK = panel === '8K' || configs['tv.model.supportTemp8K'] === true;
  return {
    modelName: text(configs['tv.model.modelname']),
    sdkVersion: text(configs['tv.nyx.platformVersion']),
    ...(panel !== undefined || eightK ? {uhd: panel === 'UD' || eightK, uhd8K: eightK} : {}),
    hdr10: flag(configs['tv.model.supportHDR']),
    dolbyVision: flag(configs['tv.config.supportDolbyHDRContents']),
    ddrSize: text(configs['tv.hw.ddrSize']),
  };
}

/** Facts from LG's library, when the page loaded it; undefined when it did not answer in time. */
function libraryFacts(host: WebOsHost, timeoutMs: number): Promise<WebOsFacts | undefined> {
  const ask = host.webOS?.deviceInfo;
  if (typeof ask !== 'function') return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    try {
      ask.call(host.webOS, (facts: WebOsFacts) => { clearTimeout(timer); resolve(isRecord(facts) ? facts : undefined); });
    } catch {
      clearTimeout(timer);
      resolve(undefined);
    }
  });
}

/** Everything the set says about itself: LG's library when present, else the runtime and the set's configuration. */
export async function readWebOsFacts(host: WebOsHost = currentHost(), timeoutMs = SERVICE_TIMEOUT_MS): Promise<WebOsFacts> {
  const fromLibrary = await libraryFacts(host, timeoutMs);
  if (fromLibrary) return fromLibrary;
  const runtime = runtimeFacts(host);
  const answer = await lunaCall(host, 'luna://com.webos.service.config/getConfigs', {configNames: DEVICE_CONFIG_NAMES}, timeoutMs);
  const configured = isRecord(answer?.configs) ? configFacts(answer.configs) : {};
  const merged: Record<string, unknown> = {...runtime};
  for (const [key, value] of Object.entries(configured)) if (value !== undefined) merged[key] = value;
  return merged as WebOsFacts;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Installed memory in bytes from the set's "1.5G" / "3G" / "512M" form; undefined when unreadable. */
export function memoryBytesOf(ddrSize: string | undefined): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([GM])B?$/i.exec(ddrSize?.trim() ?? '');
  if (!match) return undefined;
  const bytes = Math.round(Number(match[1]) * (match[2]!.toUpperCase() === 'G' ? GIB : MIB));
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

/**
 * The set's facts in the core's terms.
 *
 * - The display is the panel, not the 1920×1080 page: the video plane is drawn at the panel's own
 *   resolution, so a 4K set is 3840×2160 even though its apps lay out at 1080p.
 * - HDR is the set's own word (the core cannot ask Chromium 79-94 about the display). HLG is
 *   claimed with HDR10: every LG set that shows HDR10 from 2017 on also shows HLG, and webOS 6
 *   (2021) is the oldest set this app supports. When the set did not say, HDR is left out and the
 *   browser's own answer stands.
 * - A model name of "webOS Device" is LG's library's placeholder, not a model.
 */
export function deviceInfoFrom(facts: WebOsFacts, userAgent = ''): TvWebDeviceInfo {
  const model = text(facts.modelName);
  const osVersion = text(facts.sdkVersion) ?? text(facts.version);
  const panel = facts.uhd8K === true ? [7680, 4320] : facts.uhd === true ? [3840, 2160] : [0, 0];
  const width = Math.max(panel[0]!, count(facts.screenWidth) ?? 0);
  const height = Math.max(panel[1]!, count(facts.screenHeight) ?? 0);
  const knowsHdr = typeof facts.hdr10 === 'boolean' || typeof facts.dolbyVision === 'boolean';
  const hdr = knowsHdr ? {hdr10: facts.hdr10 === true, hlg: facts.hdr10 === true, dolbyVision: facts.dolbyVision === true} : undefined;
  const display = width > 0 && height > 0 ? {width, height, ...(hdr ? {hdr} : {})} : hdr ? {hdr} : undefined;
  const chromium = chromiumVersion(userAgent);
  const memoryBytes = memoryBytesOf(facts.ddrSize);
  return {
    ...(model && model !== 'webOS Device' ? {model} : {}),
    ...(osVersion ? {osVersion} : {}),
    ...(chromium ? {chromium} : {}),
    ...(display ? {display} : {}),
    ...(memoryBytes ? {memoryBytes} : {}),
  };
}

/** What the set says about itself, in the core's terms. */
export async function readDeviceInfo(host: WebOsHost = currentHost(), timeoutMs = SERVICE_TIMEOUT_MS): Promise<TvWebDeviceInfo> {
  return deviceInfoFrom(await readWebOsFacts(host, timeoutMs), host.navigator?.userAgent ?? '');
}

/**
 * Leaves the app the way webOS expects Back on an app's first screen to: `platformBack()`, which
 * on webOS 6 and later shows the system's own "exit the app?" prompt (and on older sets opens the
 * launcher). Closing the window is the fallback when the runtime cannot be asked.
 */
export function exitApplication(host: WebOsHost = currentHost()): void {
  try {
    if (typeof host.webOS?.platformBack === 'function') { host.webOS.platformBack(); return; }
    if (typeof host.PalmSystem?.platformBack === 'function') { host.PalmSystem.platformBack(); return; }
  } catch {
    // Fall through: a runtime that refuses still lets the window close.
  }
  try { host.close?.(); } catch { /* nothing else can close the app */ }
}
