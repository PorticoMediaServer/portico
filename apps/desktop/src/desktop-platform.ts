import {installationIdentity, validInstallationId, type InstallationIdentity} from '../../../packages/client-core/src/installation.ts';
import type {CapabilityDocument} from '../../../packages/client-core/src/client-profile.ts';
import type {SettingsValue} from '../../../packages/client-core/src/presentation/settings-spec.ts';
import type {SettingsDevicePort, SettingsDownloadsPort, SettingsDownloadsSnapshot, SettingsPlatform} from '../../../web/src/platform/settings-platform.ts';
import type {Invoke} from './mpv-player.ts';
import type {DesktopUpdater} from './updater.ts';

export type DesktopOs = 'windows' | 'macos' | 'linux';
export type DesktopSystemInfo = Readonly<{os: DesktopOs; label: 'Windows' | 'macOS' | 'Linux'}>;

const INSTALLATION_KEY = 'portico.profile-installation.v1';
const DEVICE_SETTINGS_KEY = 'portico.desktop.device-settings.v1';

/** Device-scope settings the desktop client owns locally. */
const DESKTOP_SETTINGS_DEFAULTS: Readonly<Record<string, SettingsValue>> = Object.freeze({
  lossNotices: true,
});

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/** Detects the real desktop OS (`windows`, `macos`, or `linux`) from navigator strings. */
export function detectDesktopOs(
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platform: string = typeof navigator !== 'undefined' ? navigator.platform : '',
): DesktopSystemInfo {
  const combined = `${platform} ${userAgent}`;
  if (/Win(dows|32|64)/i.test(combined)) return Object.freeze({os: 'windows', label: 'Windows'});
  if (/Mac|Darwin/i.test(combined)) return Object.freeze({os: 'macos', label: 'macOS'});
  return Object.freeze({os: 'linux', label: 'Linux'});
}

/**
 * Builds the persisted Portico Desktop installation identity, reusing any valid installation ID
 * already stored on this machine and never silently replacing a damaged ID.
 */
export function desktopInstallationIdentity(
  appVersion: string,
  options: Readonly<{storage?: StorageLike; system?: DesktopSystemInfo; makeId?: () => string}> = {},
): InstallationIdentity {
  const storage = options.storage ?? localStorage;
  const system = options.system ?? detectDesktopOs();
  const makeId = options.makeId ?? (() => crypto.randomUUID());
  const saved = storage.getItem(INSTALLATION_KEY);
  if (saved !== null && !validInstallationId(saved)) {
    throw new Error('corrupt_desktop_installation_id');
  }
  const installationId = saved ?? makeId();
  if (!validInstallationId(installationId)) {
    throw new Error('invalid_desktop_installation_id');
  }
  if (saved === null) {
    storage.setItem(INSTALLATION_KEY, installationId);
    if (storage.getItem(INSTALLATION_KEY) !== installationId) {
      throw new Error('unwritable_desktop_installation_storage');
    }
  }
  return Object.freeze({
    installationId,
    name: `Portico Desktop on ${system.label}`,
    platform: system.os,
    app: 'Portico Desktop',
    appVersion,
  });
}

/** Stamps real desktop client identity onto the capability document even when mpv is absent. */
export function withDesktopIdentity(document: CapabilityDocument, os: DesktopOs, appVersion: string): CapabilityDocument {
  return {
    ...document,
    client: {
      ...document.client,
      form: 'desktop',
      platform: os,
      os,
      app: 'Portico Desktop',
      ...(appVersion ? {appVersion} : {}),
    },
  };
}

type StoredSettings = Readonly<{revision: number; values: Readonly<Record<string, SettingsValue>>}>;

function readDesktopSettings(storage?: StorageLike): StoredSettings {
  try {
    const raw = storage?.getItem(DEVICE_SETTINGS_KEY);
    if (!raw) return {revision: 1, values: {}};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {revision: 1, values: {}};
    const record = parsed as {revision?: unknown; values?: unknown};
    const revision = typeof record.revision === 'number' && Number.isSafeInteger(record.revision) && record.revision > 0 ? record.revision : 1;
    const values: Record<string, SettingsValue> = {};
    if (record.values && typeof record.values === 'object') {
      for (const [key, entry] of Object.entries(record.values as Record<string, unknown>)) {
        if (Object.hasOwn(DESKTOP_SETTINGS_DEFAULTS, key) && typeof entry === typeof DESKTOP_SETTINGS_DEFAULTS[key]) {
          if (typeof entry === 'boolean' || typeof entry === 'string' || (typeof entry === 'number' && Number.isFinite(entry))) {
            values[key] = entry as SettingsValue;
          }
        }
      }
    }
    return {revision, values};
  } catch {
    return {revision: 1, values: {}};
  }
}

