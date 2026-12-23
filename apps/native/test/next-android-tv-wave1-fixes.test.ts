// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import * as registryModule from '../src-next/kit/focus/registry';
import * as focusModel from '../src-next/shell/tv-focus';
import {createTheme} from '../src-next/kit/theme';
import {defaultI18n} from '../../../packages/i18n/src';
import * as tvSettingsFocus from '../src-next/screens/settings-live/tv-settings-focus';
import * as settingsStructure from '../../../packages/client-core/src/presentation/settings-structure';
import * as settingsSpec from '../../../packages/client-core/src/presentation/settings-spec';
import * as settingsBindings from '../../../packages/client-core/src/presentation/settings-bindings';
import * as keyboardModel from '../src-next/screens/search/keyboard';
import * as tvProfileReturn from '../src-next/shell/tv-profile-return.ts';

const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
const ids = focusModel.tvFocusIds(authority);

test('Reanimated disables FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS and TVControlLabel skips no-op mount animations', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(
    pkg.reanimated?.staticFeatureFlags?.FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS,
    false,
    'FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS must be false to avoid _syncStylePropsBackToReact setState loops on TV',
  );

  const timingCalls: number[] = [];
  const theme = createTheme({isTV: true, width: 1920});
  const {TVControlLabel} = await screenModule(new URL('../src-next/kit/player/TVControlLabel.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (v: number) => React.useRef({value: v}).current,
      useAnimatedStyle: (fn: () => unknown) => fn(),
      withTiming: (target: number) => {timingCalls.push(target); return target;},
      cancelAnimation: () => {},
    },
    '../../kit/theme': {useTheme: () => theme, textLines: () => ({numberOfLines: 1})},
    '../../kit/useMotion': {useMotion: () => ({timing: () => ({duration: 120})})},
  });

  let focused = false;
  const host = createFabricHookHost(() => TVControlLabel({focused, label: 'Options', children: 'child'}));
  try {
    await act(async () => {await host.mount();});
    assert.deepEqual(timingCalls, [], 'mounting hidden TVControlLabel must not schedule a no-op withTiming(0)');

    focused = true;
    await act(async () => {await host.rerender();});
    assert.deepEqual(timingCalls, [1], 'focusing TVControlLabel animates opacity to 1');

    focused = false;
    await act(async () => {await host.rerender();});
    assert.deepEqual(timingCalls, [1, 0], 'blurring TVControlLabel animates opacity back to 0');
  } finally {
    await host.unmount();
  }
});

