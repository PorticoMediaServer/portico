import {releaseQuietly} from '../../../packages/client-core/src/cleanup.ts';
import {repeat, systemScheduler, wait, type Repeating, type Scheduler} from '../../../packages/client-core/src/timer.ts';
import type {Invoke} from './mpv-player.ts';

export type UpdateChannel = 'stable' | 'nightly';
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'manual-required'
  | 'error';
export type InstallMode = 'silent' | 'inplace' | 'manual';

export type UpdatePrefs = Readonly<{
  channel: UpdateChannel;
  autoCheck: boolean;
  autoInstall: boolean;
  dismissedVersion?: string;
}>;

export type UpdatePrefsPatch = Readonly<{
  channel?: UpdateChannel;
  autoCheck?: boolean;
  autoInstall?: boolean;
  dismissedVersion?: string | null;
}>;

export type AvailableRelease = Readonly<{
  version: string;
  tag: string;
  name: string;
  notes: string;
  releaseUrl: string;
  publishedAt: string;
  prerelease: boolean;
  assetName: string;
  assetBytes: number;
  assetSha256: string;
}>;

export type DownloadProgress = Readonly<{
  downloadedBytes: number;
  totalBytes: number;
}>;

export type UpdateState = Readonly<{
  currentVersion: string;
  isDevBuild: boolean;
  platform: string;
  installMode: InstallMode;
  prefs: UpdatePrefs;
  phase: UpdatePhase;
  available?: AvailableRelease;
  progress?: DownloadProgress;
  verifiedPath?: string;
  checkedAtMs?: number;
  error?: string;
}>;

export type DesktopUpdaterSnapshot = Readonly<{
  state: UpdateState | null;
  busy: boolean;
  userInitiatedError: string | null;
}>;

export type DesktopUpdaterOptions = Readonly<{
  scheduler?: Scheduler;
  startupDelayMs?: number;
  checkIntervalMs?: number;
  progressPollMs?: number;
  isPlaybackActive?: () => boolean;
}>;

export type DesktopUpdater = Readonly<{
  getSnapshot: () => DesktopUpdaterSnapshot;
  subscribe: (listener: () => void) => () => void;
  start: () => Promise<void>;
  stop: () => void;
  refresh: () => Promise<UpdateState | null>;
  check: (options?: Readonly<{downloadIfAvailable?: boolean; userInitiated?: boolean}>) => Promise<UpdateState | null>;
  setPrefs: (patch: UpdatePrefsPatch, options?: Readonly<{recheckOnChannelChange?: boolean}>) => Promise<UpdateState | null>;
  dismissCurrent: () => Promise<void>;
  install: () => Promise<UpdateState | null>;
  openReleaseNotes: () => Promise<void>;
}>;

export const DEFAULT_STARTUP_CHECK_DELAY_MS = 15_000;
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_PROGRESS_POLL_MS = 400;

/** Returns true when the currently discovered release has been dismissed by the user. */
export function isUpdateDismissed(state: UpdateState | null | undefined): boolean {
  if (!state?.available?.version) return false;
  return state.prefs.dismissedVersion === state.available.version;
}

/** Returns true when active DOM media playback or fullscreen video is running in the webview. */
export function isDomPlaybackActive(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): boolean {
  if (!doc) return false;
  if (doc.fullscreenElement) return true;
  const media = doc.querySelectorAll?.('video, audio');
  if (!media) return false;
  for (const node of media) {
    const el = node as HTMLMediaElement;
    if (!el.paused && !el.ended) return true;
  }
  return false;
}

/** Formats human-readable download progress (e.g. "12.4 / 48.0 MB"). */
export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Maps stable updater error codes from Rust into clear user-facing copy. */
export function describeUpdateError(code: string): string {
  switch (code) {
    case 'invalid_signature':
      return 'Update rejected: release signature verification failed.';
    case 'checksum_mismatch':
    case 'size_mismatch':
      return 'Update rejected: downloaded package failed SHA-256 verification.';
    case 'manifest_missing':
    case 'signature_missing':
    case 'asset_not_in_manifest':
    case 'asset_missing':
      return 'This release does not include a verified package for your system.';
    case 'network_unreachable':
      return 'Could not reach GitHub Releases. Check your connection and try again.';
    case 'https_required':
    case 'forbidden_url':
    case 'invalid_redirect':
      return 'Update refused: download address did not satisfy HTTPS security checks.';
    case 'bundle_identifier_mismatch':
    case 'invalid_dmg_contents':
      return 'Update rejected: macOS app bundle metadata did not match Portico.';
    case 'update_in_progress':
      return 'An update check or download is already in progress.';
    default:
      return code.startsWith('http_')
        ? `Update check failed with server status ${code.slice(5)}.`
        : 'Update failed. Please try again later.';
  }
}

/**
 * Creates the Desktop updater controller bridging Rust Tauri IPC commands, periodic background
 * checks (6-hour cadence after a short startup delay), download progress polling, and preference
 * persistence without interrupting playback.
 */
