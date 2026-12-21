/**
 * The device modules (`NativeModules.Portico*`) for a television browser. They replace the Fire TV
 * app's (`apps/vega/src/bridge/modules.ts`), which asks Vega's SDK about the device; here the
 * family's platform adapter and the browser answer instead. Everything else the Fire TV app's
 * bridge provides (records, network, playback engine) runs unchanged over browser stand-ins.
 */
import type {CapabilityDocument} from '../../../../../../packages/client-core/src/client-profile';
import {base64Url} from '../../../../../vega/src/bridge/encoding';
import {ModuleEvents, failure, withEvents} from '../../../../../vega/src/bridge/events';
import {randomBytes, uuid} from '../../../../../vega/src/bridge/random';
import {readRecord, serialized, writeRecord} from '../../../../../vega/src/bridge/storage';
import {probeTvWeb} from '../../../media/capability';
import {tvWebProbeEnvironment} from '../../../media/probe-environment';
import {deviceInfo, platform} from '../../../platform/active';
import type {TvWebDeviceInfo} from '../../../platform/adapter';
import packageJson from '../../../../package.json';

const appVersion = String((packageJson as {version?: string}).version ?? '');

/**
 * `NativeModules.PorticoCapabilities`: what only the device knows about itself. Event:
 * `portico.capabilities`, sent when the answer may have changed (the app came back to the front,
 * or the display changed HDR mode).
 */
export const capabilityEvents = new ModuleEvents();

let probe: Promise<CapabilityDocument | null> | undefined;
function probed(refresh: boolean): Promise<CapabilityDocument | null> {
  if (refresh || !probe) {
    probe = deviceInfo().then(info => {
      const declared = platform.capabilityProfile(info);
      return probeTvWeb(tvWebProbeEnvironment(), info, {...declared.client, engine: 'hls.js'});
    }).catch(() => null);
  }
  return probe;
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function changed(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { probe = undefined; capabilityEvents.emit('portico.capabilities'); }, 500);
}
if (typeof window !== 'undefined') {
  try { matchMedia('(dynamic-range: high)').addEventListener?.('change', changed); } catch { /* older engines cannot say */ }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') changed(); });
}

export type TvWebFacts = Readonly<{
  model: string;
  osVersion: string;
  deviceName: string;
  appVersion: string;
  /** The device's own word about itself, for `capability-document.ts`. */
  tvWebInfo: TvWebDeviceInfo;
  /** What the browser decodes, or null when it could not be asked. */
  tvWebProbe: CapabilityDocument | null;
  display: {hdr: boolean};
  hdrModes: {hdr10: boolean; hlg: boolean; dolbyVision: boolean};
  audio: {maxOutputChannels: number};
}>;

export const PorticoCapabilities = withEvents({
  async facts(): Promise<TvWebFacts> {
    const [info, document] = await Promise.all([deviceInfo(), probed(false)]);
    const hdr = info.display?.hdr ?? {};
    const hdrModes = {hdr10: hdr.hdr10 === true, hlg: hdr.hlg === true, dolbyVision: hdr.dolbyVision === true};
    return {
      model: info.model ?? '',
      osVersion: info.osVersion ?? '',
      deviceName: info.deviceName ?? '',
      appVersion,
      tvWebInfo: info,
      tvWebProbe: document,
      display: {hdr: hdrModes.hdr10 || hdrModes.hlg || hdrModes.dolbyVision},
      hdrModes,
      audio: {maxOutputChannels: info.audio?.maxChannels ?? document?.audioOutput?.maxChannels ?? 2},
    };
  },
}, capabilityEvents);

/** `NativeModules.PorticoSiriRemote`: no touch surface on these remotes, so no events. */
export const PorticoSiriRemote = withEvents({setEnabled(_enabled: boolean): void {}}, new ModuleEvents());

/** `NativeModules.PorticoActivity` (Handoff, Spotlight): nothing to do on a television. */
export const PorticoActivity = {setCurrent(_title: unknown): void {}, indexTitles(_titles: unknown): void {}, clear(): void {}};

/** `NativeModules.PorticoCast`: a television never casts. */
export const PorticoCast = withEvents({
  available: (): Promise<boolean> => Promise.resolve(false),
  current: (): Promise<null> => Promise.resolve(null),
  choose(): void {},
  send: (_json: string): Promise<boolean> => Promise.reject(failure('cast_unavailable', 'Cast is unavailable.')),
  end(_stopReceiver: boolean): void {},
}, new ModuleEvents());

