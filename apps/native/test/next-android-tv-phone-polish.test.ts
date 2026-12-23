// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import {focusSpec, frameSpec, layout as designLayout, motionRules} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import * as kitModel from '../../../packages/client-core/src/presentation/kit-model';
import {PlaybackDock, playbackFence, type QueueScope} from '../../../packages/player-core/src';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {liveOverlayPaint, screenModule, stackSlotFixture, surfacePaintFixture, listeningCoverFixture} from './helpers/screen-harness.mjs';
import {tvFocusEngine} from './helpers/tv-focus-engine.mjs';
import * as registryModule from '../src-next/kit/focus/registry';
import * as layerStack from '../src-next/kit/focus/layer-stack';
import * as pageModal from '../src-next/kit/focus/tv-page-modal';
import * as useHostRefModule from '../src-next/kit/focus/useHostRef';
import * as cellNav from '../src-next/kit/focus/cell-navigation';
import * as homeStart from '../src-next/screens/home/home-start';
import * as shellModel from '../src-next/shell/model';
import * as focusModel from '../src-next/shell/tv-focus';
import * as controlModel from '../src-next/kit/controls/control-model';
import * as profileReturnModule from '../src-next/shell/tv-profile-return';
import * as keyboardModel from '../src-next/screens/search/keyboard';
import * as dockModel from '../src-next/kit/dock/model';
import {createTheme, fontFamilies, nativeType} from '../src-next/kit/theme';
import {headerWordmark} from '../src-next/kit/shell/brand';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const flatten = (value: any): Record<string, any> => Array.isArray(value) ? Object.assign({}, ...value.map(flatten)) : value ?? {};
const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
const ids = focusModel.tvFocusIds(authority);

test('Bug 1 (Android TV): TVRail keeps collapsable={false} on every wrapper around ScrollView across closed/open transitions so Fabric never flattens and blurs focused rail items', async () => {
  const prevRequire = (globalThis as any).require;
  (globalThis as any).require = () => 1;
  try {
    const theme = createTheme({isTV: true, width: 1920});
    const motion = {reduce: false, transforms: true, timing: () => ({duration: 0})};
    const registry = registryModule.createFocusRegistry();
    const animated = {
      default: {View: 'AnimatedView', Text: 'AnimatedText'},
      useSharedValue: (v: number) => React.useRef({value: v}).current,
      useAnimatedStyle: (fn: () => unknown) => fn(),
      withTiming: (v: unknown) => v,
      withDelay: (_d: number, v: unknown) => v,
    };
    const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
      react: {...React, default: React},
      '@portico/design': {motionRules, layout: designLayout},
      'react-native': {
        findNodeHandle: () => null,
        Image: 'Image',
        Platform: {OS: 'android', isTV: true},
        ScrollView: 'ScrollView',
        Text: 'Text',
        View: 'View',
      },
      'react-native-reanimated': animated,
      '../../../../packages/i18n/src': {defaultI18n},
      '../kit/controls': {Focusable: 'Focusable'},
      '../kit/focus': {...registryModule, FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry},
      './tv-focus': focusModel,
      '../kit/artwork': {ProfileFace: 'ProfileFace'},
      '../kit/Icon': {Icon: 'Icon'},
      '../kit/shell/brand': {headerWordmark},
      '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
      '../kit/theme': {useTheme: () => theme},
      '../kit/useMotion': {useMotion: () => motion},
      './model': shellModel,
      '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})},
      './tv-profile-return': profileReturnModule,
    });
    const profileRef = React.createRef<any>();
    let expanded = false;
    let tree: any;
    const host = createFabricHookHost(() => {
      tree = TVRail({
        authority,
        expanded,
        libraries: [{id: 'films', name: 'Films', kind: 'movie'}],
        hasLiveTV: true,
        destination: {kind: 'home'},
        profile: {id: 'prof', name: 'Demo'},
        onNavigate: () => {},
        onProfile: () => {},
        profileRef,
        onExpandedChange: () => {},
      });
    });
    try {
      await act(async () => {await host.mount();});
      const findPathToScroll = (node: any, trail: any[] = []): any[] | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) {
          for (const item of node) {
            const found = findPathToScroll(item, trail);
            if (found) return found;
          }
          return null;
        }
        if (node.type === 'ScrollView') return trail;
        if (node.props?.children) return findPathToScroll(node.props.children, [...trail, node]);
        return null;
      };
      for (const isOpen of [false, true, false]) {
        expanded = isOpen;
        await act(async () => {await host.rerender();});
        const ancestors = findPathToScroll(tree);
        assert.ok(ancestors && ancestors.length >= 4, `found wrapper path to ScrollView when expanded=${isOpen}`);
        const viewAncestors = ancestors.filter(ancestor => ancestor.type === 'View');
        assert.ok(viewAncestors.length >= 3, `expected structural View wrappers around ScrollView when expanded=${isOpen}`);
        for (const view of viewAncestors) {
          assert.equal(view.props.collapsable, false, `every View wrapping TVRail ScrollView must keep collapsable={false} when expanded=${isOpen}`);
        }
      }
    } finally {
      await host.unmount();
    }
  } finally {
    (globalThis as any).require = prevRequire;
  }
});

