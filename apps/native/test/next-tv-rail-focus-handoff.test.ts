// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import {layout as designLayout, focusSpec, motionRules} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {liveOverlayPaint, screenModule, stackSlotFixture} from './helpers/screen-harness.mjs';
import {tvFocusEngine} from './helpers/tv-focus-engine.mjs';
import * as registryModule from '../src-next/kit/focus/registry';
import * as layerStack from '../src-next/kit/focus/layer-stack';
import * as pageModal from '../src-next/kit/focus/tv-page-modal';
import {createInitialRegionEntry} from '../src-next/kit/focus/initial-entry';
import * as homeStart from '../src-next/screens/home/home-start';
import * as shellModel from '../src-next/shell/model';
import * as focusModel from '../src-next/shell/tv-focus';
import * as controlModel from '../src-next/kit/controls/control-model';
import {createTheme} from '../src-next/kit/theme';
import {headerWordmark} from '../src-next/kit/shell/brand';
import * as profileReturnModule from '../src-next/shell/tv-profile-return';
import * as useHostRefModule from '../src-next/kit/focus/useHostRef';
import {createDestinationEntryFocus} from '../src-next/kit/focus/destination-entry';

const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
const ids = focusModel.tvFocusIds(authority);
const continueEntry = {id: 'solo-leveling', libraryId: 'tv', kind: 'episode' as const, title: 'Solo Leveling', playback: {itemId: 'solo-leveling'}};
const continueRow = {
  id: 'continue_watching', title: 'Continue Watching', kind: 'continue' as const, artworkShape: 'landscape' as const,
  entries: [continueEntry], start: 0, endpoint: '', privacySensitivity: '', policyState: '', priority: 0,
  required: false, hideable: true, reorderable: true, critical: false, cursorCapable: false, total: 1, limit: 20, hasMore: false, nextCursor: '',
};
const deferredRow = {
  ...continueRow, id: 'continue_watching', entries: [] as typeof continueRow.entries, deferred: true,
};
const spotlightEntry = {
  entry: {...continueEntry, homeActions: {play: true, details: true, state: {watchlisted: false}}},
  reason: {kind: 'featured' as const, text: {fallback: 'Featured'}},
};

/**
 * Full tvOS TVShell + TVRail + FocusRegion + Focusable + CoveredLayer harness driven through the
 * fake native tvOS focus engine. Tracks live shell shift/scrim and rail panel/label animations so
 * any desync between TVShell and TVRail is immediately observable.
 */
