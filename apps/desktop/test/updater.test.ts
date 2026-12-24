import assert from 'node:assert/strict';
import test from 'node:test';
import {createManualScheduler} from '../../../packages/client-core/src/timer.ts';
import {desktopSettingsPlatform} from '../src/desktop-platform.ts';
import {
  createDesktopUpdater,
  describeUpdateError,
  formatUpdateBytes,
  isUpdateDismissed,
  type UpdatePrefsPatch,
  type UpdateState,
} from '../src/updater.ts';
import {mountDesktopUpdaterBanner, resolveBannerViewMode} from '../src/updater-banner.ts';

function makeState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    currentVersion: '0.1.0',
    isDevBuild: false,
    platform: 'windows-x64',
    installMode: 'silent',
    prefs: {
      channel: 'stable',
      autoCheck: true,
      autoInstall: true,
    },
    phase: 'idle',
    ...overrides,
  };
}

type FakeElement = {
  tagName: string;
  className: string;
  textContent: string;
  hidden: boolean;
  type: string;
  disabled: boolean;
  checked: boolean;
  style: Record<string, string>;
  attributes: Map<string, string>;
  children: FakeElement[];
  listeners: Map<string, Array<() => void>>;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: FakeElement): FakeElement;
  append(...children: FakeElement[]): void;
  replaceChildren(...children: FakeElement[]): void;
  addEventListener(event: string, cb: () => void): void;
  remove(): void;
  click(): void;
};

function createFakeDom(bootPresent = false) {
  const makeEl = (tag: string): FakeElement => {
    const el: FakeElement = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      hidden: false,
      type: '',
      disabled: false,
      checked: false,
      style: {},
      attributes: new Map(),
      children: [],
      listeners: new Map(),
      setAttribute(name, value) { this.attributes.set(name, value); },
      getAttribute(name) { return this.attributes.get(name) ?? null; },
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      addEventListener(event, cb) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      },
      remove() {
        const idx = body.children.indexOf(el);
        if (idx >= 0) body.children.splice(idx, 1);
      },
      click() {
        if (this.disabled) return;
        for (const cb of this.listeners.get('click') ?? []) cb();
      },
    };
    return el;
  };
  const body = makeEl('body');
  let hasBoot = bootPresent;
  const doc = {
    body,
    fullscreenElement: null,
    createElement: makeEl,
    getElementById: (id: string) => (id === 'boot' && hasBoot ? ({id: 'boot'} as unknown as HTMLElement) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Document;

  const findAll = (root: FakeElement, pred: (el: FakeElement) => boolean): FakeElement[] => {
    const out: FakeElement[] = [];
    if (pred(root)) out.push(root);
    for (const child of root.children) out.push(...findAll(child, pred));
    return out;
  };

  return {
    doc,
    body,
    setBoot: (next: boolean) => { hasBoot = next; },
    findAll: (pred: (el: FakeElement) => boolean) => findAll(body, pred),
  };
}

test('createDesktopUpdater runs startup and periodic checks, respects playback, and handles prefs', async () => {
  const scheduler = createManualScheduler(0);
  let state = makeState();
  let playing = true;
  const calls: Array<{cmd: string; args?: Record<string, unknown>}> = [];

  const invoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({cmd, args});
    if (cmd === 'desktop_updates_get_state') return state as T;
    if (cmd === 'desktop_updates_set_prefs') {
      const patch = (args?.patch ?? {}) as UpdatePrefsPatch;
      state = {
        ...state,
        prefs: {
          channel: patch.channel ?? state.prefs.channel,
          autoCheck: patch.autoCheck ?? state.prefs.autoCheck,
          autoInstall: patch.autoInstall ?? state.prefs.autoInstall,
          ...(patch.dismissedVersion === null
            ? {}
            : patch.dismissedVersion !== undefined
              ? {dismissedVersion: patch.dismissedVersion}
              : state.prefs.dismissedVersion
                ? {dismissedVersion: state.prefs.dismissedVersion}
                : {}),
        },
      };
      return state as T;
    }
    if (cmd === 'desktop_updates_check') {
      const download = args?.downloadIfAvailable === true;
      state = {
        ...state,
        phase: download ? 'ready' : 'available',
        available: {
          version: '0.2.0',
          tag: 'v0.2.0',
          name: 'Portico 0.2.0',
          notes: 'New features',
          releaseUrl: 'https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0',
          publishedAt: '2026-12-23T00:00:00Z',
          prerelease: false,
          assetName: 'Portico-Desktop-Windows-x64.exe',
          assetBytes: 40_000_000,
          assetSha256: 'a'.repeat(64),
        },
        ...(download ? {verifiedPath: '/cache/updates/0.2.0/Portico-Desktop-Windows-x64.exe'} : {}),
      };
      return state as T;
    }
    if (cmd === 'desktop_updates_install') {
      state = {...state, phase: 'installing'};
      return state as T;
    }
    return undefined as T;
  };

  const updater = createDesktopUpdater(invoke, {
    scheduler,
    startupDelayMs: 5_000,
    checkIntervalMs: 60_000,
    isPlaybackActive: () => playing,
  });

  await updater.start();
  assert.equal(updater.getSnapshot().state?.phase, 'idle');

  // Startup background check runs after delay; while playing, does NOT auto-download.
  await scheduler.advance(5_000);
  const firstCheck = calls.find(c => c.cmd === 'desktop_updates_check');
  assert.ok(firstCheck);
  assert.equal(firstCheck.args?.downloadIfAvailable, false);
  assert.equal(updater.getSnapshot().state?.phase, 'available');

  // Once playback stops, next periodic check downloads and stages the verified update.
  playing = false;
  await scheduler.advance(60_000);
  const secondCheck = calls.filter(c => c.cmd === 'desktop_updates_check')[1];
  assert.equal(secondCheck?.args?.downloadIfAvailable, true);
  assert.equal(updater.getSnapshot().state?.phase, 'ready');

  // Switching to nightly persists channel and triggers a re-check on the new channel.
  await updater.setPrefs({channel: 'nightly'});
  assert.equal(updater.getSnapshot().state?.prefs.channel, 'nightly');
  assert.equal(calls.filter(c => c.cmd === 'desktop_updates_check').length, 3);

  // Dismissing current version persists dismissedVersion without re-checking.
  await updater.dismissCurrent();
  assert.equal(isUpdateDismissed(updater.getSnapshot().state), true);
  assert.equal(calls.filter(c => c.cmd === 'desktop_updates_check').length, 3);

  // 1-click install invokes desktop_updates_install.
  await updater.install();
  assert.equal(updater.getSnapshot().state?.phase, 'installing');

  // Release notes open via validated external URL command.
  await updater.openReleaseNotes();
  assert.ok(calls.some(c => c.cmd === 'open_external_url' && c.args?.url === 'https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0'));

  updater.stop();
});