test('TV Settings Search reactively binds matchRegions and ignores spurious right-pane / busy / post-modal focus drops', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const registry = registryModule.createFocusRegistry();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const rafQueue: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {rafQueue.push(cb); return rafQueue.length;};
  globalThis.cancelAnimationFrame = () => {};

  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()!(0);
  };

  try {
    const {useSettingsPage} = await screenModule(new URL('../src-next/pages/shared/settings/useSettingsPage.ts', import.meta.url), {
      react: {...React, default: React},
      'react-native': {
        AppState: {addEventListener: () => ({remove() {}})},
        Keyboard: {dismiss() {}},
        NativeModules: {},
        Platform: {OS: 'android', isTV: true},
      },
      '../../../../../../packages/client-core/src/owner-settings-policy': {readOwnerAwayLimit: async () => ({value: undefined})},
      '../../../../../../packages/client-core/src/server-admin/server-updates': {readServerUpdates: async () => undefined, updatePillShown: () => false},
      '../../../screens/settings-live/use-tv-voice-search': {useTVVoiceSearch: () => ({start: () => {}, busy: false, field: null})},
      '../../../screens/settings-live/tv-settings-focus': tvSettingsFocus,
      '../../../../../../packages/client-core/src/presentation/settings-structure': settingsStructure,
      '../../../../../../packages/i18n/src': {defaultI18n},
      '../../../kit/theme': {useTheme: () => theme},
      '../../../kit/focus': {...registryModule, useCovered: () => false, useRefusedMove: () => {}, useFocusRegistry: () => registry},
      '../../../shell/tv-focus': focusModel,
      '../../../screens/destinations/useEntryFocus': {useDestinationEntryFocus: () => {}},
      '../../../shell/chrome': {setNativeScreenChromeHidden: () => {}},
      '../../../kit/layout/Screen': {useScreenBack: () => {}, useScreenEntry: () => () => {}},
      '../../../kit/navigation/back': {registerBack: () => () => {}},
      '../../../shell/account': {nativeMenuRouteAvailable: () => true},
      '../../../../../../packages/client-core/src/presentation/settings-bindings': settingsBindings,
      '../../../../../../packages/client-core/src/presentation/settings-spec': settingsSpec,
      '../../../screens/settings-live/live-owner-controller': {NativeLiveOwnerController: class {dispose() {}}},
      '../../../../../../packages/client-core/src/home-selection/list-destinations': {withGuardedRaw: (api: unknown) => api},
      '../../../screens/settings-live/recordings-controller': {createNativeRecordingsController: () => ({dispose() {}})},
      '../../../platform/server-connections': {nativeRouteCrypto: {random: () => new Uint8Array(24)}},
    });

    const controllerListeners = new Set<() => void>();
    let controllerState = {phase: 'ready', busy: false, error: undefined, values: {}};
    const setBusy = (busy: boolean) => {
      controllerState = {...controllerState, busy};
      controllerListeners.forEach(fn => fn());
    };
    const navState = {route: {kind: 'shell', destination: {kind: 'settings'}}, revision: 1};
    const runtimeSnap = {account: {actions: []}, profile: {id: 'prof', name: 'Owner', pinRequired: false}, unreadNotificationCount: 0};
    const props = {
      ports: {
        context: {
          current: () => true,
          authority: () => authority,
          account: {account: {id: 'acc', username: 'owner', role: 'owner', disabled: false}, canManage: true, capabilities: {manageServer: true, managePeople: true, manageSignIn: true}},
          navigation: {subscribe: () => () => {}, getSnapshot: () => navState, isCurrent: () => true, open: () => {}, back: () => {}},
          api: {request: async () => ({})},
        },
        settingsContext: () => ({isPrimary: true, owner: true, capabilities: {manageServer: true}}),
        serverName: () => 'Home',
      },
      controller: {
        subscribe: (fn: () => void) => {controllerListeners.add(fn); return () => controllerListeners.delete(fn);},
        getSnapshot: () => controllerState,
        lifetime: {authority, current: () => true, assert: () => {}, request: async (fn: any) => fn()},
        refresh: async () => {},
      },
      runtime: {
        subscribe: () => () => {},
        getSnapshot: () => runtimeSnap,
        text: defaultI18n,
        reportError: () => {},
        error: () => ({}),
      },
      devicePreferences: {},
    };

    const columnId = ids.surface('settings.pages');
    const searchFieldId = ids.surface('settings.search');
    const playbackRowsId = ids.surface('settings.rows.playback');
    const languagesRowsId = ids.surface('settings.rows.languages');
    const matchPlaybackId = ids.surface('settings.matches.playback');
    const matchQualityId = ids.surface('settings.matches.quality');

    registry.configure({id: columnId, entry: 'profile'});
    registry.attach({regionId: columnId, childId: 'profile'}, {requestTVFocus: () => {}});
    registry.attach({regionId: columnId, childId: 'playback'}, {requestTVFocus: () => {}});
    registry.attach({regionId: columnId, childId: 'languages'}, {requestTVFocus: () => {}});
    registry.configure({id: searchFieldId, entry: 'input'});
    registry.attach({regionId: searchFieldId, childId: 'input'}, {requestTVFocus: () => {}});
    registry.configure({id: playbackRowsId, entry: 'playback.autoplay'});
    registry.attach({regionId: playbackRowsId, childId: 'playback.autoplay'}, {requestTVFocus: () => {}});
    registry.configure({id: languagesRowsId, entry: 'playback.preferredAudioLanguages'});
    registry.attach({regionId: languagesRowsId, childId: 'playback.preferredAudioLanguages'}, {requestTVFocus: () => {}});

    let model: any;
    const host = createFabricHookHost(() => {model = useSettingsPage(props);});
    try {
      await act(async () => {await host.mount();});

      // Settle focus in the right-hand Playback rows.
      await act(async () => {registry.didFocus({regionId: playbackRowsId, childId: 'playback.autoplay'});});
      assert.equal(model.searching, false);

      //  (a): Android TV focus drop onto settings-search while focus came from rows must NOT open search.
      let restoredFocus = false;
      const prevRestore = registry.restore;
      const prevFocus = registry.focus;
      registry.restore = ((addr: any) => {
        if (addr?.regionId === playbackRowsId && addr?.childId === 'playback.autoplay') restoredFocus = true;
        return prevRestore(addr);
      }) as typeof registry.restore;
      registry.focus = ((addr: any) => {
        if (addr?.regionId === playbackRowsId && addr?.childId === 'playback.autoplay') restoredFocus = true;
        return prevFocus(addr);
      }) as typeof registry.focus;

      await act(async () => {
        model.focusSearch();
        flushRaf();
      });
      assert.equal(model.searching, false, 'focus drop from right-pane row must not hijack into search');
      assert.equal(restoredFocus, true, 'focus must be restored back to the right-pane row');

      //  (b): Focus drop during switch save (state.busy === true) even from column must NOT open search.
      await act(async () => {registry.didFocus({regionId: columnId, childId: 'playback'});});
      await act(async () => {setBusy(true);});
      await act(async () => {model.focusSearch();});
      assert.equal(model.searching, false, 'focus drop while saving (state.busy) must not open search');
      await act(async () => {setBusy(false);});

      //  (c): Overlay dismissal holds off spurious Android Modal focus drop beyond 1 frame.
      const releaseOverlay = registry.retain({regionId: playbackRowsId, childId: 'playback.autoplay'});
      await act(async () => {releaseOverlay();});
      await act(async () => {
        flushRaf(); // 1 rAF later, Android TV Modal dismissal still guarded!
        model.focusSearch();
      });
      assert.equal(model.searching, false, 'post-modal dismissal guard must outlast a single animation frame on Android TV');

      // Wait 420ms for post-modal + busy-clear grace windows to expire.
      await new Promise(resolve => setTimeout(resolve, 420));

      //  (d): Focus drop onto settings-search from non-top column items (e.g. Audio & subtitles
      // or Playback on D-pad Right fallback) must NOT open Search — ONLY top item (`orderedPages[0]`) may.
      const topColumnId = model.orderedPages[0].id;
      assert.notEqual(topColumnId, 'languages');
      await act(async () => {registry.didFocus({regionId: columnId, childId: 'languages'});});
      await act(async () => {model.focusSearch(); flushRaf();});
      assert.equal(model.searching, false, 'focus drop from non-top Audio & subtitles sidebar item must not hijack into search');

      await act(async () => {registry.didFocus({regionId: columnId, childId: 'playback'});});
      await act(async () => {model.focusSearch(); flushRaf();});
      assert.equal(model.searching, false, 'focus drop from non-top Playback sidebar item must not hijack into search');

      // Deliberate D-pad Up from the top item of the settings column (`orderedPages[0]`) DOES open TV Settings Search.
      await act(async () => {registry.didFocus({regionId: columnId, childId: topColumnId});});
      await act(async () => {model.focusSearch();});
      assert.equal(model.searching, true, 'deliberate D-pad Up from top item of settings column opens TV Settings Search');

      // Type a query ("play") BEFORE match regions have mounted controls -> matchRegions initially empty.
      await act(async () => {model.setQuery('play');});
      assert.deepEqual(model.matchRegions, [], 'before match controls attach, matchRegions is empty');

      // Now <SettingsPreferences> mounts and attaches controls to the match region -> matchRegions MUST update reactively!
      await act(async () => {
        registry.configure({id: matchPlaybackId, entry: 'playback.autoplay'});
        registry.attach({regionId: matchPlaybackId, childId: 'playback.autoplay'}, {requestTVFocus: () => {}});
        registry.configure({id: matchQualityId}); // empty group stays excluded
      });
      assert.ok(
        model.matchRegions.includes(matchPlaybackId),
        `matchRegions must reactively include ${matchPlaybackId} once controls attach so NativeTVKeyboard rightRegionId updates`,
      );
      assert.ok(!model.matchRegions.includes(matchQualityId), 'empty match group stays excluded');

      //  (e): Selecting a Settings Search match focuses the target row even when Android TV
      // synchronously drops focus onto `settings-search` as the match list unmounts and even when
      // the matched row (e.g. under Advanced) attaches on a later commit!
      const focusedTargets: string[] = [];
      registry.focus = ((addr: any) => {
        if (addr?.regionId && addr?.childId) focusedTargets.push(`${addr.regionId}:${addr.childId}`);
        return prevFocus(addr);
      }) as typeof registry.focus;
      await act(async () => {registry.didFocus({regionId: matchPlaybackId, childId: 'playback.autoplay'});});
      await act(async () => {
        model.openMatch('languages', 'subtitles.fontSize');
      });
      assert.equal(model.searching, false, 'selecting a search match exits TV Settings Search');
      // Simulate Android immediately dropping native focus onto `settings-search` before the target row attaches.
      await act(async () => {
        registry.didFocus({regionId: searchFieldId, childId: 'input'});
        model.focusSearch();
        flushRaf();
      });
      assert.equal(model.searching, false, 'dropped focus onto settings-search during match jump must never reopen search');
      // Now the matched row (e.g. inside Advanced) mounts and attaches on the next commit.
      let matchedRowFocused = false;
      await act(async () => {
        registry.attach({regionId: languagesRowsId, childId: 'subtitles.fontSize'}, {
          requestTVFocus: () => {
            matchedRowFocused = true;
            registry.didFocus({regionId: languagesRowsId, childId: 'subtitles.fontSize'});
          },
        });
        flushRaf();
      });
      assert.equal(matchedRowFocused, true, 'match jump must land native focus on the matched row once attached');
      assert.equal(registry.capture()?.regionId, languagesRowsId);
      assert.equal(registry.capture()?.childId, 'subtitles.fontSize');
      assert.equal(model.searching, false, 'search remains closed after settling on matched row');
    } finally {
      await host.unmount();
    }
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }

  // Also verify NativeTVKeyboard sets entryRegion on its outer FocusRegion.
  const {NativeTVKeyboard} = await screenModule(new URL('../src-next/kit/search/TVKeyboard.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {Focusable: 'Focusable'},
    '../focus': {FocusItem: 'FocusItem', FocusRegion: 'FocusRegion'},
    '../Icon': {Icon: 'Icon'},
    '../browse/presentation': {alpha: () => '#fff', browseType: () => ({})},
    '../theme': {useTheme: () => theme},
    '../focus/useDestinationEntryFocus': {useDestinationEntryFocus: () => {}},
    '../../screens/search/keyboard': keyboardModel,
  });
  let kbTree: any;
  const kbHost = createFabricHookHost(() => {
    kbTree = NativeTVKeyboard({
      id: 'kb',
      value: 'ma',
      onChangeText: () => {},
      activation: {visible: true, intent: 'enter', revision: 1},
      leftRegionId: 'rail',
      rightRegionId: 'settings.matches.playback',
    });
  });
  try {
    await act(async () => {await kbHost.mount();});
    assert.equal(kbTree.props.entryRegion, 'kb.row.0', 'outer TVKeyboard FocusRegion must declare entryRegion to letter grid');
    const lettersRegion = kbTree.props.children[0];
    assert.equal(lettersRegion.props.edges.right, 'settings.matches.playback');
  } finally {
    await kbHost.unmount();
  }
});