/** `NativeModules.PorticoDownloads`: downloads are for handheld devices; every method still answers. */
const noDownloads = () => Promise.reject(failure('downloads_unavailable', 'Downloads are unavailable on this device.'));
export const PorticoDownloads = withEvents({
  list: (): Promise<unknown[]> => Promise.resolve([]),
  start: noDownloads,
  pause: (_id: string): Promise<void> => Promise.resolve(),
  remove: (_id: string): Promise<void> => Promise.resolve(),
  setMeta: (_id: string, _meta: string): Promise<void> => Promise.resolve(),
  setMetas: (_metas: unknown): Promise<void> => Promise.resolve(),
  writeExtra: noDownloads,
  readExtra: (..._args: unknown[]): Promise<null> => Promise.resolve(null),
  fetchExtra: noDownloads,
  storage: (): Promise<{freeBytes: number; usedBytes: number}> => Promise.resolve({freeBytes: 0, usedBytes: 0}),
  setCellular: (_allowed: boolean): Promise<void> => Promise.resolve(),
  readState: (): Promise<string> => Promise.resolve(''),
  writeState: (_json: string): Promise<void> => Promise.resolve(),
  localFile: (_id: string): Promise<null> => Promise.resolve(null),
  play: noDownloads,
  stop: (): Promise<void> => Promise.resolve(),
}, new ModuleEvents());

export const PorticoImagePicker = {pick: (): Promise<null> => Promise.resolve(null)};
export const PorticoSubtitleFiles = {pick: (): Promise<null> => Promise.resolve(null)};

/**
 * `NativeModules.PorticoTopShelf`: the token and address a home-screen row integration reads its
 * feed with. The record is kept so the app renews the token only when it is due; publishing rows
 * to a television's launcher is each family's own work.
 */
type Shelf = {baseUrl: string; token: string; expiresAt: string; owner: string};
const SHELF = 'configuration';
export const topShelfEvents = new ModuleEvents();
export const PorticoTopShelf = withEvents({
  configure(baseUrl: string, token: string, expiresAt: string, owner: string): Promise<void> {
    return serialized('top-shelf', async () => {
      await writeRecord('top-shelf', SHELF, JSON.stringify({baseUrl, token, expiresAt, owner} satisfies Shelf));
      topShelfEvents.emit('changed');
    });
  },
  expiresAt(): Promise<null | {baseUrl: string; expiresAt: string; owner?: string}> {
    return serialized('top-shelf', async () => {
      try {
        const shelf = JSON.parse((await readRecord('top-shelf', SHELF)) ?? 'null') as Shelf | null;
        return shelf && typeof shelf.baseUrl === 'string' && typeof shelf.expiresAt === 'string' ? {baseUrl: shelf.baseUrl, expiresAt: shelf.expiresAt, owner: shelf.owner} : null;
      } catch {
        return null;
      }
    });
  },
  clear(): Promise<void> {
    return serialized('top-shelf', async () => {
      await writeRecord('top-shelf', SHELF, null);
      topShelfEvents.emit('changed');
    });
  },
  changed(): void { topShelfEvents.emit('changed'); },
}, topShelfEvents);

/** A family's launcher integration reads the token through this, never through the JS-facing module. */
export async function topShelfConfiguration(): Promise<Shelf | null> {
  try { return JSON.parse((await readRecord('top-shelf', SHELF)) ?? 'null') as Shelf | null; } catch { return null; }
}

/**
 * `NativeModules.PorticoAccountAuth`: a television signs in by code, so there is no browser and
 * no provider here. The continuation record and binding exist because the shared account code
 * keeps one per account service on every device.
 */
const originPattern = /^https?:\/\/[^\s/?#]+$/i;
export const PorticoAccountAuth = {
  bundleId: `tv.getportico.${platform.platformId}`,
  canSignInApple: false,
  canOpenBrowser: false,
  newBinding(): Promise<string> {
    try { return Promise.resolve(base64Url(randomBytes(32))); } catch { return Promise.reject(failure('random', 'Secure randomness is unavailable.')); }
  },
  newRequestId: (): Promise<string> => Promise.resolve(uuid()),
  async loadContinuation(origin: string): Promise<string | null> {
    if (typeof origin !== 'string' || !originPattern.test(origin)) throw failure('origin', 'Invalid account origin.');
    try { return await readRecord('account-continuation', origin); } catch { throw failure('secure_storage', 'The sign-in in progress could not be read.'); }
  },
  async saveContinuation(origin: string, value: string): Promise<void> {
    if (typeof origin !== 'string' || !originPattern.test(origin) || typeof value !== 'string' || !value.length || value.length > 8192) throw failure('continuation', 'Invalid account continuation.');
    try { await writeRecord('account-continuation', origin, value); } catch { throw failure('secure_storage', 'The sign-in in progress could not be saved.'); }
  },
  openBrowser: (_url: string, _transactionId: string): Promise<string> => Promise.reject(failure('browser_unavailable', 'This device signs in with a code.')),
  signInApple: (_nonce: string): Promise<never> => Promise.reject(failure('apple_unavailable', 'This device signs in with a code.')),
  cancel: (): Promise<void> => Promise.resolve(),
};
