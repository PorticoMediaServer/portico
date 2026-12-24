import {releaseQuietly} from '../../../packages/client-core/src/cleanup.ts';
import {
  describeUpdateError,
  formatUpdateBytes,
  isDomPlaybackActive,
  isUpdateDismissed,
  type DesktopUpdater,
  type DesktopUpdaterSnapshot,
  type UpdateChannel,
  type UpdateState,
} from './updater.ts';

export type BannerMountOptions = Readonly<{
  doc?: Document;
  win?: Window;
  isPlaybackActive?: () => boolean;
  getPathname?: () => string;
  subscribeNavigation?: (listener: () => void) => () => void;
}>;

export type BannerViewMode = 'hidden' | 'banner' | 'settings-pill';

/** Decides whether the floating Desktop updater UI should display a full update banner,
 * a compact Settings/About channel & check pill, or remain completely hidden. */
export function resolveBannerViewMode(
  snap: DesktopUpdaterSnapshot,
  context: Readonly<{playbackActive: boolean; booting: boolean; pathname: string}>,
): BannerViewMode {
  if (context.booting || !snap.state) return 'hidden';
  if (context.playbackActive) return 'hidden';

  const st = snap.state;
  const dismissed = isUpdateDismissed(st);
  const hasActionableUpdate =
    !dismissed &&
    (st.phase === 'ready' ||
      st.phase === 'available' ||
      st.phase === 'downloading' ||
      st.phase === 'verifying' ||
      st.phase === 'installing' ||
      st.phase === 'manual-required');
  if (hasActionableUpdate || snap.userInitiatedError !== null) {
    return 'banner';
  }
  if (context.pathname.startsWith('/settings') || context.pathname.startsWith('/about')) {
    return 'settings-pill';
  }
  return 'hidden';
}

function primaryActionLabel(state: UpdateState): string {
  switch (state.phase) {
    case 'ready':
      return state.installMode === 'manual' ? 'Install Update' : 'Update & Restart';
    case 'available':
      return state.installMode === 'manual' ? 'Download Update' : 'Download & Install';
    case 'manual-required':
      return 'Open Installer';
    case 'error':
      return 'Try Again';
    default:
      return 'Check for Updates';
  }
}

function channelLabel(channel: UpdateChannel): string {
  return channel === 'nightly' ? 'Nightly' : 'Stable';
}

function bannerHeadline(state: UpdateState, userError: string | null): string {
  if (userError) return 'Update check failed';
  const version = state.available?.version ? `v${state.available.version}` : '';
  switch (state.phase) {
    case 'ready':
      return `Portico ${version} ready to install`.trim();
    case 'available':
      return `Portico ${version} available`.trim();
    case 'downloading':
      return `Downloading Portico ${version}…`.trim();
    case 'verifying':
      return `Verifying Portico ${version}…`.trim();
    case 'installing':
      return `Installing Portico ${version}…`.trim();
    case 'manual-required':
      return `Portico ${version} verified`.trim();
    default:
      return 'Portico Desktop Updates';
  }
}

function bannerDetail(state: UpdateState, userError: string | null): string {
  if (userError) return describeUpdateError(userError);
  switch (state.phase) {
    case 'downloading': {
      const p = state.progress;
      if (p && p.totalBytes > 0) {
        const pct = Math.min(100, Math.round((p.downloadedBytes / p.totalBytes) * 100));
        return `${pct}% · ${formatUpdateBytes(p.downloadedBytes)} of ${formatUpdateBytes(p.totalBytes)}`;
      }
      return 'Downloading signed release package…';
    }
    case 'verifying':
      return 'Checking Ed25519 release signature and SHA-256 digest…';
    case 'installing':
      return 'Applying verified update and restarting Portico…';
    case 'ready':
      return state.installMode === 'manual'
        ? 'Verified against the release signing key. Open the package to finish upgrading.'
        : 'Downloaded and verified. Restart whenever you are ready.';
    case 'available':
      return 'Verified release manifest. Ready to download.';
    case 'manual-required':
      return state.verifiedPath
        ? `Opened verified package: ${state.verifiedPath}`
        : 'Verified package is ready in your updates cache.';
    default:
      return '';
  }
}

/**
 * Mounts the non-intrusive Aperture-styled Desktop update notification banner and Settings/About
 * channel switcher onto `document.body`. Uses `.textContent` exclusively and CSS classes from
 * `updater-banner.css` (zero inline `<style>` elements, compliant with strict Tauri CSP).
 */
