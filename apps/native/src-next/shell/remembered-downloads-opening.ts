import {Platform} from 'react-native';
import {defaultI18n} from '../../../../packages/i18n/src';
import type {PreferenceSnapshot} from '../../../../packages/client-core/src/preferences';
import type {NativePlaybackSettings} from '../platform/playback/types';
import {captureRememberedDownloadsViewer} from './remembered-downloads-viewer';
import {createRememberedDownloadsDevice} from './remembered-downloads-device';
import {readRememberedPlaybackSettings} from './remembered-playback-settings';
import {readRememberedReadingPreferences} from './remembered-reading-settings';
import {createRememberedReadingOwner} from './remembered-reading-owner';
import type {DownloadBundleChapter} from '../../../../packages/client-core/src/downloads';
import type {OfflineEntry} from '../platform/offline-downloads';
import {createNativeReceiptOnlyPlayback} from '../platform/playback/receipt-only';
import {noAccountDownloads, type AccountDownloadsEntry, type AccountDownloadsSnapshot} from '../screens/accounts/downloads-entry-model';
import {nativeDeviceClass} from '../platform/device-platform';

const defaultOfflinePlaybackSettings = (): NativePlaybackSettings => Object.freeze({
  passthroughFormats: Object.freeze({}),
  matchFrameRate: 'auto' as const,
  matchDynamicRange: 'auto' as const,
  engine: 'automatic' as const,
  videoRate: 1,
  audiobookRate: 1,
  skips: Object.freeze({intro: 'ask' as const, recap: 'ask' as const, credits: 'ask' as const}),
  subtitles: Object.freeze({
    size: 'medium' as const,
    color: 'white' as const,
    background: 'translucent' as const,
    position: 'bottom' as const,
    font: 'default' as const,
    keepStyling: true,
    useSystemCaptionStyle: false,
  }),
  autoPictureInPicture: true,
});