async function createTVShellHarness(options: {
  initialDestination?: shellModel.ShellDestination;
  initialHomeDoc?: any;
  libraries?: readonly any[];
  platform?: 'tvos' | 'android';
  initialTitleLoading?: boolean;
} = {}) {
  const initialDestination = options.initialDestination ?? ({kind: 'settings'} as shellModel.ShellDestination);
  const initialHomeDoc = 'initialHomeDoc' in options
    ? options.initialHomeDoc
    : ({rows: [continueRow], spotlight: [spotlightEntry], serverId: authority.serverId, viewerFence: authority.viewerFence} as any);
  const libraries = options.libraries ?? [{id: 'films', name: 'Films', kind: 'movie'}];
  const prevRaf = globalThis.requestAnimationFrame, prevCancel = globalThis.cancelAnimationFrame;
  const prevRequire = (globalThis as any).require;
  (globalThis as any).require = () => 1;
  const frames = new Map<number, FrameRequestCallback>();
  let frameSeq = 0;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {const id = ++frameSeq; frames.set(id, cb); return id;};
  globalThis.cancelAnimationFrame = (id: number) => {frames.delete(id);};
  const flushFrames = () => {
    const batch = [...frames.values()];
    frames.clear();
    for (const cb of batch) cb(0);
  };
  const engine = await tvFocusEngine({platform: options.platform ?? 'tvos', width: 1920, height: 1080});
  let firstRowDrawn = true, profileMenu: any, redrawHome: (() => void) | undefined;
  const R = engine.React;
  const react = {...R, default: R};
  const e = R.createElement;
  const theme = createTheme({isTV: true, width: 1920});
  const motion = {reduce: false, transforms: true, timing: () => ({duration: 0})};

  const railGuideTestID = `portico.region.${encodeURIComponent(ids.rail)}`;
  let railGuideProps: Record<string, any> | undefined;
  const observedRailDestinations: Array<readonly unknown[] | undefined> = [];
  const SpiedTVFocusGuideView = R.forwardRef(function SpiedTVFocusGuideView(props: any, ref: any) {
    if (props.testID === railGuideTestID) {
      railGuideProps = props;
      observedRailDestinations.push(props.destinations);
    }
    return e(engine.native.TVFocusGuideView, {...props, ref});
  });
  const nativeWithGuideSpy = {...engine.native, TVFocusGuideView: SpiedTVFocusGuideView};

  const styleTag = Symbol('animatedStyle');
  const readStyle = (value: unknown): Record<string, any> => {
    if (Array.isArray(value)) return Object.assign({}, ...value.map(readStyle));
    if (value && typeof value === 'object') {
      const getter = (value as any)[styleTag];
      return typeof getter === 'function' ? readStyle(getter()) : (value as Record<string, any>);
    }
    return {};
  };
  let pageShiftReader: (() => number) = () => 0;
  let routePageShiftReader: (() => number) = () => 0;
  let openScrimReader: (() => number) = () => 0;
  let railLabelOpacityReader: (() => number) = () => 0;
  const AnimatedView = R.forwardRef(function AnimatedView(props: any, ref: any) {
    const flat = readStyle(props.style);
    if (Array.isArray(flat.transform)) {
      const tx = flat.transform.find((entry: any) => 'translateX' in entry)?.translateX;
      if (typeof tx === 'number' && props.accessibilityElementsHidden !== undefined) {
        const styleProp = props.style;
        pageShiftReader = () => (readStyle(styleProp).transform?.find((entry: any) => 'translateX' in entry)?.translateX ?? 0);
      } else if (typeof tx === 'number' && props.pointerEvents === 'box-none' && flat.zIndex === theme.layers.content) {
        const styleProp = props.style;
        routePageShiftReader = () => (readStyle(styleProp).transform?.find((entry: any) => 'translateX' in entry)?.translateX ?? 0);
      }
    }
    if (typeof flat.experimental_backgroundImage === 'string' && flat.experimental_backgroundImage.includes('560px')) {
      const styleProp = props.style;
      openScrimReader = () => readStyle(styleProp).opacity ?? 0;
    }
    return e(engine.native.View, {...props, style: flat, ref});
  });
  const AnimatedText = R.forwardRef(function AnimatedText(props: any, ref: any) {
    const flat = readStyle(props.style);
    if (typeof flat.opacity === 'number') {
      const styleProp = props.style;
      railLabelOpacityReader = () => readStyle(styleProp).opacity ?? 0;
    }
    return e(engine.native.Text, {...props, style: flat, ref});
  });
  const animated = {
    ...engine.animated,
    default: {...engine.animated.default, View: AnimatedView, Text: AnimatedText},
    useSharedValue: (initial: number) => R.useRef({value: initial}).current,
    useAnimatedStyle: (fn: () => Record<string, any>) => Object.assign({}, fn(), {[styleTag]: fn}),
    withTiming: (value: number) => value,
    withDelay: (_delay: number, value: number) => value,
  };

  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react, 'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  const coveredMod = await screenModule(new URL('../src-next/kit/focus/CoveredLayer.tsx', import.meta.url), {
    react, 'react-native': nativeWithGuideSpy, 'react-native-reanimated': animated, '../theme': {useTheme: () => theme},
  });
  const focusRegionMod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react, 'react-native': nativeWithGuideSpy, 'react-native-reanimated': animated,
    '../theme': {useTheme: () => theme}, './registry': registryModule, './cell-navigation': {},
    './CoveredLayer': coveredMod, './useHostRef': useHostRefModule,
  });
  const loadingHoldMod = await screenModule(new URL('../src-next/kit/focus/TVLoadingFocusHold.tsx', import.meta.url), {
    react, 'react-native': nativeWithGuideSpy, '../theme': {useTheme: () => theme},
    './CoveredLayer': coveredMod, './FocusRegion': focusRegionMod,
  });
  const focus = {
    ...registryModule, ...layerStack, ...pageModal, ...focusRegionMod, ...coveredMod, ...loadingHoldMod,
  };
  const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react, 'react-native': engine.native, 'react-native-reanimated': animated,
    '@portico/design': {focusSpec, fieldSpec: {focusGlow: true}},
    '../theme': {useTheme: () => theme}, '../useMotion': {useMotion: () => motion},
    './control-model': controlModel, './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    '../overlays/OverlayPaintContext': liveOverlayPaint, '../focus': focus,
    '../dev-observation': {useNativeObservation: (_facts: unknown, ref: unknown) => ({ref, recordFocus() {}, recordDeclaredStyle() {}})},
  });
  const StubView = (props: any) => e(engine.native.View, props);
  const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react, '@portico/design': {motionRules, layout: designLayout},
    'react-native': engine.native, 'react-native-reanimated': animated,
    '../../../../packages/i18n/src': {defaultI18n},
    '../kit/controls': {Focusable}, '../kit/focus': focus, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: StubView}, '../kit/Icon': {Icon: StubView},
    '../kit/shell/brand': {headerWordmark}, '../kit/shell/BrandSymbol': {BrandSymbol: StubView},
    '../kit/theme': {useTheme: () => theme}, '../kit/useMotion': {useMotion: () => motion},
    './model': shellModel,
    '../kit/layout/ListEdgeFade': {
      ListEdgeFade: StubView,
      useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}}),
      useWholeItems: () => ({scroll: {}, container: {}, pad: 0, focus() {}, cut: () => false, item: () => ({})}),
    },
    './tv-profile-return': profileReturnModule,
  });

  const registry = registryModule.createFocusRegistry();
  let homeDoc: any = initialHomeDoc;
  let titleLoading = options.initialTitleLoading ?? false;
  let discoverDisabled = false;
  let routeRailNode: any = null;
  let routeHostRef: any = null;
  let routeLayerCovered = true;
  const scrollHandlers = new Map<string, () => void>();
  const homeListeners = new Set<() => void>();
  const navListeners = new Set<() => void>();
  let navStack: Array<{occurrence: string; route: any}> = [{occurrence: '0', route: {kind: 'shell', destination: initialDestination}}];
  let occurrences = 0;

  let snapshot: any = {
    authority, destination: initialDestination,
    libraries,
    hasLiveTV: false, profile: {id: 'prof', name: 'Owner'}, account: {actions: []},
    selectionActive: false, contentVisible: true,
    homeVisible: initialDestination.kind === 'home', homeObscured: false, mediaExpanded: false,
  };

  let rerenderShell: (() => void) | undefined;
  const emitNav = () => {for (const listener of [...navListeners]) listener(); rerenderShell?.();};
  const emitHome = () => {for (const listener of [...homeListeners]) listener(); rerenderShell?.();};

  const navigation = {
    subscribe: (listener: () => void) => {navListeners.add(listener); return () => {navListeners.delete(listener);};},
    getSnapshot: () => ({route: navStack.at(-1)!.route, revision: occurrences, authority}),
    presentationStack: () => navStack,
  };

  const runtime: any = {
    home: {
      subscribe: (listener: () => void) => {homeListeners.add(listener); return () => {homeListeners.delete(listener);};},
      getSnapshot: () => ({document: homeDoc, phase: homeDoc ? 'ready' : 'loading'}),
    },
    playback: {},
    navigation,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportError(error: unknown) {throw error;},
    onDestination: (next: shellModel.ShellDestination) => {
      navStack = [{occurrence: String(++occurrences), route: {kind: 'shell', destination: next}}];
      snapshot = {...snapshot, destination: next, contentVisible: true, homeVisible: next.kind === 'home'};
      emitNav();
    },
    scrollToTop: (dest: shellModel.ShellDestination) => {
      scrollHandlers.get(JSON.stringify(dest))?.();
    },
    registerScrollToTop: (dest: shellModel.ShellDestination, handler: () => void) => {
      const key = JSON.stringify(dest);
      scrollHandlers.set(key, handler);
      return () => {if (scrollHandlers.get(key) === handler) scrollHandlers.delete(key);};
    },
    renderSelection: () => null,
    renderDestination: (dest: shellModel.ShellDestination) => {
      if (dest.kind === 'settings') {
        return e(focus.FocusRegion, {
          id: ids.surface('settings.pages'), entry: 'profile', orientation: 'vertical',
          order: ['profile', 'playback'], edges: {left: ids.rail},
          style: {position: 'absolute', left: 200, top: 120, width: 420, height: 300},
        },
          e(Focusable, {focusId: 'profile', testID: 'settings-profile', style: {width: 400, height: 64}}, 'Profile'),
          e(Focusable, {focusId: 'playback', testID: 'settings-playback', style: {width: 400, height: 64}}, 'Playback'),
        );
      }
      if (dest.kind === 'library') {
        const shelfId = `tv.${shellModel.authorityKey(authority)}.library.${JSON.stringify(dest.libraryId)}.grid."discover".row.recent`;
        return e(FakeDiscoverLibrary, {regionId: shelfId, cardId: 'film-1', testID: 'films-card-1', disabled: discoverDisabled});
      }
      return e(engine.native.View, {testID: `dest-${dest.kind}`, style: {flex: 1}});
    },
    renderRoutes: (options: any) => {
      routeRailNode = options?.rail ?? null;
      routeHostRef = options?.hostRef ?? null;
      routeLayerCovered = options?.covered ?? true;
      const topRoute = navStack.at(-1)!.route;
      const pages = topRoute.kind === 'title'
        ? e(focus.StartFocusScope, {id: titleLoading ? undefined : 'title-play'},
            titleLoading
              ? e(focus.TVLoadingFocusHold, {id: 'title.loading.watch-title-screen', testID: 'title-loading-hold'})
              : e(focus.FocusRegion, {
                  id: 'title.actions', entry: 'title-play', orientation: 'horizontal', order: ['title-play'],
                  edges: {left: ids.rail}, style: {position: 'absolute', left: 200, top: 200, width: 400, height: 100},
                }, e(Focusable, {focusId: 'title-play', testID: 'title-play', style: {width: 240, height: 64}}, 'Play')))
        : topRoute.kind === 'shell' && topRoute.destination.kind === 'search'
          ? e(focus.FocusRegion, {
              id: 'search.keyboard', entryRegion: 'search.keyboard.row.0', enabled: true,
              style: {position: 'absolute', left: 200, top: 380, width: 500, height: 320},
            },
            e(focus.FocusRegion, {
              id: 'search.keyboard.row.0', entry: 'a', order: ['a'], orientation: 'horizontal',
              screenStart: {regionId: 'search.keyboard.row.0', childId: 'a'},
              edges: {left: ids.rail}, enabled: true, style: {width: 500, height: 72},
            }, e(Focusable, {focusId: 'a', testID: 'search-key-a', style: {width: 72, height: 72}}, 'a')))
          : topRoute.kind === 'servers'
            ? e(focus.FocusRegion, {
                id: 'servers.rows', entry: 'demo', order: ['demo'], orientation: 'vertical', enabled: true,
                style: {position: 'absolute', left: 120, top: 240, width: 600, height: 100},
              }, e(Focusable, {focusId: 'demo', testID: 'server-demo', preferredFocus: true, style: {width: 560, height: 72}}, 'Portico Demo'))
            : null;
      const wrapped = (options?.wrapPages ?? ((v: any) => v))(
        e(focus.CoveredLayer, {covered: routeLayerCovered, hostRef: routeHostRef, testID: 'native-shell-routes', style: {position: 'absolute', inset: 0}}, pages),
      );
      return e(engine.native.View, {style: {position: 'absolute', inset: 0}}, wrapped, routeRailNode);
    },
  };

  function FakeDiscoverLibrary({regionId, cardId, testID, disabled}: {regionId: string; cardId: string; testID: string; disabled: boolean}) {
    const request = R.useMemo(() => createDestinationEntryFocus(registry), []);
    R.useLayoutEffect(() => {
      if (!disabled) request({visible: true, intent: 'enter', revision: occurrences}, {regionId, childId: cardId});
    }, [cardId, disabled, regionId, request]);
    return e(focus.FocusRegion, {
      id: regionId, entry: cardId, orientation: 'horizontal', order: [cardId], enabled: !disabled,
      edges: {left: ids.rail}, style: {position: 'absolute', left: 200, top: 260, width: 400, height: 200},
    }, e(Focusable, {focusId: cardId, testID, disabled, style: {width: 300, height: 170}}, 'Film 1'));
  }

  function FakeHomeScreen({railExpanded, enteringFromRail}: {railExpanded?: boolean; enteringFromRail?: boolean}) {
    const [, bump] = R.useState(0);
    redrawHome = () => bump((n: number) => n + 1);
    R.useEffect(() => runtime.home.subscribe(() => bump((n: number) => n + 1)), []);
    const doc = runtime.home.getSnapshot().document;
    const initialEntry = R.useMemo(() => createInitialRegionEntry(registry, ids.spotlight), []);
    const enteringRef = R.useRef(enteringFromRail);
    enteringRef.current = enteringFromRail;
    const readyRows = (doc?.rows ?? []).filter((row: any) => row.entries.length > 0);
    const pendingRows = (doc?.rows ?? []).filter((row: any) => row.deferred === true && row.entries.length === 0);
    const rowIds = readyRows.map((row: any) => row.id);
    const regionMap = R.useMemo(() => focusModel.tvHomeRegionMap(authority, rowIds, {spotlightFocusable: false}), [rowIds.join(',')]);
    const startModel = R.useMemo(() => homeStart.homeStartModel(doc, authority, {rows: rowIds, playbackAvailable: true, spotlight: false}), [doc, rowIds.join(',')]);
    const resolveStart = R.useCallback(() => homeStart.resolveTVHomeStart(registry, startModel), [startModel]);

    R.useEffect(() => {
      const run = () => {
        const start = resolveStart();
        return initialEntry.request({
          active: (!railExpanded || !!enteringFromRail) && start.kind === 'ready',
          primary: start.address?.regionId ?? ids.spotlight,
          ignoreFocusRegion: enteringFromRail ? ids.rail : undefined,
          canReask: () => !!enteringRef.current,
        });
      };
      if (run() !== 'waiting') return;
      let live = true, pending = false;
      const off = registry.subscribe(() => {
        if (pending) return;
        pending = true;
        queueMicrotask(() => {pending = false; if (live && run() !== 'waiting') off();});
      });
      return () => {live = false; off();};
    }, [enteringFromRail, initialEntry, railExpanded, resolveStart]);
    R.useEffect(() => () => initialEntry.stop?.(), [initialEntry]);

    if (!doc) return e(engine.native.View, {testID: 'home-skeleton', style: {flex: 1}});
    return e(engine.native.View, {testID: 'home-frame', style: {flex: 1}},
      ...readyRows.slice(firstRowDrawn ? 0 : 1).map((row: any) => {
        const region = regionMap.rows.get(row.id)!;
        return e(focus.FocusRegion, {
          key: row.id, ...region, orientation: 'horizontal',
          entry: ids.entry(row.entries[0]), order: row.entries.map((item: any) => ids.entry(item)),
          style: {position: 'absolute', left: 200, top: 520, width: 800, height: 220},
        }, ...row.entries.map((item: any) => e(Focusable, {
          key: item.id, focusId: ids.entry(item), testID: `home-card-${item.id}`,
          style: {width: 340, height: 190},
        }, item.title)));
      }),
      e(focus.FocusRegion, {
        ...regionMap.customize, order: ['customize'], enabled: pendingRows.length === 0,
        style: {position: 'absolute', left: 200, top: 920, width: 320, height: 64},
      }, e(Focusable, {
        focusId: 'customize', testID: 'home-customize', disabled: pendingRows.length > 0,
        style: {width: 280, height: 56},
      }, 'Customize Home')),
    );
  }

  const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    ...stackSlotFixture,
    react, 'react-native': {...engine.native, useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': animated,
    '@portico/design': {layout: designLayout},
    '../kit/theme': {useTheme: () => theme}, '../kit/useMotion': {useMotion: () => motion},
    '../kit/navigation/back': back,
    '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
    '../platform/tv-menu': {useTVMenuCapture() {}},
    '../kit/focus': focus, './tv-focus': focusModel,
    './HomeScreen': {HomeScreen: FakeHomeScreen},
    '../screens/home/home-start': homeStart, './model': shellModel,
    './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './TVRail': {TVRail}, './TVProfileMenu': {TVProfileMenu: (props: any) => {profileMenu = props; return null;}}, './tv-profile-return': profileReturnModule,
    './NativePlaybackLayer': {NativePlaybackLayer: () => null},
    './UnreachableLine': {ShellUnreachableLine: () => null},
  });

  function Host() {
    const [, setTick] = R.useState(0);
    rerenderShell = () => setTick((n: number) => n + 1);
    return e(focus.FocusProvider, {registry}, e(TVShell, {runtime, snapshot}));
  }

  await engine.render(e(Host));
  await engine.settle();

  /** Verify the core architectural invariant: TVShell's page shift, open scrim, and TVRail's width + label opacity all agree. */
  const railVisualState = () => {
    const railGuideRect = engine.rect(`portico.region.${encodeURIComponent(ids.rail)}`);
    const railWidth = railGuideRect?.w ?? 0;
    return {
      shiftX: pageShiftReader(),
      railWidth,
      labelOpacity: railLabelOpacityReader(),
      openScrimOpacity: openScrimReader(),
      railExpanded: railWidth > designLayout.gutter.tv && railWidth < designLayout.gutter.tv + 270,
    };
  };

  const assertRailLockstep = (expectedOpen: boolean, label: string) => {
    const v = railVisualState();
    assert.equal(v.railExpanded, expectedOpen, `${label}: rail width expanded=${expectedOpen} (got width=${v.railWidth})`);
    assert.equal(v.shiftX, expectedOpen ? 270 : 0, `${label}: shell page shift must match rail state`);
    assert.equal(v.openScrimOpacity, expectedOpen ? 1 : 0, `${label}: open scrim must match rail state`);
    assert.equal(v.labelOpacity, expectedOpen ? 1 : 0, `${label}: rail label opacity must match rail state`);
    // Geometry invariant: rail box never overlaps page gutter (200 closed, 470 open).
    if (expectedOpen) assert.ok(v.railWidth < designLayout.gutter.tv + 270, `${label}: open rail width ${v.railWidth} must clear shifted gutter 470`);
    else assert.ok(v.railWidth <= designLayout.gutter.tv, `${label}: closed rail width ${v.railWidth} must not exceed page gutter 200`);
  };

  return {
    engine, registry, back,
    setHomeDoc: async (doc: any) => {homeDoc = doc; emitHome(); await engine.settle();},
    /** Far down Home the first row is not drawn. */
    drawFirstRow: async (drawn: boolean) => {firstRowDrawn = drawn; redrawHome?.(); await engine.settle();},
    profileMenu: () => profileMenu,
    setTitleLoading: async (loading: boolean) => {titleLoading = loading; rerenderShell?.(); await engine.settle();},
    setDiscoverDisabled: async (disabled: boolean) => {discoverDisabled = disabled; rerenderShell?.(); await engine.settle();},
    openRoute: async (route: any, opts: {loading?: boolean} = {}) => {
      if (opts.loading !== undefined) titleLoading = opts.loading;
      navStack = [...navStack, {occurrence: String(++occurrences), route}];
      snapshot = {...snapshot, contentVisible: false, homeVisible: false};
      emitNav();
      await engine.settle();
    },
    popRoute: async (opts: {disableDiscoverDuringPop?: boolean} = {}) => {
      if (opts.disableDiscoverDuringPop) discoverDisabled = true;
      navStack = navStack.slice(0, -1);
      const top = navStack.at(-1)!.route;
      snapshot = {...snapshot, contentVisible: top.kind === 'shell', homeVisible: top.kind === 'shell' && top.destination.kind === 'home'};
      emitNav();
      await engine.settle();
    },
    railGuideProps: () => railGuideProps,
    observedRailDestinations: () => observedRailDestinations,
    routePageShiftX: () => routePageShiftReader(),
    railVisualState,
    assertRailLockstep,
    flushFrames,
    dispose: async () => {
      try {await engine.unmount();} finally {
        globalThis.requestAnimationFrame = prevRaf;
        globalThis.cancelAnimationFrame = prevCancel;
        (globalThis as any).require = prevRequire;
      }
    },
  };
}