/**
 * Installs the native Desktop `SettingsPlatform`: exposes `platform: 'desktop'` with the real OS
 * (`windows` | `macos` | `linux`), device facts (`Portico Desktop on <OS>` + appVersion), local
 * device settings, and the viewer-bound Downloads folder door.
 */
export function desktopSettingsPlatform(
  invoke: Invoke,
  os: DesktopOs,
  options: Readonly<{storage?: StorageLike; getIdentity?: () => InstallationIdentity | undefined; updates?: DesktopUpdater}> = {},
): SettingsPlatform {
  const storage = options.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const getIdentity = options.getIdentity ?? installationIdentity;
  const updates = options.updates;
  let state = readDesktopSettings(storage);
  const listeners = new Set<() => void>();
  const publish = () => { for (const listener of [...listeners]) listener(); };
  updates?.subscribe(publish);

  const device: SettingsDevicePort = {
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => {
      const identity = getIdentity();
      const updatePhase = updates?.getSnapshot().state?.phase;
      const updateFact = updatePhase === 'ready' ? 'ready' as const : updatePhase === 'up-to-date' ? 'up-to-date' as const : undefined;
      const facts = {
        ...(identity ? {name: {value: identity.name, readOnly: true}, appVersion: identity.appVersion} : {}),
        ...(updateFact ? {update: updateFact} : {}),
      };
      return {
        facts,
        document: {
          revision: String(state.revision),
          values: {...DESKTOP_SETTINGS_DEFAULTS, ...state.values},
          defaults: DESKTOP_SETTINGS_DEFAULTS,
        },
      };
    },
    ...(updates ? {restartToUpdate: async () => { await updates.install(); }} : {}),
    apply: async (expectedRevision, patch) => {
      if (String(state.revision) !== expectedRevision) throw new DOMException('Device settings changed', 'AbortError');
      const values: Record<string, SettingsValue> = {...state.values};
      for (const [key, value] of Object.entries(patch)) {
        if (!Object.hasOwn(DESKTOP_SETTINGS_DEFAULTS, key)) throw new DOMException('Unknown device setting', 'AbortError');
        if (typeof value !== typeof DESKTOP_SETTINGS_DEFAULTS[key]) throw new DOMException('Invalid device setting', 'AbortError');
        if (typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
          values[key] = value;
        } else {
          throw new DOMException('Invalid device setting', 'AbortError');
        }
      }
      state = {revision: state.revision + 1, values};
      try { storage?.setItem(DEVICE_SETTINGS_KEY, JSON.stringify({revision: state.revision, values})); } catch { /* ignore */ }
      publish();
    },
  };

  const bindDownloads: NonNullable<SettingsPlatform['bindDownloads']> = (scope, isCurrent): SettingsDownloadsPort => {
    const subListeners = new Set<() => void>();
    let disposed = false;
    let snapshot: SettingsDownloadsSnapshot = Object.freeze({available: true});
    const emit = () => { for (const listener of [...subListeners]) listener(); };

    void invoke<{freeBytes?: number}>('downloads_storage', {
      serverId: scope.serverId,
      accountId: scope.accountId,
      profileId: scope.profileId,
    }).then(info => {
      if (disposed || !isCurrent()) return;
      snapshot = Object.freeze({available: true, ...(typeof info?.freeBytes === 'number' ? {freeBytes: info.freeBytes} : {})});
      emit();
    }).catch(() => {});

    return Object.freeze({
      scope,
      subscribe: listener => { subListeners.add(listener); return () => { subListeners.delete(listener); }; },
      getSnapshot: () => disposed || !isCurrent() ? Object.freeze({available: false}) : snapshot,
      open: async () => {
        if (disposed || !isCurrent()) throw new Error('settings_download_scope_closed');
        await invoke<void>('downloads_open_folder');
      },
      dispose: () => { disposed = true; subListeners.clear(); },
    });
  };

  return Object.freeze({
    environment: Object.freeze({platform: 'desktop' as const, os}),
    device,
    bindDownloads,
  });
}