export function createDesktopUpdater(invoke: Invoke, options: DesktopUpdaterOptions = {}): DesktopUpdater {
  const scheduler = options.scheduler ?? systemScheduler;
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_CHECK_DELAY_MS;
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const progressPollMs = options.progressPollMs ?? DEFAULT_PROGRESS_POLL_MS;
  const isPlaybackActive = options.isPlaybackActive ?? (() => false);

  const listeners = new Set<() => void>();
  let snapshot: DesktopUpdaterSnapshot = Object.freeze({
    state: null,
    busy: false,
    userInitiatedError: null,
  });
  let lifetime: AbortController | undefined;
  let periodic: Repeating | undefined;
  let started = false;

  const publish = (next: DesktopUpdaterSnapshot) => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) {
      releaseQuietly('desktopUpdater.listener', listener);
    }
  };

  const refresh = async (): Promise<UpdateState | null> => {
    try {
      const state = await invoke<UpdateState>('desktop_updates_get_state');
      publish({state, busy: snapshot.busy, userInitiatedError: snapshot.userInitiatedError});
      return state;
    } catch {
      return snapshot.state;
    }
  };

  const withProgressPolling = async <T>(run: () => Promise<T>): Promise<T> => {
    const poller = repeat(
      async () => {
        try {
          const polled = await invoke<UpdateState>('desktop_updates_get_state');
          publish({state: polled, busy: true, userInitiatedError: snapshot.userInitiatedError});
        } catch {
          // Ignore transient poll errors while main IPC command is running.
        }
      },
      {
        everyMs: progressPollMs,
        backoff: {baseMs: progressPollMs, maxMs: progressPollMs * 2, jitter: 'none'},
        immediate: false,
        scheduler,
      },
    );
    try {
      return await run();
    } finally {
      releaseQuietly('desktopUpdater.stopPoller', () => poller.stop());
    }
  };

  const check: DesktopUpdater['check'] = async checkOpts => {
    const userInitiated = checkOpts?.userInitiated === true;
    if (snapshot.busy) return snapshot.state;
    publish({
      state: snapshot.state,
      busy: true,
      userInitiatedError: userInitiated ? null : snapshot.userInitiatedError,
    });
    try {
      const args: Record<string, unknown> = {};
      if (typeof checkOpts?.downloadIfAvailable === 'boolean') {
        args.downloadIfAvailable = checkOpts.downloadIfAvailable;
      }
      const next = await withProgressPolling(() => invoke<UpdateState>('desktop_updates_check', args));
      publish({state: next, busy: false, userInitiatedError: null});
      return next;
    } catch (error) {
      const code = typeof error === 'string' ? error : error instanceof Error ? error.message : 'update_failed';
      const latest = await invoke<UpdateState>('desktop_updates_get_state').catch(() => snapshot.state);
      publish({
        state: latest,
        busy: false,
        userInitiatedError: userInitiated ? code : snapshot.userInitiatedError,
      });
      return latest;
    }
  };

  const setPrefs: DesktopUpdater['setPrefs'] = async (patch, prefOpts) => {
    const prevChannel = snapshot.state?.prefs.channel;
    const next = await invoke<UpdateState>('desktop_updates_set_prefs', {patch});
    publish({state: next, busy: snapshot.busy, userInitiatedError: null});
    const channelChanged = patch.channel !== undefined && prevChannel !== undefined && patch.channel !== prevChannel;
    if (channelChanged && prefOpts?.recheckOnChannelChange !== false && !next.isDevBuild) {
      return await check({userInitiated: true});
    }
    return next;
  };

  const dismissCurrent = async () => {
    const version = snapshot.state?.available?.version;
    if (!version) return;
    await setPrefs({dismissedVersion: version}, {recheckOnChannelChange: false});
  };

  const install = async (): Promise<UpdateState | null> => {
    if (snapshot.busy) return snapshot.state;
    publish({state: snapshot.state, busy: true, userInitiatedError: null});
    try {
      const next = await withProgressPolling(() => invoke<UpdateState>('desktop_updates_install'));
      publish({state: next, busy: false, userInitiatedError: null});
      return next;
    } catch (error) {
      const code = typeof error === 'string' ? error : error instanceof Error ? error.message : 'install_failed';
      const latest = await invoke<UpdateState>('desktop_updates_get_state').catch(() => snapshot.state);
      publish({state: latest, busy: false, userInitiatedError: code});
      return latest;
    }
  };

  const openReleaseNotes = async () => {
    const url = snapshot.state?.available?.releaseUrl;
    if (!url || !/^https:\/\//i.test(url)) return;
    await invoke<void>('open_external_url', {url}).catch(() => {});
  };

  const start = async () => {
    if (started) return;
    started = true;
    const controller = (lifetime = new AbortController());
    const initial = await refresh();
    if (controller.signal.aborted) return;

    void wait(startupDelayMs, {signal: controller.signal, scheduler})
      .then(() => {
        if (controller.signal.aborted) return;
        periodic = repeat(
          async () => {
            const current = snapshot.state ?? initial;
            if (!current || current.isDevBuild || !current.prefs.autoCheck) return;
            // Background checks never auto-install while media is playing.
            const downloadIfAvailable = current.prefs.autoInstall && !isPlaybackActive();
            await check({downloadIfAvailable, userInitiated: false});
          },
          {
            everyMs: checkIntervalMs,
            backoff: {baseMs: 15 * 60 * 1000, maxMs: checkIntervalMs, jitter: 'equal'},
            immediate: true,
            signal: controller.signal,
            scheduler,
          },
        );
      })
      .catch(() => {});
  };

  const stop = () => {
    started = false;
    releaseQuietly('desktopUpdater.stopPeriodic', () => periodic?.stop());
    periodic = undefined;
    releaseQuietly('desktopUpdater.abortLifetime', () => lifetime?.abort());
    lifetime = undefined;
  };

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    stop,
    refresh,
    check,
    setPrefs,
    dismissCurrent,
    install,
    openReleaseNotes,
  });
}