test('Settings -> open rail -> Home -> OK cleanly hands focus to Continue Watching and collapses shell + rail in lockstep (no overlap, no soft-lock)', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'settings'}});
  try {
    await h.engine.focus('settings-profile');
    h.assertRailLockstep(false, 'initially on Settings');

    // Open left rail from Settings.
    await h.engine.press('left');
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'Left enters the rail');
    h.assertRailLockstep(true, 'rail open on Settings');

    // Navigate to Home in rail and press OK.
    const homeRailTestID = registryModule.focusTestID(ids.rail, 'home');
    await h.engine.focus(homeRailTestID);
    assert.equal(h.registry.capture()?.childId, 'home');
    await h.engine.press('select');
    await h.engine.settle();

    // Home MUST take focus on Continue Watching card 0, NOT stay stuck on rail/home, NOT jump to Customize Home.
    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'OK on Home hands focus directly to Continue Watching card 0');
    assert.equal(h.registry.capture()?.regionId, ids.row('continue_watching'));
    h.assertRailLockstep(false, 'after OK on Home: both shell and rail collapsed together');

    // Verify full directional freedom afterward (no soft-lock!).
    await h.engine.press('down');
    assert.equal(h.engine.focused, 'home-customize', 'Down moves cleanly to Customize Home');
    await h.engine.press('up');
    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'Up returns to Continue Watching card 0');
    await h.engine.press('left');
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'Left re-opens the rail cleanly');
    h.assertRailLockstep(true, 'rail re-opened cleanly on Home');
    await h.engine.press('right');
    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'Right returns cleanly to Continue Watching card 0');
    h.assertRailLockstep(false, 'rail closed cleanly after Right');
  } finally {
    await h.dispose();
  }
});