test('dev builds skip automatic background checks and never surface background errors', async () => {
  const scheduler = createManualScheduler(0);
  const calls: string[] = [];
  const devState = makeState({currentVersion: '0.0.0', isDevBuild: true});
  const updater = createDesktopUpdater(
    async <T,>(cmd: string): Promise<T> => {
      calls.push(cmd);
      if (cmd === 'desktop_updates_get_state') return devState as T;
      throw new Error('network_unreachable');
    },
    {scheduler, startupDelayMs: 1_000, checkIntervalMs: 10_000},
  );
  await updater.start();
  await scheduler.advance(25_000);
  assert.deepEqual(calls, ['desktop_updates_get_state']);
  assert.equal(updater.getSnapshot().userInitiatedError, null);
  updater.stop();
});

test('desktopSettingsPlatform reflects updater facts.update and restartToUpdate', async () => {
  let state = makeState({phase: 'up-to-date'});
  let installed = false;
  const invoke = async <T,>(cmd: string): Promise<T> => {
    if (cmd === 'desktop_updates_get_state') return state as T;
    if (cmd === 'desktop_updates_check') {
      state = makeState({phase: 'ready'});
      return state as T;
    }
    if (cmd === 'desktop_updates_install') {
      installed = true;
      state = makeState({phase: 'installing'});
      return state as T;
    }
    return undefined as T;
  };
  const updater = createDesktopUpdater(invoke);
  await updater.refresh();

  const platform = desktopSettingsPlatform(invoke, 'macos', {
    storage: {getItem: () => null, setItem: () => {}},
    getIdentity: () => ({
      installationId: '12345678-1234-4123-8123-1234567890ab',
      name: 'Portico Desktop on macOS',
      platform: 'macos',
      app: 'Portico Desktop',
      appVersion: '0.1.0',
    }),
    updates: updater,
  });

  assert.equal(platform.device?.getSnapshot().facts.update, 'up-to-date');
  await updater.check({userInitiated: true});
  assert.equal(platform.device?.getSnapshot().facts.update, 'ready');
  await platform.device?.restartToUpdate?.();
  assert.equal(installed, true);
  updater.stop();
});