test('Bug 1 (Android TV): FocusRegion drops destinations immediately on rail focus entry (no tvOS clearingEntryGuide overwrite race) and Left works from TVRow card 0, TVKeyboard, and TVSearchVoice', async () => {
  const prevRequire = (globalThis as any).require;
  (globalThis as any).require = () => 1;
  const engine = await tvFocusEngine({platform: 'android', width: 1920, height: 1080});
  const R = engine.React;
  const react = {...R, default: R};
  const e = R.createElement;
  const theme = createTheme({isTV: true, width: 1920});
  const motion = {reduce: false, transforms: true, timing: () => ({duration: 0})};

  const railGuideTestID = `portico.region.${encodeURIComponent(ids.rail)}`;
  const railDestinationPropHistory: Array<readonly unknown[] | undefined> = [];
  const nativeSetDestinationCalls: number[][] = [];
  const SpiedTVFocusGuideView = R.forwardRef(function SpiedTVFocusGuideView(props: any, ref: any) {
    const isRail = props.testID === railGuideTestID;
    if (isRail) railDestinationPropHistory.push(props.destinations);
    // Simulate real React Native TVFocusGuideView.js passive useEffect running AFTER FocusRegion's useLayoutEffect.
    const guideRef = R.useRef(null);
    const mergedRef = R.useCallback((node: any) => {
      guideRef.current = node;
      if (node && isRail && !node.__wrappedSetDests) {
        const orig = node.setDestinations?.bind(node);
        node.__wrappedSetDests = true;
        node.setDestinations = (dests: any[]) => {
          nativeSetDestinationCalls.push(dests.map(d => typeof d === 'number' ? d : d?.tag).filter((v): v is number => typeof v === 'number'));
          orig?.(dests);
        };
      }
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    }, [isRail, ref]);
    R.useEffect(() => {
      if (!isRail || !guideRef.current) return;
      if (props.focusable === false) guideRef.current.setDestinations([]);
      else if (props.destinations !== undefined && props.destinations !== null) guideRef.current.setDestinations(props.destinations);
    }, [isRail, props.destinations, props.focusable]);
    return e(engine.native.TVFocusGuideView, {...props, ref: mergedRef});
  });

  const nativeWithSpy = {...engine.native, TVFocusGuideView: SpiedTVFocusGuideView};
  const animated = {
    ...engine.animated,
    default: {...engine.animated.default, View: engine.native.View, Text: engine.native.Text},
    useSharedValue: (initial: number) => R.useRef({value: initial}).current,
    useAnimatedStyle: (fn: () => Record<string, any>) => fn(),
    withTiming: (value: number) => value,
    withDelay: (_delay: number, value: number) => value,
  };
  const coveredMod = await screenModule(new URL('../src-next/kit/focus/CoveredLayer.tsx', import.meta.url), {
    react, 'react-native': nativeWithSpy, 'react-native-reanimated': animated, '../theme': {useTheme: () => theme},
  });
  const focusRegionMod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react, 'react-native': nativeWithSpy, 'react-native-reanimated': animated,
    '../theme': {useTheme: () => theme}, './registry': registryModule, './cell-navigation': cellNav,
    './CoveredLayer': coveredMod, './useHostRef': useHostRefModule,
  });
  const focus = {...registryModule, ...focusRegionMod, ...coveredMod};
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
    '../kit/layout/ListEdgeFade': {ListEdgeFade: StubView, useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})},
    './tv-profile-return': profileReturnModule,
  });
  const {NativeTVKeyboard} = await screenModule(new URL('../src-next/kit/search/TVKeyboard.tsx', import.meta.url), {
    react, 'react-native': engine.native,
    '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {Focusable}, '../focus': focus, '../Icon': {Icon: StubView},
    '../browse/presentation': {alpha: (c: string) => c, browseType: () => ({})},
    '../theme': {useTheme: () => theme},
    '../focus/useDestinationEntryFocus': {useDestinationEntryFocus() {}},
    '../../screens/search/keyboard': keyboardModel,
  });
  const {TVSearchVoice} = await screenModule(new URL('../src-next/kit/search/TVSearchContent.tsx', import.meta.url), {
    react, 'react-native': engine.native, 'react-native-svg': {default: StubView, Defs: StubView, LinearGradient: StubView, Rect: StubView, Stop: StubView},
    '@portico/design': {fieldSpec: {search: {height: {tv: 64}, radius: {tv: 12}, paddingX: {tv: 16}, gap: {tv: 12}}}, frameSpec},
    '../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../../../../../packages/client-core/src/presentation/search-model': {searchGroupLabel: () => '', topResultKindLabel: () => ''},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../screens/destinations/focus': {nativeDestinationFocusIds: () => ({})},
    '../../screens/home/model': {homeSubject: () => ({})},
    '../../screens/search/model': {nativeSearchChipCount: () => 0, nativeSearchEntryKey: () => ''},
    './TVSearchSection': {TVSearchSection: StubView},
    '../../screens/search/genre-tiles': {nativeSearchGenreTiles: () => []},
    '../artwork': {Artwork: StubView}, '../controls': {Button: StubView, Chip: StubView, Focusable},
    '../cards/primitives': {Parts: StubView, Progress: StubView}, '../focus': focus, '../Icon': {Icon: StubView},
    './Search': {TopResult: StubView}, '../layout/TVRow': {TVRow: ({children}: any) => children},
    '../layout/ListEdgeFade': {useWholeItems: () => ({container: {}, scroll: {}, item: () => ({}), focus() {}, pad: 0})},
    '../states': {StateView: StubView}, '../browse/presentation': {alpha: (c: string) => c},
    '../theme': {useTheme: () => theme}, '../frames/metrics': {useFrameMetrics: () => ({width: 1200, rightGutter: 96, bottomClear: 48, headingGap: 16, sectionGap: 32, cardRadius: 12})},
  });

  const registry = registryModule.createFocusRegistry();
  let mode: 'home' | 'search' = 'home';
  const activation = {visible: true, intent: 'enter' as const, revision: 1};
  const profileRef = R.createRef();

  function Harness() {
    const [open, setOpen] = R.useState(false);
    return e(focus.FocusProvider, {registry},
      e(engine.native.View, {style: {width: 1920, height: 1080}},
        mode === 'home'
          ? e(focus.FocusRegion, {
            id: ids.row('continue_watching'), orientation: 'horizontal', order: ['card-0', 'card-1'], entry: 'card-0',
            edges: {left: ids.rail}, style: {position: 'absolute', left: 200, top: 440, width: 1600, height: 260, flexDirection: 'row'},
          },
          e(Focusable, {focusId: 'card-0', testID: 'home-card-0', style: {width: 400, height: 225}}, 'Breaking Bad'),
          e(Focusable, {focusId: 'card-1', testID: 'home-card-1', style: {width: 400, height: 225}}, 'Card 2'))
          : e(engine.native.View, {style: {position: 'absolute', left: 200, top: 120, width: 520, height: 800}},
            e(NativeTVKeyboard, {
              id: 'tv.search.kb', value: '', onChangeText: () => {}, activation, leftRegionId: ids.rail,
            }),
            e(TVSearchVoice, {
              focus: {id: 'tv.search.kb.voice', enabled: true, edges: {left: ids.rail, up: 'tv.search.kb'}},
              title: 'Voice', description: 'Speak', busy: false, onPress: () => {},
            })),
        e(TVRail, {
          authority, expanded: open, enabled: true,
          libraries: [{id: 'films', name: 'Films', kind: 'movie'}],
          hasLiveTV: false, destination: mode === 'home' ? {kind: 'home'} : {kind: 'search'},
          profile: {id: 'prof', name: 'Demo'}, onNavigate: () => {}, onProfile: () => {},
          profileRef, onExpandedChange: setOpen,
        }),
      ),
    );
  }

  try {
    await engine.render(e(Harness));
    await engine.settle();
    const homeRailId = registryModule.focusTestID(ids.rail, 'home');
    const searchRailId = registryModule.focusTestID(ids.rail, 'search');
    const savedRailId = registryModule.focusTestID(ids.rail, 'saved');

    // 1. Home TVRow leftmost card -> Left enters TVRail on Home AND native setDestinations ends at [] (not overwritten back to [homeTag]).
    await engine.focus('home-card-0');
    await engine.settle();
    nativeSetDestinationCalls.length = 0;
    await engine.press('left');
    await engine.settle();
    assert.equal(engine.focused, homeRailId, 'Android TV Left from Home TVRow card 0 lands on Home in TVRail');
    assert.deepEqual(nativeSetDestinationCalls.at(-1), [], 'Android TV clears native TVFocusGuideView destinations to [] cleanly with no passive useEffect re-apply');
    assert.equal(railDestinationPropHistory.at(-1), undefined, 'destinations prop is undefined once Android TV rail owns focus');

    // Verify Up/Down traverse freely inside open rail without snapping back to Home.
    await engine.press('up');
    assert.equal(engine.focused, searchRailId, 'Up inside open Android TV rail reaches Search');
    await engine.press('down');
    await engine.press('down');
    assert.equal(engine.focused, savedRailId, 'Down inside open Android TV rail reaches Saved');

    // 2. Switch to TVSearchPage keyboard & voice -> Left from 'a', 'space', and 'voice' all enter TVRail on Search!
    mode = 'search';
    await engine.render(e(Harness));
    await engine.settle();

    await engine.focus('native-tv-keyboard-key-a');
    await engine.settle();
    await engine.press('left');
    await engine.settle();
    assert.equal(engine.focused, searchRailId, 'Android TV Left from TVKeyboard key "a" opens rail on Search');

    await engine.focus('native-tv-keyboard-key-space');
    await engine.settle();
    await engine.press('left');
    await engine.settle();
    assert.equal(engine.focused, searchRailId, 'Android TV Left from TVKeyboard Space key opens rail on Search');

    await engine.focus(registryModule.focusTestID('tv.search.kb.voice', 'voice'));
    await engine.settle();
    await engine.press('left');
    await engine.settle();
    assert.equal(engine.focused, searchRailId, 'Android TV Left from TVSearchVoice opens rail on Search');
  } finally {
    await engine.unmount();
    (globalThis as any).require = prevRequire;
  }
});