test('Settings -> open rail -> Home -> OK while Home is loading keeps rail + shell aligned, blocks Customize Home jump, and hands focus off once rows arrive', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'settings'}, initialHomeDoc: undefined, libraries: []});
  try {
    await h.engine.focus('settings-profile');
    await h.engine.press('left');
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
    h.assertRailLockstep(true, 'rail open before OK');

    // Press OK while Home has no document yet (skeleton loading).
    await h.engine.press('select');
    await h.engine.settle();
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'focus stays safely on rail while Home skeleton loads');
    // CRITICAL INVARIANT: TVShell must NOT collapse shift/scrim while TVRail is still open!
    h.assertRailLockstep(true, 'while Home skeleton loads, rail and shell stay expanded together (no overlap)');

    // Deferred skeleton rows arrive (Customize Home is disabled/held).
    await h.setHomeDoc({rows: [deferredRow], spotlight: [], serverId: authority.serverId, viewerFence: authority.viewerFence});
    await h.engine.press('right');
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'Right while deferred rows load never jumps to Customize Home');
    assert.notEqual(h.engine.focused, 'home-customize', 'Customize Home is not reachable while rows are still loading');
    h.assertRailLockstep(true, 'still aligned while deferred rows load');

    // Real Continue Watching row finishes hydrating -> automatic handoff to card 0 and atomic collapse!
    await h.setHomeDoc({rows: [continueRow], spotlight: [spotlightEntry], serverId: authority.serverId, viewerFence: authority.viewerFence});
    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'hydrating first row claims focus off the rail');
    h.assertRailLockstep(false, 'both shell and rail collapse once Continue Watching takes focus');
  } finally {
    await h.dispose();
  }
});

test('rapid rail browsing while Home loads cancels Home handoff; OK on Films Discover then takes focus and collapses rail', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'settings'}, initialHomeDoc: undefined});
  try {
    await h.engine.focus('settings-profile');
    await h.engine.press('left');
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
    await h.engine.press('select');
    await h.engine.settle();
    h.assertRailLockstep(true, 'waiting on Home skeleton');

    // Before Home loads, user moves Down in rail to Films!
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'library:films'));
    assert.equal(h.registry.capture()?.childId, 'library:films');

    // Home finishes loading while user is browsing Films in the rail -> MUST NOT steal focus!
    await h.setHomeDoc({rows: [continueRow], spotlight: [spotlightEntry], serverId: authority.serverId, viewerFence: authority.viewerFence});
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'Home arrival does not steal focus after user browsed rail');
    assert.equal(h.registry.capture()?.childId, 'library:films');
    h.assertRailLockstep(true, 'rail stays open while user is on Films item');

    // User presses OK on Films -> Films Discover takes focus and rail collapses cleanly.
    await h.engine.press('select');
    await h.engine.settle();
    assert.equal(h.engine.focused, 'films-card-1', 'Films Discover receives focus cleanly');
    h.assertRailLockstep(false, 'rail and shell collapse together after entering Films');
  } finally {
    await h.dispose();
  }
});

test('pressing Right or Back from open rail on Home with no prior pageFocus lands on Continue Watching card 0 (never ghost spotlight or Customize Home)', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}});
  try {
    // Open rail directly before any Home card has been recorded in pageFocus.
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
    await h.engine.settle();
    h.assertRailLockstep(true, 'rail open on Home with no prior pageFocus');

    // Pressing Right must land on Continue Watching card 0, NOT Customize Home.
    await h.engine.press('right');
    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'Right from rail with no pageFocus lands on Continue Watching card 0');
    h.assertRailLockstep(false, 'collapsed cleanly after Right');

    // Test Back with no saved pageFocus (fresh mount on Home, focus moved into rail).
    const h2 = await createTVShellHarness({initialDestination: {kind: 'home'}});
    try {
      await h2.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
      await h2.engine.settle();
      h2.assertRailLockstep(true, 'h2 rail open');
      assert.equal(h2.back.dispatchBack(), true, 'Back from open rail is handled');
      await h2.engine.settle();
      assert.equal(h2.engine.focused, 'home-card-solo-leveling', 'Back with no saved Home focus resolves to Continue Watching card 0');
      h2.assertRailLockstep(false, 'h2 collapsed cleanly after Back');
    } finally {
      await h2.dispose();
    }
  } finally {
    await h.dispose();
  }
});

test('OK on same destination without scrollToTop (Settings) returns focus to Settings and collapses rail in lockstep', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'settings'}});
  try {
    await h.engine.focus('settings-playback');
    await h.engine.press('left');
    h.assertRailLockstep(true, 'rail open on Settings');
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'settings'));
    await h.engine.press('select');
    await h.engine.settle();

    assert.equal(h.engine.focused, 'settings-playback', 'same-destination OK on Settings restores Settings focus');
    h.assertRailLockstep(false, 'shell and rail collapse together after same-destination OK on Settings');
  } finally {
    await h.dispose();
  }
});

test('navigating via rail from a pushed Title route over Films directly to Home drops stale Films opener and lands on Continue Watching', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'library', libraryId: 'films'}});
  try {
    await h.engine.focus('films-card-1');
    await h.openRoute({kind: 'title', entry: continueEntry});
    await h.engine.focus('title-play');

    // Open rail from pushed Title route, select Home, press OK.
    await h.engine.press('left');
    h.assertRailLockstep(true, 'rail open over pushed Title route');
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
    await h.engine.press('select');
    await h.engine.settle();

    assert.equal(h.engine.focused, 'home-card-solo-leveling', 'rail jump from pushed route over Films to Home lands on Continue Watching');
    h.assertRailLockstep(false, 'shell and rail collapse cleanly');
  } finally {
    await h.dispose();
  }
});