test('tvRoutePagesShift keeps full-screen Server Settings flush at x=0 even when opened over Search', async () => {
  const {tvRoutePagesShift} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => ({value: v}), withTiming: (v: number) => v},
    '@portico/design': {layout: {gutter: {tv: 200}}},
    '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../kit/useMotion': {useMotion: () => ({transforms: true, timing: () => ({duration: 0})})},
    '../kit/navigation/back': {registerBack: () => () => {}},
    '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
    '../platform/tv-menu': {useTVMenuCapture: () => {}},
    '../kit/focus': {...registryModule, CoveredLayer: 'CoveredLayer', CoveredSignal: 'CoveredSignal', createTVLayerStack: () => ({dispose() {}}), provideTVPage: () => () => {}, requestNativeFocus: () => false, tvLayerSpecs: () => [], tvPageModal: () => false, tvRouteLayerKeys: () => [], useFocusRegistry: () => registryModule.createFocusRegistry()},
    './tv-focus': focusModel,
    './HomeScreen': {HomeScreen: 'HomeScreen'},
    '../screens/home/home-start': {canYieldTVHomeMenu: () => true, homeStartModel: () => ({}), resolveTVHomeStart: () => ({kind: 'none'})},
    './model': {authorityKey: () => 'k', canOpenLibrary: () => true, mediumRailMetrics: {width: 80}, sameAuthority: () => true, shellLayout: () => ({left: 0, top: 0, width: 1920, height: 1080, scale: 1})},
    './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './TVRail': {TVRail: 'TVRail'},
    './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './tv-profile-return': tvProfileReturn,
    './NativePlaybackLayer': {NativePlaybackLayer: 'NativePlaybackLayer'},
    './UnreachableLine': {ShellUnreachableLine: 'ShellUnreachableLine'},
  });

  assert.equal(tvRoutePagesShift(true, 'route:1', false), true, 'rail-keeping pushed routes shift with the rail');
  assert.equal(tvRoutePagesShift(false, 'page', true), true, 'Search as the active top-level page shifts with the rail');
  assert.equal(tvRoutePagesShift(false, 'route:2', true), false, 'full-screen Server Settings over Search must NOT shift right by 270px');
  assert.equal(tvRoutePagesShift(false, 'route:2', false), false, 'full-screen Server Settings over Home/Settings stays flush at x=0');
});