test('Bug 2 & Bug 3: TVShell keeps routeRailLayer at layers.navigation above stable z-ordered Detail wrapPages across Audio Player Back, and passes tvRailExpanded to NativePlaybackLayer', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const motion = {transforms: true, timing: () => ({duration: 0})};
  const registry = registryModule.createFocusRegistry();
  const useShared = (value: number) => React.useRef({value}).current;
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  let navStack: Array<{occurrence: string; route: any}> = [
    {occurrence: '0', route: {kind: 'shell', destination: {kind: 'home'}}},
    {occurrence: '1', route: {kind: 'audiobook', libraryId: 'books', id: 'scarlet'}},
  ];
  const navListeners = new Set<() => void>();
  const navigation = {
    subscribe: (listener: () => void) => {navListeners.add(listener); return () => {navListeners.delete(listener);};},
    getSnapshot: () => ({route: navStack.at(-1)!.route, revision: 1, authority}),
    presentationStack: () => navStack,
  };
  let lastRouteOptions: any;
  const runtime: any = {
    home: {getSnapshot: () => ({document: {...authority, rows: [], spotlight: []}})},
    playback: {},
    navigation,
    getSnapshot: () => ({
      authority, destination: {kind: 'home'}, libraries: [], hasLiveTV: false,
      profile: {id: 'prof', name: 'Demo'}, account: {actions: []}, selectionActive: false,
      contentVisible: false, homeVisible: false, homeObscured: false, mediaExpanded: false,
    }),
    subscribe: () => () => {},
    reportError(error: unknown) {throw error;},
    onDestination() {},
    scrollToTop() {},
    renderRoutes(options: any) {lastRouteOptions = options; return React.createElement('RoutesSlot', options);},
    renderSelection() {return null;},
    renderDestination() {return null;},
  };
  const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    ...stackSlotFixture,
    react: {...React, default: React},
    'react-native': {View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: useShared, withTiming: (v: unknown) => v},
    '@portico/design': {layout: designLayout},
    '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => motion},
    '../kit/navigation/back': back,
    '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
    '../platform/tv-menu': {useTVMenuCapture() {}},
    '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry, requestNativeFocus: () => true},
    './tv-focus': focusModel,
    './HomeScreen': {HomeScreen: 'HomeScreen'},
    '../screens/home/home-start': homeStart,
    './model': shellModel,
    './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './TVRail': {TVRail: 'TVRail'},
    './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './tv-profile-return': profileReturnModule,
    './NativePlaybackLayer': {NativePlaybackLayer: 'PlaybackLayer'},
    './UnreachableLine': {ShellUnreachableLine: () => null},
    '../kit/overlays/SurfacePaintHost': surfacePaintFixture,
    '../kit/dock/ListeningCoverBridge': listeningCoverFixture,
  });

  let tree: any;
  const host = createFabricHookHost(() => {tree = TVShell({runtime, snapshot: runtime.getSnapshot()});});
  try {
    await act(async () => {await host.mount();});

    // 1. On Detail route: routeRailLayer sits at theme.layers.navigation (20) above wrapPages (theme.layers.content = 2).
    const initialRailStyle = flatten(lastRouteOptions.rail?.props.style);
    assert.equal(initialRailStyle.zIndex, theme.layers.navigation, 'routeRailLayer has explicit zIndex=layers.navigation');
    assert.equal(lastRouteOptions.rail?.props.collapsable, false, 'routeRailLayer disables Fabric view flattening');
    const wrappedBefore = lastRouteOptions.wrapPages(React.createElement('DetailMarker'));
    assert.equal(flatten(wrappedBefore.props.style).zIndex, theme.layers.content, 'route wrapPages sits at layers.content strictly below navigation');
    assert.ok(initialRailStyle.zIndex > flatten(wrappedBefore.props.style).zIndex);

    // 2. Open full-screen Audio Player over Detail -> wrapPages STILL wraps Detail stably (no unmount/remount!).
    const playbackLayer = () => nodes(tree).find(n => n.type === 'PlaybackLayer');
    await act(() => playbackLayer().props.onTVListeningPresenceChange(true));
    assert.equal(lastRouteOptions.rail, undefined, 'rail hides while full-screen Audio Player covers Detail');
    assert.equal(typeof lastRouteOptions.wrapPages, 'function', 'wrapPages stays structurally mounted across Audio Player open so Detail CoveredLayer never remounts');
    const wrappedDuringAudio = lastRouteOptions.wrapPages(React.createElement('DetailMarker'));
    assert.equal(wrappedDuringAudio.type, wrappedBefore.type, 'wrapPages keeps the exact same AnimatedView wrapper type');
    assert.equal(flatten(wrappedDuringAudio.props.style).zIndex, theme.layers.content);

    // 3. Return via Back from full-screen Audio Player -> routeRailLayer returns strictly ABOVE Detail!
    await act(() => playbackLayer().props.onTVListeningPresenceChange(false));
    const restoredRailStyle = flatten(lastRouteOptions.rail?.props.style);
    assert.equal(restoredRailStyle.zIndex, theme.layers.navigation, 'routeRailLayer returns at zIndex=layers.navigation above Detail after Audio Player Back');
    assert.equal(lastRouteOptions.rail?.props.collapsable, false);

    // 4. Bug 3: Expanding TVRail propagates tvRailExpanded=true to NativePlaybackLayer, collapsing sets false.
    assert.equal(playbackLayer().props.tvRailExpanded, false, 'tvRailExpanded starts false');
    const tvRail = nodes(lastRouteOptions.rail).find(n => n.type === 'TVRail');
    await act(() => tvRail.props.onExpandedChange(true));
    assert.equal(playbackLayer().props.tvRailExpanded, true, 'expanding TVRail passes tvRailExpanded=true to NativePlaybackLayer');
    await act(() => tvRail.props.onExpandedChange(false));
    assert.equal(playbackLayer().props.tvRailExpanded, false, 'collapsing TVRail passes tvRailExpanded=false to NativePlaybackLayer');
  } finally {
    await host.unmount();
  }
});