test('createInitialRegionEntry with ignoreFocusRegion claims focus off the departing rail and retries once on next frame if dropped', () => {
  const queue: Array<() => void> = [];
  const prevRaf = globalThis.requestAnimationFrame, prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {queue.push(() => cb(0)); return queue.length;};
  globalThis.cancelAnimationFrame = () => {};
  try {
    const registry = registryModule.createFocusRegistry();
    let asks = 0, deliverFocus = false;
    const card = {regionId: 'continue', childId: 'card-0'};
    registry.configure({id: 'rail', entry: 'home', order: ['home']});
    registry.attach({regionId: 'rail', childId: 'home'}, {requestTVFocus() {}});
    registry.didFocus({regionId: 'rail', childId: 'home'});
    registry.configure({id: 'continue', entry: 'card-0', order: ['card-0']});
    registry.attach(card, {requestTVFocus() {asks++; if (deliverFocus) registry.didFocus(card);}});

    const entry = createInitialRegionEntry(registry, 'home');
    // Synchronous ask is dropped (focus stays on rail/home).
    assert.equal(entry.request({active: true, primary: 'continue', ignoreFocusRegion: 'rail'}), 'requested');
    assert.equal(asks, 1);
    assert.equal(registry.capture()?.regionId, 'rail');

    // Single next-frame retry lands focus cleanly.
    deliverFocus = true;
    for (const run of queue.splice(0)) run();
    assert.equal(asks, 2, 'retries once on next frame when focus stayed on departing rail item');
    assert.equal(registry.capture()?.regionId, 'continue');
    assert.equal(queue.length, 0, 'never loops across multiple frames');
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('useScreenEntry retries once on the next frame if tvOS drops the initial focus ask off the rail', async () => {
  const queue: Array<() => void> = [];
  const prevRaf = globalThis.requestAnimationFrame, prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {queue.push(() => cb(0)); return queue.length;};
  globalThis.cancelAnimationFrame = () => {};
  const registry = registryModule.createFocusRegistry();
  const {useScreenEntry} = await screenModule(new URL('../src-next/kit/layout/Screen.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    '../../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../../kit/shell/visual': {shellType: () => ({})},
    '../../kit/focus': {useFocusRegistry: () => registry},
    '../navigation/back': {registerBack: () => () => {}},
  });
  let asks = 0, deliver = false;
  const rail = {regionId: ids.rail, childId: 'settings'};
  const profile = {regionId: 'settings.pages', childId: 'profile'};
  registry.configure({id: ids.rail, entry: 'settings', order: ['settings']});
  registry.attach(rail, {requestTVFocus() {}});
  registry.didFocus(rail);
  registry.configure({id: profile.regionId, entry: profile.childId, order: [profile.childId]});
  registry.attach(profile, {requestTVFocus() {asks++; if (deliver) registry.didFocus(profile);}});

  let triggerLayout!: () => void;
  const host = createFabricHookHost(() => {triggerLayout = useScreenEntry(profile, () => true);});
  try {
    await act(async () => {await host.mount();});
    await act(() => {triggerLayout();});
    // First animation frame sends request (dropped by tvOS, focus stays on rail).
    for (const run of queue.splice(0)) run();
    assert.equal(asks, 1);
    assert.equal(registry.capture()?.regionId, ids.rail);
    // Second animation frame retries once and lands focus on Settings profile.
    deliver = true;
    for (const run of queue.splice(0)) run();
    assert.equal(asks, 2, 'retries once when focus remained on the rail');
    assert.equal(registry.capture()?.regionId, profile.regionId);
    assert.equal(queue.length, 0, 'does not poll after the single retry');
  } finally {
    await host.unmount();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('tvOS: collapsed TVRail wires native destinations to active route item (Home), eliminates Owner flash on Left from Customize Home, and clears destinations inside rail for free Up/Down', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}, platform: 'tvos'});
  try {
    await h.engine.focus('home-customize');
    await h.engine.settle();
    h.assertRailLockstep(false, 'initially closed on Customize Home');

    const homeRailTestID = registryModule.focusTestID(ids.rail, 'home');
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');
    const filmsRailTestID = registryModule.focusTestID(ids.rail, 'library:films');
    const savedRailTestID = registryModule.focusTestID(ids.rail, 'saved');
    const settingsRailTestID = registryModule.focusTestID(ids.rail, 'settings');
    const profileRailTestID = registryModule.focusTestID(ids.rail, ids.profile);

    // Collapsed rail MUST expose native `destinations` pointing directly at the mounted Home node, never `[]`.
    const closedDests = h.railGuideProps()?.destinations as Array<{tag?: number}> | undefined;
    assert.ok(Array.isArray(closedDests) && closedDests.length === 1, 'collapsed rail passes single-element destinations array');
    assert.equal(closedDests[0]?.tag, h.engine.tag(homeRailTestID), 'collapsed rail native destination targets active Home item');
    assert.ok(h.observedRailDestinations().every(d => d === undefined || d.length > 0), 'TVFocusGuideView destinations prop is never passed as empty []');

    // Clear focus log right before pressing Left from Customize Home (at y=920, horizontally aligned with Owner).
    const logStart = h.engine.log.length;
    await h.engine.press('left');
    h.flushFrames();
    await h.engine.settle();

    // Atomic single-frame entry directly onto Home — Owner MUST NEVER receive focus!
    assert.equal(h.engine.focused, homeRailTestID, 'Left from Customize Home lands directly on Home');
    const enteredTags = h.engine.log.slice(logStart).map((entry: any) => entry.to).filter((tag: unknown) => tag !== undefined);
    assert.equal(enteredTags.includes(h.engine.tag(profileRailTestID)), false, 'Owner (profile) NEVER receives focus during Left entry');
    assert.equal(enteredTags.includes(h.engine.tag(searchRailTestID)), false, 'Search NEVER receives focus during Left entry');
    h.assertRailLockstep(true, 'rail opened cleanly on Home');

    // Once focus is inside the rail, native `destinations` prop is cleared (undefined, never []) so Up/Down work freely.
    assert.equal(h.railGuideProps()?.destinations, undefined, 'destinations prop clears once focus enters rail');

    // Verify full Up/Down traversal across every unified rail item (Search -> Home -> Saved -> Films -> Settings -> Owner).
    await h.engine.press('up');
    assert.equal(h.engine.focused, searchRailTestID, 'Up from Home reaches Search');
    await h.engine.press('down');
    assert.equal(h.engine.focused, homeRailTestID, 'Down from Search returns to Home');
    await h.engine.press('down');
    assert.equal(h.engine.focused, savedRailTestID, 'Down from Home reaches Saved');
    await h.engine.press('down');
    assert.equal(h.engine.focused, filmsRailTestID, 'Down from Saved reaches Films');
    await h.engine.press('down');
    assert.equal(h.engine.focused, settingsRailTestID, 'Down from Films reaches Settings');
    await h.engine.press('down');
    assert.equal(h.engine.focused, profileRailTestID, 'Down from Settings reaches Owner');

    // Right returns to Customize Home, collapses rail, and restores native `destinations` -> [Home].
    await h.engine.press('right');
    assert.equal(h.engine.focused, 'home-customize', 'Right returns cleanly to Customize Home');
    h.assertRailLockstep(false, 'rail closed cleanly after Right');
    const restoredDests = h.railGuideProps()?.destinations as Array<{tag?: number}> | undefined;
    assert.equal(restoredDests?.length, 1);
    assert.equal(restoredDests?.[0]?.tag, h.engine.tag(homeRailTestID), 'collapsed rail restores native destination to Home');
    assert.ok(h.observedRailDestinations().every(d => d === undefined || d.length > 0), 'destinations prop is never [] across open/close cycle');
  } finally {
    await h.dispose();
  }
});

test('Android TV: collapsed TVRail targets active destination and allows free Up/Down traversal once open', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}, platform: 'android'});
  try {
    await h.engine.focus('home-customize');
    await h.engine.settle();
    const homeRailTestID = registryModule.focusTestID(ids.rail, 'home');
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');
    const closedDests = h.railGuideProps()?.destinations as Array<{tag?: number}> | undefined;
    assert.equal(closedDests?.[0]?.tag, h.engine.tag(homeRailTestID), 'Android TV collapsed rail targets active Home item');

    await h.engine.press('left');
    assert.equal(h.engine.focused, homeRailTestID, 'Android TV Left from Customize Home lands on Home');
    assert.equal(h.railGuideProps()?.destinations, undefined, 'Android TV clears destinations once rail owns focus');
    await h.engine.press('up');
    assert.equal(h.engine.focused, searchRailTestID, 'Android TV Up traverses freely inside rail');
  } finally {
    await h.dispose();
  }
});