export function mountDesktopUpdaterBanner(
  updater: DesktopUpdater,
  options: BannerMountOptions = {},
): () => void {
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!doc?.body) return () => {};

  const isPlaybackActive = options.isPlaybackActive ?? (() => isDomPlaybackActive(doc));
  const getPathname = options.getPathname ?? (() => win?.location?.pathname ?? '/');

  const host = doc.createElement('aside');
  host.className = 'portico-desktop-update-host';
  host.setAttribute('aria-live', 'polite');
  host.setAttribute('aria-label', 'Portico Desktop Updates');
  host.hidden = true;
  doc.body.appendChild(host);

  let drawerOpen = false;

  const makeButton = (label: string, className: string, onClick: () => void, disabled = false): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.disabled = disabled;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const makeChannelSwitch = (state: UpdateState, busy: boolean): HTMLElement => {
    const wrap = doc.createElement('div');
    wrap.className = 'portico-desktop-update-channels';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Update channel');
    for (const channel of ['stable', 'nightly'] as const) {
      const active = state.prefs.channel === channel;
      const btn = makeButton(
        channelLabel(channel),
        active ? 'portico-desktop-update-chip is-active' : 'portico-desktop-update-chip',
        () => {
          if (!active && !busy) void updater.setPrefs({channel});
        },
        busy,
      );
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      wrap.appendChild(btn);
    }
    return wrap;
  };

  const render = () => {
    const snap = updater.getSnapshot();
    const booting = Boolean(doc.getElementById('boot'));
    const mode = resolveBannerViewMode(snap, {
      playbackActive: isPlaybackActive(),
      booting,
      pathname: getPathname(),
    });
    host.replaceChildren();
    if (mode === 'hidden' || !snap.state) {
      host.hidden = true;
      return;
    }

    const st = snap.state;
    host.hidden = false;

    if (mode === 'settings-pill') {
      const card = doc.createElement('div');
      card.className = drawerOpen ? 'portico-desktop-update-card is-compact' : 'portico-desktop-update-pill';

      if (!drawerOpen) {
        const trigger = makeButton(
          `Updates · ${channelLabel(st.prefs.channel)}`,
          'portico-desktop-update-pill-btn',
          () => {
            drawerOpen = true;
            render();
          },
        );
        card.appendChild(trigger);
        host.appendChild(card);
        return;
      }

      const header = doc.createElement('div');
      header.className = 'portico-desktop-update-header';
      const title = doc.createElement('strong');
      title.className = 'portico-desktop-update-title';
      title.textContent = st.isDevBuild ? 'Desktop Updates (Dev)' : `Desktop v${st.currentVersion}`;
      const closeBtn = makeButton('×', 'portico-desktop-update-close', () => {
        drawerOpen = false;
        render();
      });
      closeBtn.setAttribute('aria-label', 'Close update panel');
      header.append(title, closeBtn);
      card.appendChild(header);

      const statusLine = doc.createElement('p');
      statusLine.className = 'portico-desktop-update-detail';
      statusLine.textContent = snap.busy
        ? 'Checking GitHub Releases…'
        : st.phase === 'up-to-date'
          ? 'You are on the latest verified release.'
          : st.isDevBuild
            ? 'Automatic updates are disabled on local development builds.'
            : `Signed updates via ${channelLabel(st.prefs.channel)} channel.`;
      card.appendChild(statusLine);

      card.appendChild(makeChannelSwitch(st, snap.busy));

      const toggles = doc.createElement('div');
      toggles.className = 'portico-desktop-update-toggles';
      const addToggle = (labelText: string, checked: boolean, onToggle: (next: boolean) => void) => {
        const label = doc.createElement('label');
        label.className = 'portico-desktop-update-toggle';
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.checked = checked;
        input.disabled = snap.busy;
        input.addEventListener('change', () => onToggle(input.checked));
        const span = doc.createElement('span');
        span.textContent = labelText;
        label.append(input, span);
        toggles.appendChild(label);
      };
      addToggle('Check automatically', st.prefs.autoCheck, next => {
        void updater.setPrefs({autoCheck: next}, {recheckOnChannelChange: false});
      });
      if (st.installMode !== 'manual') {
        addToggle('Download updates automatically', st.prefs.autoInstall, next => {
          void updater.setPrefs({autoInstall: next}, {recheckOnChannelChange: false});
        });
      }
      card.appendChild(toggles);

      const actions = doc.createElement('div');
      actions.className = 'portico-desktop-update-actions';
      actions.appendChild(
        makeButton(
          snap.busy ? 'Checking…' : 'Check now',
          'portico-desktop-update-primary',
          () => {
            void updater.check({userInitiated: true});
          },
          snap.busy || st.isDevBuild,
        ),
      );
      card.appendChild(actions);
      host.appendChild(card);
      return;
    }

    // Full non-intrusive Aperture update banner.
    const card = doc.createElement('div');
    card.className = 'portico-desktop-update-card';

    const header = doc.createElement('div');
    header.className = 'portico-desktop-update-header';

    const titleWrap = doc.createElement('div');
    titleWrap.className = 'portico-desktop-update-title-wrap';
    const title = doc.createElement('strong');
    title.className = 'portico-desktop-update-title';
    title.textContent = bannerHeadline(st, snap.userInitiatedError);
    titleWrap.appendChild(title);

    if (st.available?.prerelease) {
      const badge = doc.createElement('span');
      badge.className = 'portico-desktop-update-badge';
      badge.textContent = 'Nightly';
      titleWrap.appendChild(badge);
    }
    header.appendChild(titleWrap);

    const dismissible = st.phase !== 'downloading' && st.phase !== 'verifying' && st.phase !== 'installing';
    if (dismissible) {
      const dismissBtn = makeButton('×', 'portico-desktop-update-close', () => {
        if (st.available) {
          void updater.dismissCurrent();
        } else {
          void updater.refresh();
        }
      });
      dismissBtn.setAttribute('aria-label', 'Dismiss update notification');
      header.appendChild(dismissBtn);
    }
    card.appendChild(header);

    const detailText = bannerDetail(st, snap.userInitiatedError);
    if (detailText) {
      const detail = doc.createElement('p');
      detail.className = 'portico-desktop-update-detail';
      detail.textContent = detailText;
      card.appendChild(detail);
    }

    if (st.phase === 'downloading' && st.progress && st.progress.totalBytes > 0) {
      const pct = Math.min(100, Math.round((st.progress.downloadedBytes / st.progress.totalBytes) * 100));
      const track = doc.createElement('div');
      track.className = 'portico-desktop-update-progress';
      const bar = doc.createElement('div');
      bar.className = 'portico-desktop-update-progress-bar';
      bar.style.width = `${pct}%`;
      track.appendChild(bar);
      card.appendChild(track);
    }

    const footer = doc.createElement('div');
    footer.className = 'portico-desktop-update-footer';
    footer.appendChild(makeChannelSwitch(st, snap.busy));

    const actions = doc.createElement('div');
    actions.className = 'portico-desktop-update-actions';

    if (st.available?.releaseUrl && /^https:\/\//i.test(st.available.releaseUrl)) {
      actions.appendChild(
        makeButton('Notes', 'portico-desktop-update-secondary', () => {
          void updater.openReleaseNotes();
        }),
      );
    }

    if (
      st.phase === 'ready' ||
      st.phase === 'available' ||
      st.phase === 'manual-required' ||
      snap.userInitiatedError !== null
    ) {
      actions.appendChild(
        makeButton(
          primaryActionLabel(snap.userInitiatedError ? {...st, phase: 'error'} : st),
          'portico-desktop-update-primary',
          () => {
            if (snap.userInitiatedError !== null || st.phase === 'error') {
              void updater.check({userInitiated: true});
            } else {
              void updater.install();
            }
          },
          snap.busy,
        ),
      );
    }

    footer.appendChild(actions);
    card.appendChild(footer);
    host.appendChild(card);
  };

  const unsubscribe = updater.subscribe(render);

  const onRouteOrMedia = () => render();
  const cleanupFns: Array<() => void> = [unsubscribe];

  if (options.subscribeNavigation) {
    cleanupFns.push(options.subscribeNavigation(onRouteOrMedia));
  }
  if (win?.addEventListener) {
    win.addEventListener('popstate', onRouteOrMedia);
    win.addEventListener('hashchange', onRouteOrMedia);
    cleanupFns.push(() => {
      win.removeEventListener('popstate', onRouteOrMedia);
      win.removeEventListener('hashchange', onRouteOrMedia);
    });
  }
  if (doc.addEventListener) {
    for (const evt of ['play', 'pause', 'ended', 'fullscreenchange'] as const) {
      doc.addEventListener(evt, onRouteOrMedia, true);
    }
    cleanupFns.push(() => {
      for (const evt of ['play', 'pause', 'ended', 'fullscreenchange'] as const) {
        doc.removeEventListener(evt, onRouteOrMedia, true);
      }
    });
  }

  // Re-evaluate once the boot screen leaves the DOM.
  let observer: MutationObserver | undefined;
  if (typeof MutationObserver !== 'undefined' && doc.body) {
    observer = new MutationObserver(() => render());
    observer.observe(doc.body, {childList: true});
    cleanupFns.push(() => observer?.disconnect());
  }

  render();

  return () => {
    for (const fn of cleanupFns) {
      releaseQuietly('desktopUpdaterBanner.cleanup', fn);
    }
    releaseQuietly('desktopUpdaterBanner.removeHost', () => host.remove());
  };
}