test('Bug 3: TV DockHost + NowPlayingCard shifts, fades out, and disables focus on quiet pill when tvRailExpanded is true so it never overlaps page tabs', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const motion = {reduce: false, transforms: true, timing: () => ({duration: 0}), duration: () => 0};
  const animGetter = Symbol('animGetter');
  const readAnimStyle = (value: any): Record<string, any> => {
    if (Array.isArray(value)) return Object.assign({}, ...value.map(readAnimStyle));
    if (value && typeof value === 'object') {
      return typeof value[animGetter] === 'function' ? readAnimStyle(value[animGetter]()) : value;
    }
    return {};
  };
  const animated = {
    default: {View: 'AnimatedView'},
    useSharedValue: (v: number) => React.useRef({value: v}).current,
    useAnimatedStyle: (fn: () => unknown) => ({[animGetter]: fn}),
    withTiming: (v: unknown) => v,
  };
  const dockVisual = await screenModule(new URL('../src-next/kit/dock/visual.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {StyleSheet: {create: (s: any) => s}, Text: 'Text', View: 'View'},
    '../theme': {nativeType, useTheme: () => theme},
    './model': dockModel,
  });
  const {NowPlayingCard} = await screenModule(new URL('../src-next/kit/dock/NowPlayingCard.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': animated,
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: () => '0:00'},
    '../artwork': {AmbientArt: 'AmbientArt', Artwork: 'Artwork'},
    '../controls': {Button: 'Button', Focusable: 'Focusable'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../focus/registry': registryModule,
    '../focus': {FocusRegion: 'FocusRegion', useOptionalFocusRegistry: () => null},
    '../useMotion': {useMotion: () => motion},
    '../../platform/native-blur': {BlurView: 'BlurView', glassRecipe: () => ({nativeBlur: false})},
    '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}},
    './model': dockModel,
    './visual': dockVisual,
    '../navigation/back': {registerBack: () => () => {}},
  });
  const {DockHost} = await screenModule(new URL('../src-next/kit/dock/DockHost.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {View: 'View'},
    'react-native-reanimated': animated,
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    '../theme': {useTheme: () => theme},
    './MediaBar': {MediaBar: 'MediaBar'},
    './NowPlayingCard': {NowPlayingCard},
    './DockNotice': {DockNotice: 'DockNotice'},
    './model': dockModel,
    './visual': dockVisual,
    './useDockPresence': {useDockPresence: (wanted: unknown) => ({shown: wanted, style: {}})},
    './DockClearance': {useDockClearanceReport() {}},
    '../useMotion': {useMotion: () => motion},
  });

  const scope: QueueScope = {serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof', controllerId: 'ctrl', controllerEpoch: 'ep', commandLaneId: 'lane'};
  const dock = new PlaybackDock(scope);
  const fence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 's1', sourceId: 'src', itemId: 'scarlet', entryId: 'e1', generation: 1});
  dock.start({kind: 'audiobook', fence, queue: null, positionSeconds: 120, playing: true, expanded: false});
  const presentation = {
    local: {
      fence,
      identity: {id: 'scarlet', kind: 'audiobook' as const, title: 'A Study in Scarlet', subtitle: [{id: 'author', text: 'Sir Arthur Conan Doyle', role: 'identity' as const}]},
      durationSeconds: 3600,
      skipBackSeconds: 15,
      capabilities: {play: true, pause: true, stop: true, seek: true, previous: false, next: false, cast: false},
    },
  };

  let tvRailExpanded = false;
  let dockTree: any;
  let cardProps: any;
  let cardTree: any;
  const dockHost = createFabricHookHost(() => {
    dockTree = DockHost({
      testID: 'tv-now-playing',
      dock,
      snapshot: dock.getSnapshot(),
      presentation,
      onAction: () => {},
      visible: true,
      tvExpanded: false,
      tvRailExpanded,
    });
  });
  const cardHost = createFabricHookHost(() => {
    cardTree = cardProps ? NowPlayingCard(cardProps) : null;
  });
  try {
    await act(async () => {await dockHost.mount();});
    const syncCard = async (mount: boolean) => {
      const card = nodes(dockTree).find(n => n.type === NowPlayingCard);
      assert.ok(card, 'NowPlayingCard mounted');
      cardProps = card.props;
      if (mount) await act(async () => {await cardHost.mount();});
      else await act(async () => {await cardHost.rerender();});
      const quietRoot = nodes(cardTree).find(n => n.type === 'AnimatedView' && n.props.testID === 'tv-now-playing');
      const opener = nodes(quietRoot).find(n => n.type === 'Focusable');
      return {card, quietRoot, opener, style: readAnimStyle(quietRoot.props.style)};
    };

    const closed = await syncCard(true);
    assert.equal(closed.card.props.railExpanded, false);
    assert.equal(closed.quietRoot.props.pointerEvents, 'auto');
    assert.equal(closed.quietRoot.props.accessibilityElementsHidden, false);
    assert.equal(closed.opener.props.disabled, false);
    assert.equal(closed.style.opacity, 1);
    assert.deepEqual(closed.style.transform, [{translateX: 0}]);

    tvRailExpanded = true;
    await act(async () => {await dockHost.rerender();});
    const open = await syncCard(false);
    assert.equal(open.card.props.railExpanded, true);
    assert.equal(open.quietRoot.props.pointerEvents, 'none', 'quiet pill ignores pointer events when rail expands');
    assert.equal(open.quietRoot.props.accessibilityElementsHidden, true);
    assert.equal(open.quietRoot.props.importantForAccessibility, 'no-hide-descendants');
    assert.equal(open.opener.props.disabled, true, 'quiet pill opener cannot steal focus while rail is expanded');
    assert.equal(open.opener.props.focusable, false);
    assert.equal(open.style.opacity, 0, 'quiet pill fades completely out so it never overlaps Saved views / History / Recordings tabs');
    assert.deepEqual(open.style.transform, [{translateX: 270}], 'quiet pill slides right in lockstep with TVShell 270px shift');
  } finally {
    await cardHost.unmount();
    await dockHost.unmount();
  }
});