test('tvOS: pushing from Library Discover to a loading Detail page keeps focus out of left rail (Search never focused), lands on Play once hydrated, and Back returns cleanly to the card', async () => {
  const simpsons = {id: 'the-simpsons', libraryId: 'tv', kind: 'show' as const, title: 'The Simpsons'};
  const h = await createTVShellHarness({
    initialDestination: {kind: 'library', libraryId: 'tv'},
    libraries: [{id: 'tv', name: 'TV Shows', kind: 'show'}],
    platform: 'tvos',
  });
  try {
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');
    const tvRailTestID = registryModule.focusTestID(ids.rail, 'library:tv');
    const railItemTags = () => [searchRailTestID, registryModule.focusTestID(ids.rail, 'home'), tvRailTestID,
      registryModule.focusTestID(ids.rail, 'saved'), registryModule.focusTestID(ids.rail, 'settings'),
      registryModule.focusTestID(ids.rail, ids.profile)].map(id => h.engine.tag(id)).filter((t): t is number => t !== undefined);

    await h.engine.focus('films-card-1');
    await h.engine.settle();
    h.assertRailLockstep(false, 'on TV Shows Discover before pushing Detail');

    // Push Detail page for The Simpsons in LOADING state (no Play button mounted yet).
    const beforePushLog = h.engine.log.length;
    await h.openRoute({kind: 'title', entry: simpsons}, {loading: true});
    h.flushFrames();
    await h.engine.settle();

    // CRITICAL INVARIANTS during loading:
    // 1. Focus MUST stay inside the content pane's loading hold, NEVER escaping to Search or popping the rail open.
    assert.equal(h.engine.focused, 'title-loading-hold', 'loading Detail page holds focus inside the content pane');
    assert.notEqual(h.registry.capture()?.regionId, ids.rail, 'registry focus is NOT in the left rail while Detail loads');
    h.assertRailLockstep(false, 'left rail stays closed while Detail page loads');
    assert.equal(h.engine.focusable(searchRailTestID), false, 'rail Search is non-focusable while pushed Detail page loads');
    const railTags = new Set(railItemTags());
    const pushEvents = h.engine.log.slice(beforePushLog).map((entry: any) => entry.to).filter((tag: unknown): tag is number => typeof tag === 'number');
    assert.equal(pushEvents.some(tag => railTags.has(tag)), false, 'NO rail item (including Search) ever received focus during push/loading');

    // Detail page finishes hydrating -> Play CTA mounts and takes focus directly; rail stays closed!
    const beforeHydrateLog = h.engine.log.length;
    await h.setTitleLoading(false);
    h.flushFrames();
    await h.engine.settle();

    assert.equal(h.engine.focused, 'title-play', 'hydrated Detail page hands focus directly to Play CTA');
    h.assertRailLockstep(false, 'left rail stays closed after Detail hydration');
    const hydrateEvents = h.engine.log.slice(beforeHydrateLog).map((entry: any) => entry.to).filter((tag: unknown): tag is number => typeof tag === 'number');
    assert.equal(hydrateEvents.some(tag => railTags.has(tag)), false, 'NO rail item received focus during loading -> Play handoff');

    // Once hydrated and Play owns focus, intentional Left from Play can still open the rail cleanly (and Right returns to Play).
    assert.equal(h.engine.focusable(tvRailTestID), true, 'rail re-enables cleanly once hydrated Play holds focus');
    await h.engine.press('left');
    assert.equal(h.engine.focused, tvRailTestID, 'intentional Left from hydrated Detail opens rail on TV Shows');
    h.assertRailLockstep(true, 'rail opened intentionally from Detail');
    await h.engine.press('right');
    assert.equal(h.engine.focused, 'title-play', 'Right returns cleanly to Detail Play CTA');
    h.assertRailLockstep(false, 'rail closed cleanly back to Play');

    // Press Back from Detail -> Discover while Discover cards take a commit to re-enable (simulating disabled={!active.visible}).
    const beforeBackLog = h.engine.log.length;
    await h.popRoute({disableDiscoverDuringPop: true});
    h.flushFrames();
    await h.engine.settle();

    // Even while Discover cards are re-enabling, rail stays closed and Search NEVER gets focus!
    h.assertRailLockstep(false, 'left rail stays closed during Back transition before Discover cards re-enable');
    assert.equal(h.engine.focusable(searchRailTestID), false, 'rail Search stays guarded while Back restore waits on Discover card');

    // Discover cards re-enable -> focus returns cleanly to the remembered Simpsons card!
    await h.setDiscoverDisabled(false);
    h.flushFrames();
    await h.engine.settle();

    assert.equal(h.engine.focused, 'films-card-1', 'Back from Detail returns focus directly to remembered Discover card');
    h.assertRailLockstep(false, 'left rail stayed closed throughout Back return');
    const backEvents = h.engine.log.slice(beforeBackLog).map((entry: any) => entry.to).filter((tag: unknown): tag is number => typeof tag === 'number');
    assert.equal(backEvents.some(tag => railTags.has(tag)), false, 'NO rail item (including Search) ever received focus during Back');
  } finally {
    await h.dispose();
  }
});

test('tvOS: entering TVRail from Films lands directly on Films, clears autoFocus/focusGuide once open, and never jumps up to Search', async () => {
  const h = await createTVShellHarness({
    initialDestination: {kind: 'library', libraryId: 'films'},
    libraries: [
      {id: 'films', name: 'Films', kind: 'movie'},
      {id: 'tv', name: 'TV Shows', kind: 'show'},
    ],
    platform: 'tvos',
  });
  try {
    await h.engine.focus('films-card-1');
    await h.engine.settle();
    h.assertRailLockstep(false, 'closed on Films Discover');

    const filmsRailTestID = registryModule.focusTestID(ids.rail, 'library:films');
    const tvRailTestID = registryModule.focusTestID(ids.rail, 'library:tv');
    const savedRailTestID = registryModule.focusTestID(ids.rail, 'saved');
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');

    // Before entry: rail guide uses explicit destinations -> [Films] with autoFocus=false (no stray @[self] fallback).
    const closedGuide = h.railGuideProps();
    assert.equal(closedGuide?.autoFocus, false, 'closed entry-policy rail with live destinations disables autoFocus');
    assert.equal((closedGuide?.destinations as Array<{tag?: number}> | undefined)?.[0]?.tag, h.engine.tag(filmsRailTestID));

    const logStart = h.engine.log.length;
    await h.engine.press('left');
    h.flushFrames();
    await h.engine.settle();

    // Focus lands directly on Films and STAYS on Films after the rail expands — Search NEVER gets focus.
    assert.equal(h.engine.focused, filmsRailTestID, 'Left from Films lands and stays on Films in the expanded rail');
    const enteredTags = h.engine.log.slice(logStart).map((entry: any) => entry.to).filter((tag: unknown): tag is number => typeof tag === 'number');
    assert.equal(enteredTags.includes(h.engine.tag(searchRailTestID)), false, 'Search NEVER receives focus on Left entry from Films');
    h.assertRailLockstep(true, 'rail opened cleanly on Films');

    // Once open, both destinations AND autoFocus are cleared so tvOS removes the focusGuide cleanly.
    const openGuide = h.railGuideProps();
    assert.equal(openGuide?.destinations, undefined, 'destinations cleared once rail is open');
    assert.equal(openGuide?.autoFocus, false, 'autoFocus stays false once rail is open so tvOS removes the focusGuide');
    assert.ok(h.observedRailDestinations().every(d => d === undefined || d.length > 0), 'destinations prop is never []');

    // Vertical traversal works cleanly from Films in both directions.
    await h.engine.press('down');
    assert.equal(h.engine.focused, tvRailTestID, 'Down from Films moves directly to TV Shows');
    await h.engine.press('up');
    assert.equal(h.engine.focused, filmsRailTestID, 'Up returns to Films');
    await h.engine.press('up');
    assert.equal(h.engine.focused, savedRailTestID, 'Up from Films moves to Saved');

    // Right returns to Films card and re-arms closed rail destinations -> [Films] with autoFocus=false.
    await h.engine.press('right');
    assert.equal(h.engine.focused, 'films-card-1', 'Right returns cleanly to Films card');
    h.assertRailLockstep(false, 'rail collapsed after Right');
    assert.equal(h.railGuideProps()?.autoFocus, false);
    assert.equal((h.railGuideProps()?.destinations as Array<{tag?: number}> | undefined)?.[0]?.tag, h.engine.tag(filmsRailTestID));
  } finally {
    await h.dispose();
  }
});