test('updater banner stays hidden during boot/playback, renders Update & Restart, and switches channels', async () => {
  let state = makeState({
    phase: 'ready',
    available: {
      version: '0.2.0',
      tag: 'v0.2.0',
      name: 'Portico 0.2.0',
      notes: '',
      releaseUrl: 'https://github.com/PorticoMediaServer/portico/releases/tag/v0.2.0',
      publishedAt: '2026-12-23T00:00:00Z',
      prerelease: false,
      assetName: 'Portico-Desktop-Windows-x64.exe',
      assetBytes: 10_000_000,
      assetSha256: 'b'.repeat(64),
    },
  });
  let installClicked = false;
  let playbackActive = false;
  let pathname = '/';
  let navListener: (() => void) | undefined;

  const invoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === 'desktop_updates_get_state') return state as T;
    if (cmd === 'desktop_updates_set_prefs') {
      const patch = (args?.patch ?? {}) as UpdatePrefsPatch;
      state = {
        ...state,
        prefs: {
          ...state.prefs,
          ...(patch.channel ? {channel: patch.channel} : {}),
          ...(patch.dismissedVersion !== undefined && patch.dismissedVersion !== null
            ? {dismissedVersion: patch.dismissedVersion}
            : {}),
        },
      };
      return state as T;
    }
    if (cmd === 'desktop_updates_check') return state as T;
    if (cmd === 'desktop_updates_install') {
      installClicked = true;
      state = {...state, phase: 'installing'};
      return state as T;
    }
    return undefined as T;
  };

  const updater = createDesktopUpdater(invoke);
  await updater.refresh();

  const dom = createFakeDom(true);
  const unmount = mountDesktopUpdaterBanner(updater, {
    doc: dom.doc,
    isPlaybackActive: () => playbackActive,
    getPathname: () => pathname,
    subscribeNavigation: listener => {
      navListener = listener;
      return () => { navListener = undefined; };
    },
  });

  // Hidden while boot screen is present.
  const host = dom.body.children[0]!;
  assert.equal(host.hidden, true);

  // Visible once boot screen disappears.
  dom.setBoot(false);
  navListener?.();
  assert.equal(host.hidden, false);
  const primaryBtn = dom.findAll(el => el.className === 'portico-desktop-update-primary')[0];
  assert.equal(primaryBtn?.textContent, 'Update & Restart');

  // Hidden immediately when playback starts so video is never obstructed.
  playbackActive = true;
  navListener?.();
  assert.equal(host.hidden, true);

  // Reappears when playback pauses/stops.
  playbackActive = false;
  navListener?.();
  assert.equal(host.hidden, false);

  // Clicking Nightly chip switches channel via IPC.
  const nightlyBtn = dom.findAll(el => el.textContent === 'Nightly')[0];
  assert.ok(nightlyBtn);
  nightlyBtn.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(updater.getSnapshot().state?.prefs.channel, 'nightly');

  // Clicking Update & Restart triggers desktop_updates_install.
  const restartBtn = dom.findAll(el => el.className === 'portico-desktop-update-primary')[0];
  restartBtn?.click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(installClicked, true);

  // When up-to-date, banner hides on home and shows compact pill on /settings.
  assert.equal(
    resolveBannerViewMode(
      {state: makeState({phase: 'up-to-date'}), busy: false, userInitiatedError: null},
      {playbackActive: false, booting: false, pathname: '/'},
    ),
    'hidden',
  );
  assert.equal(
    resolveBannerViewMode(
      {state: makeState({phase: 'up-to-date'}), busy: false, userInitiatedError: null},
      {playbackActive: false, booting: false, pathname: '/settings'},
    ),
    'settings-pill',
  );

  pathname = '/settings';
  state = makeState({phase: 'up-to-date'});
  await updater.refresh();
  assert.equal(host.hidden, false);
  const pillBtn = dom.findAll(el => el.className === 'portico-desktop-update-pill-btn')[0];
  assert.equal(pillBtn?.textContent, 'Updates · Stable');

  unmount();
  updater.stop();
});

test('error descriptions and byte formatting produce clear user-facing copy', () => {
  assert.match(describeUpdateError('invalid_signature'), /signature/i);
  assert.match(describeUpdateError('checksum_mismatch'), /SHA-256/i);
  assert.match(describeUpdateError('http_503'), /503/);
  assert.equal(formatUpdateBytes(512), '512 B');
  assert.equal(formatUpdateBytes(2048), '2.0 KB');
  assert.equal(formatUpdateBytes(5 * 1024 * 1024), '5.0 MB');
});