test('Bug 4: GuideChannelArt derives 2-letter name monograms for logo-less channels (no duplicate numeric channel numbers) and ChannelMark passes explicit width/height to Artwork', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const {ChannelMark} = await screenModule(new URL('../src-next/kit/artwork/ChannelMark.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {View: 'View', Text: 'Text', StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}}},
    '../../../../../packages/client-core/src/presentation/kit-model/index': {channelTint: kitModel.channelTint},
    '../theme': {useTheme: () => theme, fontFamilies},
    './Artwork': {Artwork: 'Artwork'},
  });
  const {GuideChannelArt, channelNameInitials, guideChannelMark} = await screenModule(new URL('../src-next/kit/live/NativeGuideRow.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn()},
    '../../../../../packages/client-core/src/guide': {SLOT_MS: 1800000, layoutRow: () => [], legacyChannel: () => undefined, nowNext: () => ({})},
    '../../../../../packages/client-core/src/presentation/live-availability': {channelUnavailableMessage: () => undefined},
    '../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../artwork': {ChannelMark},
    '../controls': {Focusable: 'Focusable'},
    '../focus': {FocusItem: 'FocusItem', useCovered: () => false},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (c: string) => c},
    '../theme': {useTheme: () => theme},
    './GuideLoadingMarker': {GuideLoadingMarker: 'GuideLoadingMarker'},
    './GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    './ProgrammeDetails': {ProgrammeFlags: 'ProgrammeFlags'},
    '../layout/Screen': {useScreenEntry: () => () => {}},
    '../../screens/settings-live/guide-pan-model': {nativeGuideCellWindow: () => ({cutLeft: 0, width: 0}), nativeGuideElapsedWidth: () => 0, nativeGuideTitleLines: () => 1},
    '../../screens/settings-live/guide-presentation': {cellFocusId: () => '', channelFocusId: () => '', nativeGuideNext: () => undefined, nativeProgrammeCaption: () => []},
    '../../tv/layout/guide-focus': {tvGuideNavigationCells: () => []},
    '../../screens/settings-live/tv-settings-focus': {livePageTakesFocus: () => false},
  });

  // Name monogram derivation
  assert.equal(channelNameInitials('Northwind News'), 'NN');
  assert.equal(channelNameInitials('Summit Sports'), 'SS');
  assert.equal(channelNameInitials('Lantern Movies'), 'LM');
  assert.equal(channelNameInitials('Hearth & Home'), 'HH');
  assert.equal(channelNameInitials('HBO'), 'HB');
  assert.equal(channelNameInitials('24/7 News'), 'NE');
  assert.equal(channelNameInitials('101'), '');

  // Logo-less channel without published server mark shows monogram ("NN"), never repeating "101".
  const noMark = guideChannelMark({id: 'c-101', sourceId: 's1', name: 'Northwind News', number: '101'});
  assert.equal(noMark.text, 'NN');
  assert.equal(noMark.seed, 's1:c-101');

  // Channel with published server mark keeps authoritative mark verbatim.
  const withMark = guideChannelMark({id: 'c-102', sourceId: 's1', name: 'Northwind News 24', number: '102', mark: {text: 'N24', seed: 'server:n24'}});
  assert.equal(withMark.text, 'N24');
  assert.equal(withMark.seed, 'server:n24');

  // Numeric-only name falls back to channel number; missing both falls back to "TV".
  assert.equal(guideChannelMark({id: 'c-num', sourceId: 's1', name: '101', number: '101'}).text, '101');
  assert.equal(guideChannelMark({id: 'c-empty', sourceId: 's1', name: '', number: ''}).text, 'TV');

  // GuideChannelArt renders ChannelMark with monogram text and passes explicit width/height to Artwork for logos.
  const logo = {uri: 'https://demo.getportico.tv/logo/1', cacheKey: 'logo:1'};
  const artEl = GuideChannelArt({
    channel: {id: 'c-1', sourceId: 's1', name: 'Movie channel', number: '1'} as any,
    source: logo,
    size: 36,
  });
  const markEl = ChannelMark(artEl.props);
  const label = nodes(markEl).find(n => n.type === 'Text');
  const artwork = nodes(markEl).find(n => n.type === 'Artwork');
  assert.equal(label?.props.children, 'MC', 'badge text shows monogram initials "MC" instead of repeating "1"');
  assert.equal(artwork?.props.width, 36, 'ChannelMark passes explicit width to Artwork so logos schedule immediately');
  assert.equal(artwork?.props.height, 36, 'ChannelMark passes explicit height to Artwork so logos schedule immediately');
});