for (const platform of ['android', 'tvos'] as const) {
  test(`${platform}: overflowing 14-library TVRail stays strictly inside the rail on rapid vertical traversal, clamps cleanly at Search/Owner, and enters cleanly on Left from Customize Home`, async () => {
    const libraries = Array.from({length: 14}, (_, index) => ({
      id: `lib-${index}`,
      name: index === 5 ? 'Music' : `Library ${index}`,
      kind: index === 5 ? 'music' : index % 2 === 0 ? 'movie' : 'show',
    }));
    const h = await createTVShellHarness({
      initialDestination: {kind: 'home'},
      libraries,
      platform,
    });
    try {
      const railOrder = [
        'search',
        'home',
        'saved',
        ...libraries.map(library => `library:${library.id}`),
        'settings',
        ids.profile,
      ];
      const railId = (key: string) => registryModule.focusTestID(ids.rail, key);

      // 1. Focus Home in the rail (as in step 1).
      await h.engine.focus('home-card-solo-leveling');
      await h.engine.settle();
      await h.engine.press('left');
      h.flushFrames();
      await h.engine.settle();
      assert.equal(h.engine.focused, railId('home'), 'Left from Home card lands on Home in overflowing TVRail');
      h.assertRailLockstep(true, 'overflowing rail open on Home');

      // 2. Rapidly press Down all the way from Home through all 14 libraries -> Settings -> Owner, plus 3 overshoot presses.
      // Never bounces back up (e.g. to Music) and never escapes sideways onto Customize Home!
      for (let index = 2; index < railOrder.length; index++) {
        await h.engine.press('down');
        assert.equal(h.engine.focused, railId(railOrder[index]!), `rapid Down step ${index - 1} reaches ${railOrder[index]}`);
        assert.equal(h.registry.capture()?.regionId, ids.rail, `focus stays inside TVRail at ${railOrder[index]}`);
        assert.notEqual(h.engine.focused, 'home-customize', `never escapes to Customize Home at ${railOrder[index]}`);
      }
      for (let extra = 0; extra < 3; extra++) {
        await h.engine.press('down');
        assert.equal(h.engine.focused, railId(ids.profile), `extra Down ${extra + 1} clamps cleanly on Owner/Profile`);
      }
      await h.engine.press('left');
      assert.equal(h.engine.focused, railId(ids.profile), 'Left on Owner/Profile clamps cleanly inside TVRail');

      // 3. Rapidly press Up all the way back to Search, plus 3 overshoot presses.
      for (let index = railOrder.length - 2; index >= 0; index--) {
        await h.engine.press('up');
        assert.equal(h.engine.focused, railId(railOrder[index]!), `rapid Up reaches ${railOrder[index]}`);
      }
      for (let extra = 0; extra < 3; extra++) {
        await h.engine.press('up');
        assert.equal(h.engine.focused, railId('search'), `extra Up ${extra + 1} clamps cleanly on Search`);
      }

      // 4. Move back down to Owner, then return to Home and navigate to Customize Home at the bottom of Home.
      await h.engine.focus(railId(ids.profile));
      await h.engine.settle();
      await h.engine.press('right');
      await h.engine.settle();
      assert.equal(h.engine.focused, 'home-card-solo-leveling', 'Right returns to Home card');
      h.assertRailLockstep(false, 'overflowing rail closed cleanly');

      await h.engine.press('down');
      await h.engine.settle();
      assert.equal(h.engine.focused, 'home-customize', 'Down reaches Customize Home at bottom of Home');

      // Down and Right on Customize Home clamp cleanly on Customize Home.
      await h.engine.press('down');
      assert.equal(h.engine.focused, 'home-customize', 'Down on Customize Home clamps cleanly');
      await h.engine.press('right');
      assert.equal(h.engine.focused, 'home-customize', 'Right on Customize Home clamps cleanly');

      // 5. Press Left from Customize Home -> enters TVRail cleanly on Home and expands shell + rail in lockstep!
      await h.engine.press('left');
      h.flushFrames();
      await h.engine.settle();
      assert.equal(h.engine.focused, railId('home'), 'Left from Customize Home enters overflowing TVRail cleanly on Home');
      assert.equal(h.registry.capture()?.regionId, ids.rail);
      h.assertRailLockstep(true, 'overflowing rail expanded cleanly after Left from Customize Home');
      assert.ok(h.observedRailDestinations().every(d => d === undefined || d.length > 0), 'destinations prop is never []');
    } finally {
      await h.dispose();
    }
  });
}

test('Search rail wires fallbackReturn nextFocusRight to keyboard key "a" so Right and Back exit the rail even with no prior pageFocus', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'search'}, platform: 'android'});
  try {
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');
    await h.engine.focus(searchRailTestID);
    await h.engine.settle();
    h.assertRailLockstep(true, 'rail open on Search with no prior pageFocus');
    assert.equal(h.routePageShiftX(), 270, 'Search route page shifts +270 while rail is open');

    // Right must jump straight to keyboard key 'a' (even though key 'a' sits far below Search rail item at y=380).
    await h.engine.press('right');
    await h.engine.settle();
    assert.equal(h.engine.focused, 'search-key-a', 'Right from Search rail item focuses keyboard key "a" via fallbackReturn');
    h.assertRailLockstep(false, 'rail collapses cleanly after Right into Search keyboard');
    assert.equal(h.routePageShiftX(), 0, 'Search route page shift returns to 0');

    // Fresh Search open: Back from open rail with no prior pageFocus also hands focus to key 'a' and collapses rail.
    const h2 = await createTVShellHarness({initialDestination: {kind: 'search'}, platform: 'android'});
    try {
      await h2.engine.focus(searchRailTestID);
      await h2.engine.settle();
      assert.equal(h2.back.dispatchBack(), true, 'Back from Search rail item is handled');
      await h2.engine.settle();
      assert.equal(h2.engine.focused, 'search-key-a', 'Back from Search rail item moves focus to keyboard key "a"');
      h2.assertRailLockstep(false, 'rail collapses cleanly after Back on Search');
    } finally {
      await h2.dispose();
    }
  } finally {
    await h.dispose();
  }
});

test('opening a full-screen route (Switch server) from an expanded rail resets wrapPages translateX to 0 via the always-attached animated style', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'search'}, platform: 'android'});
  try {
    const searchRailTestID = registryModule.focusTestID(ids.rail, 'search');
    await h.engine.focus(searchRailTestID);
    await h.engine.settle();
    assert.equal(h.routePageShiftX(), 270, 'wrapPages is shifted +270 while rail is expanded on Search');

    // Push full-screen Switch server route (does not keep rail): wrapPages MUST reset to translateX: 0!
    await h.openRoute({kind: 'servers'});
    assert.equal(h.routePageShiftX(), 0, 'full-screen pushed route resets wrapPages translateX to 0 (no +270px right shift)');
  } finally {
    await h.dispose();
  }
});

