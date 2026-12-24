// The desktop app's entry: installs native Desktop identity, settings, mpv, Portico code sign-in,
// and offline downloads before booting the shared web app.
import {invoke} from '@tauri-apps/api/core';
import {installPlaybackEnvironment} from '../../../web/src/platform/playback/environment.ts';
import {browserClientProfile, browserPlaysH264} from '../../../web/src/platform/playback/client-profile.ts';
import {installPlatformInstallationProvider} from '../../../web/src/platform/installation-provider.ts';
import {installSettingsPlatform} from '../../../web/src/platform/settings-platform.ts';
import {MpvPlayer, withDesktopMpv, type DesktopMpvOptions} from './mpv-player.ts';
import {installPorticoCodeSignIn} from '../../../web/src/platform/portico-code-sign-in.ts';
import {signInWithCode} from './portico-code.ts';
import {installSavedDownloadsBinder} from '../../../web/src/screens/saved/native-binding.ts';
import {bindOfflineDownloadsLifecycle, desktopDownloads, downloadReady} from './downloads.ts';
import {clearOfflineDownloads, installOfflineDownloads} from '../../../web/src/shell/offline-downloads.ts';
import {browserViewerStorage} from '../../../web/src/platform/viewer-selection-storage.ts';
import {browserAppSessions, observeBrowserSessionChanges} from '../../../web/src/platform/server-connections.ts';
import {registerSignOutDownloadsCleanup} from '../../../web/src/platform/app-sessions.ts';
import {rememberedFor} from '../../../packages/client-core/src/remember-marker.ts';
import {recordEarlierFailure} from '../../../web/src/platform/app-log.ts';
import {installAppKeptDownloads} from '../../../web/src/platform/browser-download.ts';
import {desktopInstallationIdentity, desktopSettingsPlatform, detectDesktopOs, withDesktopIdentity} from './desktop-platform.ts';
import {createDesktopUpdater, isDomPlaybackActive} from './updater.ts';
import {mountDesktopUpdaterBanner} from './updater-banner.ts';
import {createDesktopHtpcController, toDesktopMpvOptions} from './htpc.ts';
import {mountDesktopHtpcRuntime} from './htpc-nav.ts';
import './updater-banner.css';
import './htpc.css';

const desktop = detectDesktopOs();
const appVersion = import.meta.env.VITE_APP_VERSION ?? '';

let activeMpvPlayback = false;
let activeMpvPlayer: MpvPlayer | null = null;
const playbackStateListeners = new Set<() => void>();
const notifyPlaybackState = () => {
  for (const listener of [...playbackStateListeners]) listener();
};
const isPlaybackActive = () => activeMpvPlayback || isDomPlaybackActive();
const desktopUpdater = createDesktopUpdater(invoke, {isPlaybackActive});
let mpvAudioOptions: DesktopMpvOptions = {};
const desktopHtpc = createDesktopHtpcController(invoke, {
  onAudioOptionsChange: next => {
    mpvAudioOptions = next;
    if (activeMpvPlayer) {
      activeMpvPlayer.setAudioPassthrough(Boolean(next.passthrough));
      activeMpvPlayer.setAudioExclusive(Boolean(next.audioExclusive));
    }
  },
});

// Native Desktop installation identity & settings platform (installed before main.tsx boots).
installPlatformInstallationProvider(() => desktopInstallationIdentity(appVersion, {system: desktop}));
installSettingsPlatform(desktopSettingsPlatform(invoke, desktop.os, {updates: desktopUpdater}));

const earlierFailure = await invoke<number | null>('app_earlier_failure').catch(() => null);
if (earlierFailure !== null) recordEarlierFailure(earlierFailure);

// Load persisted HTPC & HDMI audio passthrough preferences (seeded from launch flags/env vars)
// before booting playback capabilities so server negotiation and MpvPlayer stay in sync.
const initialHtpcPrefs = await desktopHtpc.start();
mpvAudioOptions = toDesktopMpvOptions(initialHtpcPrefs);

