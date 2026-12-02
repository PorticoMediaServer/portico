// The desktop app's entry: installs native Desktop identity, settings, mpv, Portico code sign-in,
// and offline downloads before booting the shared web app.
import {invoke} from '@tauri-apps/api/core';
import {installPlaybackEnvironment} from '../../../web/src/platform/playback/environment.ts';
import {browserClientProfile} from '../../../web/src/platform/playback/client-profile.ts';
import {installPlatformInstallationProvider} from '../../../web/src/platform/installation-provider.ts';
import {installSettingsPlatform} from '../../../web/src/platform/settings-platform.ts';
import {MpvPlayer, withDesktopMpv} from './mpv-player.ts';
import {installPorticoCodeSignIn} from '../../../web/src/platform/portico-code-sign-in.ts';
import {signInWithCode} from './portico-code.ts';
import {installSavedDownloadsBinder} from '../../../web/src/screens/saved/native-binding.ts';
import {bindOfflineDownloadsLifecycle, desktopDownloads, downloadReady} from './downloads.ts';
import {clearOfflineDownloads, installOfflineDownloads} from '../../../web/src/shell/offline-downloads.ts';
import {browserViewerStorage} from '../../../web/src/platform/viewer-selection-storage.ts';
import {observeBrowserSessionChanges} from '../../../web/src/platform/server-connections.ts';
import {installAppKeptDownloads} from '../../../web/src/platform/browser-download.ts';
import {desktopInstallationIdentity, desktopSettingsPlatform, detectDesktopOs, withDesktopIdentity} from './desktop-platform.ts';

const desktop = detectDesktopOs();
const appVersion = import.meta.env.VITE_APP_VERSION ?? '';

// Native Desktop installation identity & settings platform (installed before main.tsx boots).
installPlatformInstallationProvider(() => desktopInstallationIdentity(appVersion, {system: desktop}));
installSettingsPlatform(desktopSettingsPlatform(invoke, desktop.os));

installPlaybackEnvironment({
  // mpv is declared only where it runs, so a computer without it keeps being sent what its web view plays.
  capabilities: async () => {
    const [document, mpv] = await Promise.all([browserClientProfile(true), invoke<boolean>('mpv_available').catch(() => false)]);
    const desktopDoc = withDesktopIdentity(document, desktop.os, appVersion);
    return mpv ? withDesktopMpv(desktopDoc) : desktopDoc;
  },
  secondEngine: ({resolveUrl, currentTitle}) => new MpvPlayer(invoke, resolveUrl, currentTitle),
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

// Keep the unreachable-launch offline downloads port in step with sign-in, profile switches, and sign-out.
const readCurrentViewer = async () => {
  const last = await browserViewerStorage.read().catch(() => null);
  return last ? {serverId: last.session.viewer.serverId, profileId: last.session.viewer.profileId} : null;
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

// Downloads are kept in the app and play with no server (downloads rule 3).
installSavedDownloadsBinder(desktopDownloads(invoke, {
  onViewerBound: scope => { void offlineLifecycle.sync(scope); },
  openBook: async itemId => {
    const {router} = await import('../../../web/src/router.tsx');
    await router.navigate({to: '/read/$itemId', params: {itemId}});
  },
}));
installAppKeptDownloads(downloadReady);

await import('../../../web/src/main.tsx');