test('opening a full-screen route (Server settings) from Owner in the rail does not let TVShell rail Back swallow KEY_BACK while the rail opener is retained', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}, platform: 'android'});
  try {
    const profileRailTestID = registryModule.focusTestID(ids.rail, ids.profile);
    await h.engine.focus(profileRailTestID);
    await h.engine.settle();
    h.assertRailLockstep(true, 'rail open on Owner before opening Server settings');

    // Open full-screen server-settings route (does NOT keep the rail visible).
    // Even if TVLayerStack retains the rail opener so registry.capture() still mentions ids.rail,
    // TVShell's surface-scoped rail Back handler MUST NOT intercept KEY_BACK when railVisible is false.
    await h.openRoute({kind: 'server-settings', page: 'general'});
    await h.engine.settle();

    let serverSettingsBackCalled = 0;
    const offPageBack = h.back.registerBack(() => {
      serverSettingsBackCalled++;
      return true;
    }, {scope: 'shell'});
    try {
      assert.equal(h.back.dispatchBack(), true, 'KEY_BACK reaches server-settings/shell Back handler');
      assert.equal(serverSettingsBackCalled, 1, 'TVShell rail Back did not swallow KEY_BACK on full-screen Server settings');
    } finally {
      offPageBack();
    }
  } finally {
    await h.dispose();
  }
});

test('useScreenEntry on Kepler retries bounded frames when initial focus is zero after Modal teardown and stops once landed', async () => {
  const registry = registryModule.createFocusRegistry();
  let focusCalls = 0;
  let hostFocused = false;
  const host = {
    requestTVFocus() {
      focusCalls++;
      // Drop the very first request (simulating Kepler Modal teardown frame), succeed on the second.
      if (focusCalls === 2) {
        hostFocused = true;
        registry.didFocus({regionId: 'server-chooser', childId: 'server-0'});
      }
    },
  };
  registry.configure({id: 'server-chooser', order: ['server-0']});
  registry.attach({regionId: 'server-chooser', childId: 'server-0'}, host);

  const frames: Array<() => void> = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn: FrameRequestCallback) => { frames.push(() => fn(0)); return frames.length; };
  globalThis.cancelAnimationFrame = () => {};

  const screenMod = await screenModule(new URL('../src-next/kit/layout/Screen.tsx', import.meta.url), {
    react: React,
    'react-native': {Platform: {OS: 'kepler', isTV: true}, Text: 'Text', View: 'View'},
    '../../kit/theme': {useTheme: () => ({isTV: true, colors: {text: '#fff', textSecondary: '#aaa'}})},
    '../../kit/shell/visual': {shellType: () => ({})},
    '../../kit/focus': {useFocusRegistry: () => registry},
    '../navigation/back': {registerBack: () => () => {}},
  });

  let onLayout: (() => void) | undefined;
  const hookHost = createFabricHookHost(() => {
    onLayout = screenMod.useScreenEntry({regionId: 'server-chooser', childId: 'server-0'}, () => true);
  });
  try {
    await hookHost.mount();
    // Simulate zero focus after closing TVProfileMenu Modal.
    assert.equal(registry.capture(), undefined);
    onLayout?.();
    assert.equal(frames.length, 1, 'initial entry scheduled on next animation frame');
    frames.shift()?.();
    assert.equal(focusCalls, 1, 'first request sent while focus was zero');
    assert.equal(hostFocused, false);
    assert.equal(frames.length, 1, 'Kepler schedules confirmation retry when focus remained zero');
    frames.shift()?.();
    assert.equal(focusCalls, 2, 'retry lands focus after Modal teardown');
    assert.equal(hostFocused, true);
    assert.equal(frames.length, 0, 'confirmation loop stops immediately once focus lands');
  } finally {
    await hookHost.unmount();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  }
});

test('Music library tabs region screenStart routes Right from Music rail directly into Timecode Sessions instead of stopping on Discover tab', async () => {
  const registry = registryModule.createFocusRegistry();
  const tabsId = 'music.tabs';
  const shelfId = 'music.row.recently_added';
  const cardId = 'album:timecode-sessions';
  registry.mountRegion(tabsId, {});
  registry.mountRegion(shelfId, {});
  registry.configure({
    id: tabsId,
    entry: 'discover',
    order: ['discover', 'artists', 'albums'],
    edges: {left: ids.rail, down: shelfId},
    screenStart: {regionId: shelfId, childId: cardId},
    enabled: true,
  });
  registry.configure({
    id: shelfId,
    order: [cardId],
    edges: {left: ids.rail, up: tabsId},
    enabled: true,
  });
  registry.attach({regionId: tabsId, childId: 'discover'}, {requestTVFocus() {}});
  registry.attach({regionId: shelfId, childId: cardId}, {requestTVFocus() {}});

  const target = registry.fallbackReturnTo(ids.rail, 'left');
  assert.deepEqual(target, {regionId: shelfId, childId: cardId}, 'fallbackReturnTo uses tabs.region.screenStart to jump straight to Timecode Sessions');
});

test('Back from a full-screen page the profile menu opened returns focus to the rail\'s Profile item at once', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'settings'}, platform: 'android'});
  try {
    const profile = registryModule.focusTestID(ids.rail, ids.profile);
    await h.engine.focus('settings-playback');
    await h.engine.settle();
    await h.engine.focus(profile);
    await h.engine.settle();
    h.assertRailLockstep(true, 'rail open on Profile');
    await h.openRoute({kind: 'servers'});
    h.flushFrames(); await h.engine.settle();
    assert.equal(h.engine.focused, 'server-demo', 'the page takes focus');
    await h.popRoute();
    // Well inside the layer stack's own one-second deadline: the return must not come from its fallback.
    for (let i = 0; i < 6; i++) {h.flushFrames(); await h.engine.settle();}
    assert.equal(h.engine.focused, profile);
    h.assertRailLockstep(true, 'rail open again on Profile');
  } finally {
    await h.dispose();
  }
});

test('OK on Home from the rail waits for the first row to be drawn again, never landing on the control last used at the foot of the page', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}});
  try {
    await h.engine.focus('home-customize');
    await h.drawFirstRow(false);
    await h.engine.press('left');
    await h.engine.focus(registryModule.focusTestID(ids.rail, 'home'));
    await h.engine.press('select'); await h.engine.settle();
    assert.notEqual(h.engine.focused, 'home-customize', 'the page goes to its top, so focus does not stay at its foot');
    assert.equal(h.registry.capture()?.regionId, ids.rail, 'focus waits where it can be seen');
    h.assertRailLockstep(true, 'the rail stays open while it holds focus');
    await h.drawFirstRow(true);
    await new Promise(resolve => setTimeout(resolve, 300)); await h.engine.settle();
    assert.equal(h.engine.focused, 'home-card-solo-leveling');
    h.assertRailLockstep(false, 'the rail closes behind it');
  } finally {
    await h.dispose();
  }
});

test('tvOS: leaving the profile page without a choice puts focus back on the page, with the rail closed', async () => {
  const h = await createTVShellHarness({initialDestination: {kind: 'home'}, platform: 'tvos'});
  try {
    await h.engine.focus('home-card-solo-leveling');
    await h.engine.press('left');
    await h.engine.focus(registryModule.focusTestID(ids.rail, ids.profile));
    await h.engine.press('select');
    assert.equal(h.profileMenu().open, true);
    h.profileMenu().onOpenChange(false); await h.engine.settle();
    assert.equal(h.profileMenu().returnFocusRef.current, h.registry.child({regionId: ids.row('continue_watching'), childId: ids.entry(continueEntry)}), 'the window hands focus to the page as it goes');
    h.flushFrames(); await h.engine.settle();
    assert.equal(h.engine.focused, 'home-card-solo-leveling');
    h.assertRailLockstep(false, 'no focus is left on a closed rail');
    await h.engine.press('left');
    assert.equal(h.registry.capture()?.childId, 'home', 'the next Left enters the rail on the page\'s own item');
    h.assertRailLockstep(true, 'and opens it');
  } finally {
    await h.dispose();
  }
});