function defaultOfflineReadingSettings(deviceClass: PreferenceSnapshot['deviceClass']): PreferenceSnapshot {
  const effective: Record<string, string | number | boolean> = {
    'reading.theme': 'dark',
    'reading.font': 'publisher',
    'reading.textSize': 4,
    'reading.lineSpacing': 'normal',
    'reading.margins': 'normal',
    'reading.alignment': 'left',
    'reading.layout': 'pages',
    'reading.twoPages': false,
    'reading.tapToTurn': true,
    'reading.hyphenation': true,
    'reading.highlightColour': 'yellow',
    'reading.pdfView': 'automatic',
    'comics.fit': 'auto',
    'comics.direction': 'file',
    'comics.firstPageAlone': true,
    // Conservatively treat history as paused when preferences were not cached.
    'privacy.pauseWatchHistory': true,
  };
  const fields = Object.entries(effective).map(([key, value]) => ({
    key,
    type: (typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string') as 'boolean' | 'number' | 'string',
    default: value,
    group: key.startsWith('comics.') ? 'comics' : key.startsWith('privacy.') ? 'privacy' : 'reading',
    labelKey: `preferences.${key}`,
    scopes: ['profile-device-class'] as const,
  }));
  return Object.freeze({
    deviceClass,
    deviceBound: false,
    registry: Object.freeze({revision: '0', fields: Object.freeze(fields)}),
    documents: Object.freeze([Object.freeze({scope: 'profile-device-class' as const, revision: 0, activeRevision: 0, digest: '0'.repeat(64), values: Object.freeze({})})]),
    effective: Object.freeze(effective),
    effectiveSource: Object.freeze(Object.fromEntries(Object.keys(effective).map(key => [key, 'default' as const]))),
    clampedFields: Object.freeze([]),
  });
}

export type RememberedDownloadsOpening = Readonly<{entry: AccountDownloadsEntry; device: ReturnType<typeof createRememberedDownloadsDevice>['device'];
  player?: ReturnType<typeof createNativeReceiptOnlyPlayback>; setVideoRate?: (rate: number) => void; videoRate?: () => number;
  activeChapters?: () => readonly DownloadBundleChapter[];
  subscribePlayerMeta?: (listener: () => void) => () => void;
  reading?: (entry: OfflineEntry) => ReturnType<typeof createRememberedReadingOwner>; canRead?: (entry: OfflineEntry) => boolean; noticeCopy?: Readonly<{title: string; body: string}>; current: () => boolean; dispose: () => void}>;
type InstallationOwner = Parameters<typeof captureRememberedDownloadsViewer>[0];
const available: AccountDownloadsSnapshot = Object.freeze({available: true});
const cancelled = () => Object.assign(new Error('remembered_downloads_opening_closed'), {name: 'AbortError', code: 'cancelled'});

/** One root-owned offline opening. Construction never restores/adopts a server
 * session. Only the selected remembered (or PIN-free) owner and genuine signed
 * device receipts can make the account shortcut available; missing cached settings
 * fall back to safe defaults so offline downloads stay playable. */
export async function createRememberedDownloadsOpening(installation: InstallationOwner, options: Readonly<{
  signal: AbortSignal; isCurrent: () => boolean; onOpen: (source: RememberedDownloadsOpening) => void; onRetired: () => void;
}>): Promise<RememberedDownloadsOpening | undefined> {
  if (Platform.isTV) return undefined;
  let closed = false;
  let identity: Awaited<ReturnType<typeof captureRememberedDownloadsViewer>>;
  let device: ReturnType<typeof createRememberedDownloadsDevice> | undefined;
  let player: ReturnType<typeof createNativeReceiptOnlyPlayback> | undefined;
  let offIdentity = () => {}, offDevice = () => {};
  let reading: RememberedDownloadsOpening['reading'];
  const noticeCopy = Object.freeze({title: defaultI18n.t('next.reading.savedOnlySettingsTitle'),
    body: defaultI18n.t('next.reading.savedOnlySettingsBody')});
  const canRead = (entry: OfflineEntry) => {try {if (!current() || !device || !reading || !noticeCopy || device.device.playabilityReason(entry) !== null) return false;
    device.publicationSource(entry); return current();} catch {return false;}};
  const listeners = new Set<() => void>();
  const ownerCurrent = () => {try {return !closed && !options.signal.aborted && options.isCurrent() && installation.current() && !!identity?.current();} catch {return false;}};
  const current = () => ownerCurrent() && (!device || device.current());
  const check = () => {if (!current()) throw cancelled();};
  const dispose = () => {
    if (closed) return; closed = true; listeners.clear(); options.signal.removeEventListener('abort', dispose); offIdentity(); offDevice();
    for (const release of [() => player?.dispose(), () => device?.dispose(), () => identity?.dispose(), options.onRetired]) {
      try {release();} catch { /* The opening is already retired; finish all original cleanup. */ }
    }
  };
  const usable = () => {try {if (!current() || !device) return false;
    const snapshot = device.device.getSnapshot(); return snapshot.supported && snapshot.ready
      && snapshot.entries.some(entry => {const kind = entry.kind ?? entry.info?.kind ?? '';
        return entry.state === 'ready' && ((!!player?.current() && ['movie', 'episode', 'song', 'audiobook_file'].includes(kind))
          || (['ebook', 'comic'].includes(kind) && canRead(entry))) && device!.device.playabilityReason(entry) === null;}) && current();
  } catch {return false;}};
  const changed = () => {if (!current()) {dispose(); return;} for (const listener of listeners) {try {listener();} catch { /* One observer cannot prevent another retirement notification. */ }}};
  try {
    if (options.signal.aborted || !options.isCurrent() || !installation.current()) throw cancelled();
    options.signal.addEventListener('abort', dispose, {once: true});
    identity = await captureRememberedDownloadsViewer(installation, options);
    if (!identity) {dispose(); return undefined;} check();
    offIdentity = identity.subscribe(dispose); check();
    const cachedPlayback = await readRememberedPlaybackSettings(identity, current).catch(() => undefined); check();
    const cachedReading = await readRememberedReadingPreferences(identity, current, nativeDeviceClass).catch(() => undefined); check();
    const baseSettings = cachedPlayback ?? defaultOfflinePlaybackSettings();
    const readingSettings = cachedReading ?? defaultOfflineReadingSettings(nativeDeviceClass);
    let activeVideoRate = baseSettings.videoRate;
    let openedChapters: readonly DownloadBundleChapter[] = Object.freeze([]);
    const currentPlaybackSettings = () => Object.freeze({...baseSettings, videoRate: activeVideoRate});
    device = createRememberedDownloadsDevice(identity, ownerCurrent); check();
    const playbackDevice = Object.freeze({
      ...device.device,
      localMedia: async (entry: OfflineEntry) => {
        const media = await device!.device.localMedia(entry);
        openedChapters = Object.freeze([...(media.extras?.bundle?.chapters ?? [])]);
        changed();
        return media;
      },
    });
    player = createNativeReceiptOnlyPlayback({identity, device: playbackDevice, isCurrent: current,
      settings: () => {check(); return currentPlaybackSettings();}, subscribeSettings: listener => {check(); listeners.add(listener); return () => {listeners.delete(listener);};}});
    const setVideoRate = (rate: number) => {
      if (!current() || !Number.isFinite(rate) || rate < 0.5 || rate > 3) return;
      activeVideoRate = rate;
      changed();
    };
    const videoRate = () => activeVideoRate;
    const activeChapters = () => openedChapters;
    const subscribePlayerMeta = (listener: () => void) => {if (closed) return () => {}; listeners.add(listener); return () => {listeners.delete(listener);};};
    reading = entry => {check(); return createRememberedReadingOwner(device!, entry, readingSettings, current);};
    check(); offDevice = device.device.subscribe(changed); await device.open(); check();
    const entry: AccountDownloadsEntry = Object.freeze({getSnapshot: () => usable() ? available : noAccountDownloads,
      subscribe: listener => {if (closed) return () => {}; listeners.add(listener); return () => {listeners.delete(listener);};}, current,
      open: () => {if (usable()) options.onOpen(source);},
      // The root owns this lease; account-route borrowers cannot retire it.
      dispose: () => {},
    });
    const source = Object.freeze({entry, device: device.device, ...(player ? {player, setVideoRate, videoRate, activeChapters, subscribePlayerMeta} : {}), reading, canRead, noticeCopy, current, dispose});
    return source;
  } catch (error) {dispose(); throw error;}
}