test('useTVLibrary preserves active Movies tab across Back restore despite Android Frame-0 focus drop on Discover tab', async () => {
  const registry = registryModule.createFocusRegistry();
  const {useTVLibrary} = await screenModule(new URL('../src-next/pages/shared/library/useLibrary.ts', import.meta.url), {
    react: {...React, default: React},
    '@portico/design': {heroSpec: {tvHome: {canvasHeight: 1080, bottomClear: 40}}},
    '../../../../../../packages/client-core/src/presentation/card-shape': {shapeFor: () => 'poster'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/kit-model': {browseToolbarModel: () => ({applied: []})},
    '../../../../../../packages/client-core/src/presentation/library-tabs': {libraryTabs: () => [{id: 'discover', label: 'library.tab.discover'}, {id: 'movies', label: 'library.tab.movies'}]},
    '../../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: () => ''},
    '../../../../../../packages/client-core/src/library-summary': {visibleLibraryCounts: () => []},
    '../../../screens/share/share-actions': {shareLinkActions: () => []},
    '../../../screens/library/model': {nativeLibraryCanSave: () => false, nativeLibraryEntryKey: (e: any) => e.id},
    '../../../screens/library/applied-filters': {libraryAppliedFilters: () => []},
    '../../../screens/library/jump': {libraryAlphabetRail: () => false},
    '../../../screens/destinations/focus': {
      createDestinationEntryFocus: () => ({}),
      nativeDestinationFocusIds: () => ({rail: 'rail', libraryTabs: (id: string) => `lib.${id}.tabs`, libraryToolbar: (id: string) => `lib.${id}.toolbar`, libraryGrid: (id: string, tab: string) => `lib.${id}.grid.${tab}`}),
    },
    '../../../screens/destinations/useTVPageBack': {useTVPageBack: () => {}},
    '../../../kit/focus/useDestinationEntryFocus': {useDestinationEntryFocus: () => {}},
    '../../../kit/focus': {...registryModule, useFocusRegistry: () => registry},
    '../../../kit/home/tv-focus-candidate': {tvFocusHeroCandidate: () => undefined},
    '../../../kit/layout': {
      tvFocusHeroSpec: {rowsTopBleed: 24, home: {height: 540}},
      useFocusAnchor: () => ({offset: {value: 0}, scrollRef: {current: null}, scrollStyle: {}, onScroll: () => {}, stop: () => {}, anchor: () => {}, move: () => {}, repeating: false}),
    },
    '../../../kit/states/usePullRefresh': {usePullRefresh: () => ({refreshing: false, onRefresh: () => {}})},
    './useFirstScanning': {useFirstScanning: () => false},
  });

  const switchedTabs: string[] = [];
  const actListeners = new Set<() => void>();
  let activationSnap = {visible: true, intent: 'enter' as 'enter' | 'restore', revision: 1};
  const setActivation = (next: typeof activationSnap) => {
    activationSnap = next;
    actListeners.forEach(fn => fn());
  };
  const destSnap = {
    phase: 'ready',
    library: {id: 'movies-lib', name: 'Movies', kind: 'movie', tabs: [{id: 'discover', label: 'Discover', shows: 'rows'}, {id: 'movies', label: 'Movies', shows: 'items'}]},
    tab: {id: 'movies', label: 'Movies', shows: 'items'},
    discover: {appended: [], rows: []},
    collection: {id: 'col-1'},
    predicates: [],
    sort: {field: 'title', order: 'asc'},
    capabilities: {},
    queryRevision: 1,
    scroll: {index: 0, offset: 0},
  };
  const props: any = {
    destination: {
      subscribe: () => () => {},
      getSnapshot: () => destSnap,
      load: async (tabId?: string) => {if (tabId) switchedTabs.push(tabId);},
      remember: () => {},
      setQuery: () => {},
    },
    activation: {
      subscribe: (fn: () => void) => {actListeners.add(fn); return () => actListeners.delete(fn);},
      getSnapshot: () => activationSnap,
    },
    actions: {saveView: () => {}},
    runtime: {
      getSnapshot: () => ({authority}),
      text: defaultI18n,
      reportError: () => {},
      artwork: () => undefined,
      ambient: () => undefined,
    },
    directory: {subscribe: () => () => {}, getSnapshot: (() => {const dirSnap = {phase: 'ready', libraries: []}; return () => dirSnap;})(), load: async () => {}},
    onSeeAll: () => {},
  };

  let tvLib: any;
  const host = createFabricHookHost(() => {tvLib = useTVLibrary(props);});
  try {
    await act(async () => {await host.mount();});
    assert.equal(tvLib.tabs.region.entry, 'movies', 'tabs region entry must track the active tab id');

    // Push Movie Detail -> Library becomes covered (visible: false).
    await act(async () => {setActivation({visible: false, intent: 'enter', revision: 1});});

    // Press Back -> Library uncovers with intent: 'restore'.
    await act(async () => {setActivation({visible: true, intent: 'restore', revision: 2});});

    // Simulate Android TV Frame-0 native focus recovery dropping onto the first tab ("discover").
    await act(async () => {
      tvLib.tabs.itemProps({value: 'discover'}).onFocus();
    });
    assert.deepEqual(switchedTabs, [], 'spurious Frame-0 focus drop on Discover during Back restore must NOT switch tabs');

    // Once layer-stack restores focus onto the Movies grid card, the guard clears and deliberate tab moves work again.
    await act(async () => {registry.didFocus({regionId: 'lib.movies-lib.grid.movies', childId: 'movie-3'});});
    await act(async () => {
      tvLib.tabs.itemProps({value: 'discover'}).onFocus();
    });
    assert.deepEqual(switchedTabs, ['discover'], 'deliberate tab navigation after restore settles must still switch tabs');
  } finally {
    await host.unmount();
  }
});

test('Audio & subtitles and Privacy exclude non-focusable custom previews from rowIds/hostedRows so sidebar Right enters the first real row', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const structure = settingsStructure.settingsStructure({
    platform: 'tv',
    isPrimary: true, owner: true, capabilities: {manageServer: true},
  });
  const accountPages = structure.headings.find(h => h.id === 'account')!.pages;
  const languagesPage = accountPages.find(p => p.id === 'languages')!;
  const privacyPage = accountPages.find(p => p.id === 'privacy')!;
  assert.ok(languagesPage, 'languages (Audio & subtitles) page exists');
  assert.ok(privacyPage, 'privacy page exists');

  const eqSnap = {supported: false, ready: true, pending: false};
  const {useSettingsPreferences} = await screenModule(new URL('../src-next/pages/shared/settings/useSettingsPreferences.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'android', isTV: true, constants: {}}, Dimensions: {get: () => ({width: 1920, height: 1080})}},
    '../../../../../../packages/client-core/src/presentation/settings-structure': settingsStructure,
    '../../../../../../packages/client-core/src/recommendation-feedback': {resetRecommendations: async () => {}},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../platform/device-platform': {deviceNoun: 'device.noun.androidTV'}, '../../../platform/playback/passthrough-formats': {passthroughFormats: ['ac3', 'eac3']},
    '../../../platform/playback/dynamic-range-matching': {nativeDynamicRangeMatchingAvailable: () => false},
    '../../../platform/playback/equalizer': {nativeEqualizer: {subscribe: () => () => {}, getSnapshot: () => eqSnap, refresh: async () => {}}},
    './useDeviceRows': {
      nativeDynamicRangeFocusId: 'dr', nativeFrameRateFocusId: 'fr', nativeLossNoticesFocusId: 'ln',
      nativePassthroughFocusId: 'pt', nativeSafeModeAvailable: () => false, nativeSafeModeFocusId: 'sm',
    },
  });

  const controllerSnap = {
    phase: 'ready', busy: false, error: undefined,
    preferences: {effective: {'playback.preferredAudioLanguages': ['en'], 'playback.preferredSubtitleLanguages': ['en']}, registry: {fields: []}},
  };
  const navSnap = {route: {kind: 'shell', destination: {kind: 'settings'}}, revision: 1};
  const devPrefSnap = {};
  const runtimeSnap = {contentVisible: true};
  const makeProps = (page: any) => ({
    page,
    region: `settings.rows.${page.id}`,
    column: 'settings.pages',
    ports: {
      context: {
        current: () => true,
        authority: () => ({serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'}),
        navigation: {subscribe: () => () => {}, getSnapshot: () => navSnap, isCurrent: () => true},
        api: {request: async () => ({})},
      },
      accountActions: {signOut: async () => {}, linkTV: () => {}},
      settingsContext: () => ({platform: 'tv', isPrimary: true, owner: true, capabilities: {manageServer: true}}),
      requestId: () => 'req-1',
    },
    controller: {
      subscribe: () => () => {},
      getSnapshot: () => controllerSnap,
      lifetime: {authority: {serverId: 'srv'}, current: () => true, assert: () => {}, request: async (fn: any) => fn()},
      apply: async () => {},
    },
    runtime: {text: defaultI18n, getSnapshot: () => runtimeSnap, reportError: () => {}},
    devicePreferences: {subscribe: () => () => {}, getSnapshot: () => devPrefSnap, read: () => undefined, write: async () => {}},
    onStreaming: () => {},
    onQuality: () => {},
  });

  for (const [page, excludedCustomId] of [[languagesPage, 'subtitlePreview'], [privacyPage, 'privacyNote']] as const) {
    let result: any;
    const host = createFabricHookHost(() => {result = useSettingsPreferences(makeProps(page));});
    try {
      await act(async () => {await host.mount();});
      assert.equal(result.hostedRows, true, `${page.id} must keep hostedRows=true so SettingsControlRows gets explicit entry and order`);
      assert.ok(result.rowIds.length > 0, `${page.id} must have focusable rowIds`);
      assert.ok(!result.rowIds.includes(excludedCustomId), `${page.id} must exclude non-focusable ${excludedCustomId} from rowIds`);
      if (page.id === 'languages') {
        assert.equal(result.rowIds[0], 'playback.preferredAudioLanguages', 'Audio & subtitles entry must be its first real control row');
      }
    } finally {
      await host.unmount();
    }
  }

  // Advanced opens under its own button: every row it adds comes after it, so the pressed button keeps its place and its focus.
  const pages = accountPages.filter(page => page.sections.some(section => section.advanced));
  assert.ok(pages.length > 0);
  for (const page of pages) {
    let result: any;
    const host = createFabricHookHost(() => {result = useSettingsPreferences(makeProps(page));});
    try {
      await act(async () => {await host.mount();});
      const closed = result.rowIds.slice(0, result.rowIds.indexOf('settings-advanced') + 1);
      await act(async () => {result.setAdvanced(true);});
      assert.deepEqual(result.rowIds.slice(0, closed.length), closed, `${page.id}: nothing moves above the Advanced button`);
      assert.ok(result.rowIds.length > closed.length, `${page.id}: the opened rows are reachable below it`);
    } finally {await host.unmount();}
  }
});