installPlaybackEnvironment({
  // mpv is declared only where it runs, so a computer without it keeps being sent what its web view plays.
  capabilities: async () => {
    const [document, mpv] = await Promise.all([browserClientProfile(true), invoke<boolean>('mpv_available').catch(() => false)]);
    const desktopDoc = withDesktopIdentity(document, desktop.os, appVersion);
    // On Linux the web view decodes with whatever GStreamer plugins are installed, which can be none for H.264.
    return mpv ? withDesktopMpv(desktopDoc, {...mpvAudioOptions, webViewPlaysH264: browserPlaysH264()}) : desktopDoc;
  },
  secondEngine: ({resolveUrl, currentTitle}) => {
    const player = new MpvPlayer(invoke, resolveUrl, currentTitle, mpvAudioOptions);
    const htpcPrefs = desktopHtpc.getSnapshot().prefs;
    if (htpcPrefs.htpcMode && htpcPrefs.startFullscreen) {
      player.fullscreen = true;
    }
    activeMpvPlayer = player;
    player.onEvent(event => {
      const state = event.observation.state;
      const next = state === 'playing' || state === 'buffering' || state === 'loading';
      if (next !== activeMpvPlayback) {
        activeMpvPlayback = next;
        notifyPlaybackState();
      }
    });
    return player;
  },
});

// Portico Account sign-in by a code approved in the browser; uses Rust opener so WKWebView/WebKitGTK never popup-blocks it.
installPorticoCodeSignIn((signal, onCode) =>
  signInWithCode(
    invoke,
    url => invoke<void>('open_external_url', {url}),
    {name: `Portico Desktop on ${desktop.label}`, kind: 'desktop'},
    signal,
    {onCode},
  ),
);

// Clean up local downloads when the person asked for that on signing out.
registerSignOutDownloadsCleanup(async ({serverId, profileId, removeDownloads}) => {
  if (!removeDownloads) return;
  await invoke('downloads_remove_scope', {serverId, profileId: profileId ?? null}).catch(() => {});
});

// Keep the unreachable-launch offline downloads port in step with sign-in, profile switches, and sign-out.
// Strictly enforce PIN-lock protection offline: only a remembered sign-in or confirmed PIN-free profile
// may expose its offline downloads on cold launch when the server is unreachable.
const readCurrentViewer = async () => {
  const [last, selected] = await Promise.all([
    browserViewerStorage.read().catch(() => null),
    browserAppSessions().selected().catch(() => undefined),
  ]);
  if (!last || !selected) return null;
  const session = selected.connection.session;
  if (
    session.viewer.serverId !== last.session.viewer.serverId ||
    session.viewer.profileId !== last.session.viewer.profileId ||
    session.sessionFamilyId !== last.session.sessionFamilyId
  ) {
    return null;
  }
  const isRemembered = rememberedFor(selected.remembered, {
    familyId: session.sessionFamilyId,
    profileId: session.viewer.profileId,
  });
  if (!isRemembered && selected.profilePinRequired !== false) return null;
  return {serverId: last.session.viewer.serverId, profileId: last.session.viewer.profileId};
};
// Read once before subscribing so viewer-selection-storage registers its own clear listener first.
const initialViewer = await readCurrentViewer();
const offlineLifecycle = bindOfflineDownloadsLifecycle({
  invoke,
  readViewer: readCurrentViewer,
  observeChanges: observeBrowserSessionChanges,
  install: installOfflineDownloads,
  clear: clearOfflineDownloads,
});
await offlineLifecycle.sync(initialViewer);

// Downloads are kept in the app and play with no server.
installSavedDownloadsBinder(desktopDownloads(invoke, {
  onViewerBound: scope => { void offlineLifecycle.sync(scope); },
  openBook: async itemId => {
    const {router} = await import('../../../web/src/router.tsx');
    await router.navigate({to: '/read/$itemId', params: {itemId}});
  },
}));
installAppKeptDownloads(downloadReady);

await import('../../../web/src/main.tsx');

const {router} = await import('../../../web/src/router.tsx');
const subscribeDesktopNavigation = (listener: () => void) => {
  const offRouter = router.subscribe('onResolved', listener);
  playbackStateListeners.add(listener);
  return () => {
    offRouter();
    playbackStateListeners.delete(listener);
  };
};

mountDesktopUpdaterBanner(desktopUpdater, {
  isPlaybackActive,
  subscribeNavigation: subscribeDesktopNavigation,
});
mountDesktopHtpcRuntime(desktopHtpc, {
  playback: {
    isPlaybackActive,
    togglePlayPause: () => {
      if (!activeMpvPlayer || activeMpvPlayer.loaded === 0) return false;
      const state = activeMpvPlayer.observe().state;
      if (state === 'playing' || state === 'buffering') activeMpvPlayer.pause();
      else activeMpvPlayer.play();
      return true;
    },
    seekByMs: deltaMs => {
      if (!activeMpvPlayer || activeMpvPlayer.loaded === 0) return false;
      activeMpvPlayer.seek(Math.max(0, activeMpvPlayer.observe().positionMs + deltaMs));
      return true;
    },
  },
  onBack: () => {
    router.history.back();
  },
  subscribeNavigation: subscribeDesktopNavigation,
});
void desktopUpdater.start();
