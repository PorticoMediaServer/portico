import {headerWordmark} from '../src-next/kit/shell/brand';
import * as layerStack from '../src-next/kit/focus/layer-stack.ts';
import * as pageModal from '../src-next/kit/focus/tv-page-modal.ts';
// @fabric-react
import * as homeStart from '../src-next/screens/home/home-start';
import {listeningCoverFixture, stackSlotFixture} from './helpers/screen-harness.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {surfacePaintFixture, screenModule} from './helpers/screen-harness.mjs';
import {createFocusRegistry} from '../src-next/kit/focus/registry';
import {createTheme} from '../src-next/kit/theme';
import * as shellModel from '../src-next/shell/model';
import * as focusModel from '../src-next/shell/tv-focus';
import * as overlayKeys from '../src-next/platform/overlay-keys';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const authority = {serverId: 's', accountId: 'a', profileId: 'p', epoch: 'e', viewerFence: 'v'};

for (const adapter of ['native', 'vega'] as const) for (const retirement of ['abort', 'successor', 'register'] as const) {
test(`${adapter}: the real TV shell retains its page opener and retires Menu before passive cleanup (${retirement})`, async t => {
  // The TV layer stack waits for an owed element on registry changes and falls back once at its deadline.
  t.mock.timers.enable({apis: ['setTimeout']});
  const deadline = () => t.mock.timers.tick(1000);
  const successorFirst = retirement === 'successor';
  const registry = createFocusRegistry(), ids = focusModel.tvFocusIds(authority), requests: string[] = [];
  const play = {regionId: ids.spotlight, childId: 'play'};
  const row = {regionId: ids.row('continue'), childId: 'actual-card'};
  registry.configure({id: row.regionId, order: [row.childId], entry: row.childId, screenStart: play});
  registry.attach(row, {requestTVFocus() {requests.push('card'); registry.didFocus(row);}});
  registry.configure({id: ids.spotlight, order: ['play'], entry: 'play'});
  registry.attach(play, {requestTVFocus() {requests.push('play'); registry.didFocus(play);}});
  const theme = createTheme({isTV: true, width: 1920}), motion = {transforms: false, timing: () => ({duration: 0})};
  const useShared = (value: number) => React.useRef({value}).current;
  const original = new AbortController();
  let keyboardVisible = false, dismissals = 0;
  const menu = await screenModule(new URL(adapter === 'native' ? '../src-next/platform/menu-key.ts'
    : '../../vega/src/overrides/native-next/platform/menu-key.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Keyboard: {isVisible: () => keyboardVisible, dismiss() {dismissals++;}}, Platform: {OS: 'android', isTV: true}, useTVEventHandler() {}},
    './overlay-keys': overlayKeys, '../../../../../native/src-next/platform/overlay-keys': overlayKeys,
  });
  const dispatch = () => menu.dispatchMenuKey({eventType: adapter === 'native' ? 'menu' : 'context_menu', eventKeyAction: 1});
  let menuFallback: (() => void) | undefined, menuSetup: (() => void | (() => void)) | undefined;
  let activeSetup: (() => void | (() => void)) | undefined, registrations = 0, retiredReads = 0, abortDuringRegistration = false;
  // Forward the intercepted effect signature, including the caller-owned dependencies.
  const forwardEffect = React.useEffect;
  const useEffect: typeof React.useEffect = (setup, deps) => forwardEffect(() => {
    activeSetup = setup;
    try {return setup();} finally {activeSetup = undefined;}
    // This fixture forwards the production effect's dependency list verbatim.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  let tree: any, root: any, routeRail: any, sessionRenders = 0;
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  let snapshot: any = {authority, destination: {kind: 'home'}, libraries: [], hasLiveTV: false, profile: {}, account: {actions: []}, selectionActive: false,
    homeVisible: true, homeObscured: false, mediaExpanded: false};
  const navigations: unknown[] = [], tops: unknown[] = [], menuCapture: boolean[] = [];
  let homeDocument: any = {...authority, rows: [], spotlight: [{entry: {id: 'movie', libraryId: 'movies', kind: 'movie', title: 'Movie', playback: {itemId: 'movie'}},
    reason: {kind: 'featured', text: {fallback: 'Featured'}}}]};
  // The real Back stack's shape: the TV layer stack keys one layer per route occurrence above the page.
  const home = {kind: 'shell', destination: {kind: 'home'}};
  let navStack: {occurrence: string; route: any}[] = [{occurrence: '0', route: home}], occurrences = 0;
  const navListeners = new Set<() => void>(), navNotify = () => {for (const listener of [...navListeners]) listener();};
  const navigation = {subscribe: (listener: () => void) => {navListeners.add(listener); return () => {navListeners.delete(listener);};},
    getSnapshot: () => ({route: navStack.at(-1)!.route, revision: 0, authority}), presentationStack: () => navStack};
  const routeOpen = (route: any) => {navStack = [...navStack, {occurrence: String(++occurrences), route}]; snapshot = {...snapshot, contentVisible: false}; navNotify();};
  const routeBack = () => {navStack = navStack.slice(0, -1); snapshot = {...snapshot, contentVisible: navStack.at(-1)!.route.kind === 'shell'}; navNotify();};
  const runtime = {home: {getSnapshot: () => ({document: homeDocument})}, playback: {}, navigation, retirementSignal: original.signal, getSnapshot: () => {
    if (original.signal.aborted) {retiredReads++; throw new Error('retired shell accessor');}
    return snapshot;
  }, subscribe: () => () => {}, reportError(error: unknown) {throw error;},
    onDestination: (destination: unknown) => navigations.push(destination), scrollToTop: (destination: unknown) => tops.push(destination),
    memory: {read: async () => undefined, remember: async () => {}},
    // The route layer's host, as assembly.renderRoutes attaches it: a claim into the route layer asks it.
    // The rail is drawn in the route layer, so it reaches the routes through this option.
    renderRoutes(options: any) {routeRail = options?.rail; if (options?.hostRef) options.hostRef.current = {requestTVFocus() {requests.push('layer-claim');}};}, renderSelection() {}, renderDestination() {}};
  const {NativeShell} = await screenModule(new URL('../src-next/shell/NativeShell.tsx', import.meta.url), {...stackSlotFixture, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
    '../kit/navigation/back': back,
    '../screens/home/home-start': homeStart,
    '../kit/overlays/SurfacePaintHost': surfacePaintFixture,
    '../kit/dock/DockClearance': {DockClearanceProvider: 'DockClearanceProvider'},
    '../kit/dock/ListeningCoverBridge': listeningCoverFixture,
    '../kit/dock/PlayerMorphBridge': {PlayerMorphProvider: 'PlayerMorphProvider', useInitialPlayerPagePaint: () => undefined, usePlayerMorphPublication() {}},
    '../platform/menu-key': {registerTVMenuFallback: (run: () => void) => {
      menuFallback = run; menuSetup = activeSetup; registrations++;
      const off = menu.registerTVMenuFallback(run);
      if (abortDuringRegistration) original.abort();
      return off;
    }},
    '../platform/tv-menu': {useTVMenuCapture: (capture: boolean) => {menuCapture.push(capture);}},
    react: {...React, default: React, useEffect}, 'react-native': {View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: useShared, withTiming: (v: unknown) => v},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({bottom: 0})}, '../kit/overlays': {OverlaysProvider: 'OverlaysProvider'},
    '../kit/shell': {AccountMenu: 'AccountMenu'}, '../kit/artwork': {StandardBackdrop: 'AccountMenu'}, '../kit/browse': {}, '../kit/shell/brand': {headerWordmark}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'}, '../kit/theme': {useTheme: () => theme}, '../kit/useMotion': {useMotion: () => motion},
    '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry, requestNativeFocus: () => {requests.push('layer-claim'); return true;}}, './tv-focus': focusModel, './HomeScreen': {HomeScreen: 'HomeScreen'}, './model': shellModel,
    './PhoneTabBar': {}, './MediumRail': {MediumRail: 'MediumRail'}, './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}}, './PhoneHomeHeader': {}, './TVRail': {TVRail: 'TVRail'}, './TVProfileMenu': {TVProfileMenu: 'ProfileMenu'},
    './UnreachableLine': {ShellUnreachableLine: () => null}, './NativePlaybackLayer': {NativePlaybackLayer: 'PlaybackLayer'}, './DesktopHeader': {},
  });
  const frames = new Map<number, FrameRequestCallback>(); let sequence = 0;
  const previousFrame = globalThis.requestAnimationFrame, previousCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = fn => {frames.set(++sequence, fn); return sequence;};
  globalThis.cancelAnimationFrame = id => {frames.delete(id);};
  const rootHost = createFabricHookHost(() => {root = NativeShell({runtime});});
  let sessionHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  try {
    await rootHost.mount();
    const session = nodes(root).find(node => node.type?.name === 'TVShell');
    sessionHost = createFabricHookHost(() => {sessionRenders++; tree = session.type({runtime, snapshot});});
    await act(async () => {await sessionHost!.mount();});
    const rail = () => nodes(routeRail).find(node => node.type === 'TVRail');
    // The page layer's own host (its CoveredLayer): the last fallback when nothing on the page can be restored.
    nodes(tree).find(node => node.type === 'CoveredLayer').props.hostRef.current = {requestTVFocus() {requests.push('page-claim');}};
    const beforeUnrelated = sessionRenders;
    await act(() => {
      registry.configure({id: 'unrelated-mounted-region', order: ['unrelated-action']});
      registry.attach({regionId: 'unrelated-mounted-region', childId: 'unrelated-action'}, {requestTVFocus() {}});
    });
    assert.equal(sessionRenders, beforeUnrelated, 'unrelated host/config commits do not rerender the entire shell');
    await act(() => {registry.didFocus(row); registry.didFocus({regionId: ids.rail, childId: 'home'}); rail().props.onExpandedChange(true);});
    assert.equal(registry.isRegionActive(row.regionId), true, 'rail retains the exact row opener, including its physical slot');
    assert.equal(back.dispatchBack(), true);
    assert.deepEqual(requests, ['card']);
    assert.equal(registry.capture()?.childId, row.childId);
    await act(() => rail().props.onNavigate({kind: 'home'}));
    assert.deepEqual(navigations, [], 'OK on the current rail item does not recreate the destination');
    assert.deepEqual(tops, [{kind: 'home'}]);
    await act(() => {registry.didFocus({regionId: ids.rail, childId: 'saved'}); rail().props.onNavigate({kind: 'saved'});});
    assert.deepEqual(navigations, [{kind: 'saved'}]);
    const beforeTimer = requests.length;
    await act(async () => {snapshot = {...snapshot, destination: {kind: 'saved'}, homeVisible: false}; await sessionHost!.rerender(); t.mock.timers.tick(800);});
    assert.equal(requests.length, beforeTimer, 'no 700ms enterNext timer hijacks focus after rail selection');
    await act(async () => {snapshot = {...snapshot, destination: {kind: 'home'}, homeVisible: true}; await sessionHost!.rerender();});
    // The player opening over the page keeps the page's focus as the page layer's opener and gives it back on close.
    registry.didFocus(row);
    await act(async () => {snapshot = {...snapshot, mediaExpanded: true}; await sessionHost!.rerender();});
    assert.equal(registry.isRegionActive(row.regionId), true, 'the covered page\'s opener is retained');
    registry.didBlur(row); await Promise.resolve();
    await act(async () => {snapshot = {...snapshot, mediaExpanded: false}; await sessionHost!.rerender();});
    assert.equal(requests.at(-1), 'card');
    assert.equal(registry.capture()?.childId, row.childId);
    // A logical full-listening close keeps the page covered until the listening screen actually goes.
    registry.didFocus(row);
    await act(async () => {snapshot = {...snapshot, mediaExpanded: true}; await sessionHost!.rerender();});
    const listening = () => nodes(tree).find(node => node.type === 'PlaybackLayer');
    await act(() => listening().props.onTVListeningPresenceChange(true));
    registry.didBlur(row); await Promise.resolve();
    const beforeExit = requests.length;
    await act(async () => {snapshot = {...snapshot, mediaExpanded: false}; await sessionHost!.rerender();});
    assert.equal(requests.length, beforeExit, 'logical close does not restore beneath retained listening paint');
    await act(() => listening().props.onTVListeningPresenceChange(false));
    assert.equal(requests.length, beforeExit + 1); assert.equal(requests.at(-1), 'card');
    // A route opening over the page asks for focus in the route layer once, again as elements attach,
    // and stops as soon as focus has moved off the page. No frame loop.
    const routePlay = {regionId: 'route-artist-actions', childId: 'play'};
    const beforeRouteOpen = requests.length;
    await act(async () => {routeOpen({kind: 'artist', id: 'a'}); await sessionHost!.rerender();});
    assert.deepEqual(requests.slice(beforeRouteOpen), ['layer-claim'], 'one claim as the route opens');
    registry.configure({id: routePlay.regionId, entry: routePlay.childId, order: [routePlay.childId]});
    await act(() => {registry.attach(routePlay, {requestTVFocus() {requests.push('route-play'); registry.didFocus(routePlay);}});});
    const asked = requests.slice(beforeRouteOpen).length;
    assert.ok(asked > 1 && requests.slice(beforeRouteOpen).every(value => value === 'layer-claim'), 'asked again as the route\'s elements attach');
    await act(() => {registry.didFocus(routePlay);});
    await act(() => {registry.configure({id: 'route-artist-more', order: ['more']});});
    assert.equal(requests.slice(beforeRouteOpen).length, asked, 'focus is inside the route: it stops');
    // Music player over an album: when the listening screen closes over the route, the route gets back the
    // exact element it had, not a container claim.
    await act(() => listening().props.onTVListeningPresenceChange(true));
    registry.didBlur(routePlay); await Promise.resolve();
    const beforeRouteClose = requests.length;
    await act(() => listening().props.onTVListeningPresenceChange(false));
    assert.deepEqual(requests.slice(beforeRouteClose), ['route-play'], 'focus returns to the album page\'s Play under the player');
    await act(async () => {routeBack(); await sessionHost!.rerender();});
    assert.equal(requests.at(-1), 'card', 'closing the route gives the page its card back');
    // Back from Watch live must not leave the Live guide with nothing focused: a route returned to gets back
    // the focus it had, here the programme the user watched from, also when Watch live was pressed in its panel.
    {
      const programme = {regionId: 'live-guide', childId: 'programme-2'}, playerControl = {regionId: 'channel-player', childId: 'pause'};
      registry.configure({id: programme.regionId, entry: programme.childId, order: [programme.childId]});
      registry.attach(programme, {requestTVFocus() {requests.push('guide-programme'); registry.didFocus(programme);}});
      registry.configure({id: playerControl.regionId, entry: playerControl.childId, order: [playerControl.childId]});
      registry.attach(playerControl, {requestTVFocus() {}});
      await act(async () => {routeOpen({kind: 'live'}); await sessionHost!.rerender();});
      await act(() => {registry.didFocus(programme);});
      await act(async () => {routeOpen({kind: 'channel', sourceId: 's', channelId: 'c'}); await sessionHost!.rerender();});
      await act(() => {registry.didFocus(playerControl);});
      const beforeBack = requests.length;
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      assert.deepEqual(requests.slice(beforeBack), ['guide-programme'], 'Back from Watch live lands on the programme it came from');
      const panel = {regionId: 'live-programme-panel', childId: 'watch'};
      registry.configure({id: panel.regionId, entry: panel.childId, order: [panel.childId]});
      registry.registerReturn(panel.regionId, registry.capture());
      registry.attach(panel, {requestTVFocus() {}});
      await act(() => {registry.didFocus(panel);});
      await act(async () => {routeOpen({kind: 'channel', sourceId: 's', channelId: 'c'}); await sessionHost!.rerender();});
      registry.attach(panel, null);
      await act(() => {registry.didFocus(playerControl);});
      const beforePanelBack = requests.length;
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      assert.deepEqual(requests.slice(beforePanelBack), ['guide-programme'], 'the panel is gone; Back lands on its programme');
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      await act(deadline);
    }
    const library = {regionId: 'actual-library-region', childId: 'actual-library-card'};
    registry.configure({id: library.regionId, entry: library.childId, order: [library.childId]});
    registry.attach(library, {requestTVFocus() {requests.push('library-card'); registry.didFocus(library);}});
    await act(async () => {snapshot = {...snapshot, destination: {kind: 'saved'}, homeVisible: false}; await sessionHost!.rerender(); registry.didFocus(library);
      registry.didFocus({regionId: ids.rail, childId: 'saved'}); rail().props.onExpandedChange(true);});
    assert.equal(back.dispatchBack(), true);
    assert.equal(requests.at(-1), 'library-card', 'rail return memory follows the actual destination page, not a former Home address');
    await act(async () => {snapshot = {...snapshot, destination: {kind: 'library', libraryId: 'movies'}, railDestination: {kind: 'library', libraryId: 'movies'},
      libraries: [{id: 'movies'}]}; await sessionHost!.rerender();});
    assert.deepEqual(rail().props.destination, {kind: 'library', libraryId: 'movies'}, 'the rail follows the actual title-highlighted page');
    {
      // Back from a title returns to the library card it was opened from, even when the grid
      // re-enables its cards a frame after the route has gone, never to the toolbar above it.
      const grid = {regionId: 'movies-grid', childId: 'blade-runner'}, toolbar = {regionId: 'movies-toolbar', childId: 'sort'};
      registry.configure({id: toolbar.regionId, entry: toolbar.childId, order: [toolbar.childId]});
      registry.attach(toolbar, {requestTVFocus() {requests.push('toolbar'); registry.didFocus(toolbar);}});
      const gridConfig = (enabled: boolean) => registry.configure({id: grid.regionId, entry: grid.childId, order: [grid.childId], neighbors: {previous: toolbar.regionId}, enabled});
      gridConfig(true);
      registry.attach(grid, {requestTVFocus() {requests.push('grid-card'); registry.didFocus(grid);}});
      await act(() => {registry.didFocus(grid);});
      await act(async () => {routeOpen({kind: 'title', id: 'blade-runner'}); await sessionHost!.rerender();});
      gridConfig(false);
      const before = requests.length;
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      assert.deepEqual(requests.slice(before), [], 'while the grid is still re-enabling, focus waits for its card');
      await act(() => {gridConfig(true);});
      assert.deepEqual(requests.slice(before), ['grid-card'], 'Back lands on the originating card, not the toolbar');
      // A card that never returns still falls back after the wait, as before.
      await act(() => {registry.didFocus(grid);});
      await act(async () => {routeOpen({kind: 'title', id: 'blade-runner'}); await sessionHost!.rerender();});
      gridConfig(false);
      const late = requests.length;
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      await act(deadline);
      assert.deepEqual(requests.slice(late), ['toolbar'], 'after the wait the usual fallback applies');
      // When nothing on the page can be restored (card, row and toolbar all unavailable), the page's
      // own layer takes focus (landing on its first focusable item), never the shell's container with nothing visible.
      await act(() => {registry.didFocus(grid);});
      await act(async () => {routeOpen({kind: 'title', id: 'blade-runner'}); await sessionHost!.rerender();});
      gridConfig(false); registry.configure({id: toolbar.regionId, entry: toolbar.childId, order: [toolbar.childId], enabled: false});
      const lost = requests.length;
      await act(async () => {routeBack(); await sessionHost!.rerender();});
      await act(deadline);
      assert.deepEqual(requests.slice(lost), ['page-claim'], 'the page layer takes focus itself');
      registry.configure({id: toolbar.regionId, entry: toolbar.childId, order: [toolbar.childId]});
      gridConfig(true);
    }
    const topsBefore = tops.length, navigationsBefore = navigations.length;
    // cb0ef443: a pushed destination hides the shell chrome. The rail is then absent,
    // so there is no retained hidden origin to act on; hiding alone navigates and
    // scrolls nothing.
    await act(async () => {routeOpen({kind: 'title', id: 'x'}); await sessionHost!.rerender();});
    assert.equal(nodes(tree).some(node => node.type === 'TVRail'), false, 'a pushed destination hides the rail');
    assert.equal(navigations.length, navigationsBefore, 'hiding the chrome by itself navigates nowhere');
    assert.equal(tops.length, topsBefore, 'hiding the chrome never scrolls the hidden origin');
    await act(async () => {navStack = [{occurrence: '0', route: home}]; navNotify(); snapshot = {...snapshot, destination: {kind: 'home'}, contentVisible: true, homeVisible: true, homeObscured: false, mediaExpanded: false}; await sessionHost!.rerender(); registry.didFocus(play);});
    await act(deadline);
    assert.equal(menuCapture.at(-1), false, 'Menu at the real Home opening focus returns to tvOS');
    registry.attachRegion(ids.rail, {requestTVFocus() {requests.push('rail'); registry.didFocus({regionId: ids.rail, childId: 'home'});}});
    const menuCalls: string[] = [];
    const focusOff = menu.registerFocusedMenu({}, () => menuCalls.push('focused'));
    const overlayOff = overlayKeys.registerOverlayKeys(() => {menuCalls.push('overlay'); return false;});
    try {
      keyboardVisible = true;
      assert.equal(dispatch(), true); assert.equal(dismissals, 1); assert.deepEqual(menuCalls, []);
      keyboardVisible = false;
      assert.equal(dispatch(), true); assert.deepEqual(menuCalls, ['overlay'], 'the owning inert overlay still blocks content');
      overlayOff();
      assert.equal(dispatch(), true); assert.deepEqual(menuCalls, ['overlay', 'focused']);
    } finally {keyboardVisible = false; overlayOff(); focusOff();}
    await act(() => {assert.equal(dispatch(), true);});
    assert.equal(registry.capture()?.regionId, ids.rail, 'ordinary context Menu enters the current rail');
    const beforeOpenRail = requests.length;
    await act(() => menuFallback!());
    assert.equal(requests.length, beforeOpenRail, 'context Menu consumes an already open rail');
    await act(() => {registry.didFocus(row);});
    assert.equal(menuCapture.at(-1), true, 'a focus move below Home captures Menu before Back returns to the top');
    await act(async () => {snapshot = {...snapshot, mediaExpanded: true}; await sessionHost!.rerender();});
    assert.equal(menuCapture.at(-1), true, 'playback retains Menu even if Home had the starting focus');
    const beforePlayer = requests.length;
    await act(() => menuFallback!());
    assert.equal(requests.length, beforePlayer, 'full player context Menu does nothing');
    // Actual ShellSession uses the shared resolved start; it must not keep the
    // former hardcoded Play yield when the real Home has no such action.
    // The rail belongs to the page layer: it is drawn again once the player has gone.
    assert.equal(rail(), undefined, 'no rail under the full player');
    await act(async () => {snapshot = {...snapshot, mediaExpanded: false}; await sessionHost!.rerender();});
    await act(async () => {
      rail().props.onExpandedChange(false);
      homeDocument = {...authority, rows: [], spotlight: []};
      registry.attach(play, null);
      registry.didFocus(row); await sessionHost!.rerender();
    });
    assert.equal(menuCapture.at(-1), false, 'admitted empty Home yields with retained prior row focus and no invented Customize');
    assert.equal(registry.config(ids.customize), undefined);
    const releaseOverlay = registry.retain(row);
    try {
      await act(async () => {await sessionHost!.rerender();});
      assert.equal(menuCapture.at(-1), true, 'the original overlay return lease keeps Menu while Home retains focus');
    } finally {await act(() => releaseOverlay());}
    assert.equal(menuCapture.at(-1), false, 'actual return-lease removal reopens Home yield without a second owner');
    await act(async () => {homeDocument = undefined; await sessionHost!.rerender();});
    assert.equal(menuCapture.at(-1), true, 'loading cannot infer an empty Home or release Menu');
    await act(async () => {homeDocument = {...authority, rows: [{id: 'deferred', title: 'Deferred', kind: 'ordinary', artworkShape: 'poster', entries: [], deferred: true}], spotlight: []}; await sessionHost!.rerender();});
    assert.equal(menuCapture.at(-1), true, 'admitted deferred-only Home is still waiting');
    await act(async () => {homeDocument = {...authority, rows: [], spotlight: []}; await sessionHost!.rerender();});
    assert.equal(menuCapture.at(-1), false);
    await act(() => {registry.didFocus({regionId: ids.rail, childId: 'home'}); rail().props.onExpandedChange(true);});
    assert.equal(menuCapture.at(-1), true, 'an open rail keeps its own Back step');
    const retained = menuFallback!, retainedSetup = menuSetup!;
    assert.equal(typeof retainedSetup, 'function');
    let successorCalls = 0;
    const successorOff = successorFirst ? menu.registerTVMenuFallback(() => {successorCalls++;}) : undefined;
    try {
      const beforeRetirement = requests.length;
      let reentrantCleanup: void | (() => void) = undefined;
      if (retirement === 'register') {
        abortDuringRegistration = true;
        reentrantCleanup = retainedSetup(); // Abort before the new registration returns its unsubscribe.
      } else original.abort(); // No React update/unmount has run: removal must be synchronous.
      assert.doesNotThrow(() => {assert.equal(dispatch(), successorFirst);});
      assert.equal(successorCalls, successorFirst ? 1 : 0);
      assert.doesNotThrow(retained, 'an independently retained original callback refuses before the guarded accessor');
      assert.equal(retiredReads, 0); assert.equal(requests.length, beforeRetirement);
      const beforeSetup = registrations;
      assert.equal(retainedSetup(), undefined, 'an already-retired original never registers a Menu observer');
      assert.equal(registrations, beforeSetup);
      reentrantCleanup?.();
      await sessionHost!.unmount(); sessionHost = undefined;
      assert.equal(dispatch(), successorFirst, 'old passive cleanup cannot erase the successor');
      assert.equal(successorCalls, successorFirst ? 2 : 0);
      assert.equal(retiredReads, 0); assert.equal(requests.length, beforeRetirement);
    } finally {successorOff?.();}

  } finally {
    await sessionHost?.unmount(); await rootHost.unmount();
    globalThis.requestAnimationFrame = previousFrame; globalThis.cancelAnimationFrame = previousCancel;
  }
  assert.equal(back.backRegistrations(), 0);
});
}

test('the real rail declares current-page entry and semantic Right return; native focus alone never navigates', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), ids = focusModel.tvFocusIds(authority), changes: boolean[] = [], navigations: unknown[] = [];
  const registry = createFocusRegistry(), returnTo = {regionId: ids.row('continue'), childId: 'remembered-card'};
  const nativeCard = {requestTVFocus() {throw new Error('Right must stay native, with no application focus request');}};
  registry.configure({id: returnTo.regionId, entry: 'first-card', order: ['first-card', returnTo.childId]});
  registry.attach(returnTo, nativeCard);
  const theme = createTheme({isTV: true, width: 1920}), platform = {OS: 'android'};
  let subscribeReturn!: (listener: () => void) => () => void;
  const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: {...h.react, useSyncExternalStore: (subscribe: typeof subscribeReturn, get: () => unknown) => {subscribeReturn = subscribe; return get();}}, '@portico/design': {motionRules}, 'react-native': {Image: 'Image', Platform: platform, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: (host: unknown) => host === nativeCard ? 719 : 720},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Rect: 'Rect', Stop: 'Stop', Path: 'Path'},
    'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
    '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'}, '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})}, './model': shellModel,
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
    });
  const render = () => h.render(() => TVRail({authority, libraries: [], hasLiveTV: false, destination: {kind: 'home'}, profile: {id: 'p', name: 'Actual'},
    onNavigate: (next: unknown) => navigations.push(next), onProfile() {}, profileRef: {current: null}, onExpandedChange: (open: boolean) => changes.push(open),
    returnTo}));
  const tree = render();
  const region = nodes(tree).find(node => node.type === 'FocusRegion');
  assert.equal(region.props.entry, 'home'); assert.equal(region.props.entryPolicy, 'entry');
  assert.equal(region.props.orientation, 'vertical');
  assert.equal(region.props.edges.right, ids.row('continue'));
  // Apple TV enters the closed rail by geometry, on whichever item is level with the page's focus: entering from the page
  // goes on to the current page's item, as Android TV's nextFocusLeft does. Android asks nothing.
  // The redirect waits a frame and is sent only while focus is still in the rail.
  const asked: string[] = [], focusRegion = registry.focusRegion, frames: (() => void)[] = [], raf = (globalThis as any).requestAnimationFrame;
  registry.focusRegion = (id: string) => {asked.push(id); return true;};
  (globalThis as any).requestAnimationFrame = (run: () => void) => frames.push(run);
  const flush = () => {for (const run of frames.splice(0)) run();};
  try {
    region.props.onFocusChange(true); region.props.onFocusChange(false); flush();
    assert.deepEqual(asked, [], 'Android TV enters by nextFocusLeft and is not redirected');
    platform.OS = 'ios';
    registry.didFocus({regionId: ids.rail, childId: 'search'});
    region.props.onFocusChange(true); region.props.onFocusChange(true); flush();
    assert.deepEqual(asked, [ids.rail], 'Apple TV: entering the rail from the page goes to its entry, once');
    region.props.onFocusChange(false); asked.length = 0;
    region.props.onFocusChange(true); registry.didFocus({regionId: 'route-title-play', childId: 'play'}); flush();
    assert.deepEqual(asked, [], 'Apple TV: focus that only passed through the rail on its way to the page is not pulled back');
  } finally {region.props.onFocusChange(false); registry.focusRegion = focusRegion; platform.OS = 'android'; (globalThis as any).requestAnimationFrame = raf;}
  changes.length = 0;
  const search = nodes(tree).find(node => node.type === 'Focusable' && node.props.focusId === 'search');
  const controls = (value: unknown) => nodes(value).filter(node => node.type === 'Focusable');
  assert.ok(controls(tree).every(node => node.props.nextFocusRight === 719), 'all rail entries, including Profile, target the exact live card rather than its region entry');
  let returnChanges = 0;
  const releaseReturn = subscribeReturn(() => {returnChanges++;});
  try {
    registry.configure({id: 'unrelated-rail-neighbor', order: ['action']});
    registry.attach({regionId: 'unrelated-rail-neighbor', childId: 'action'}, {requestTVFocus() {}});
    registry.didFocus(returnTo);
    assert.equal(returnChanges, 0, 'only the exact return host/enabled state can rerender the rail');
    registry.attach(returnTo, null);
    assert.equal(returnChanges, 1);
    assert.ok(controls(render()).every(node => node.props.nextFocusRight === undefined), 'a removed host leaves native region fallback intact');
    registry.attach(returnTo, {requestTVFocus() {}});
    assert.equal(returnChanges, 2);
    assert.ok(controls(render()).every(node => node.props.nextFocusRight === 720), 'a reattached card replaces the old native handle');
    registry.configure({id: returnTo.regionId, enabled: false});
    assert.equal(returnChanges, 3);
    const hidden = render();
    assert.ok(controls(hidden).every(node => node.props.nextFocusRight === undefined), 'a hidden destination cannot be a native return target');
    assert.equal(nodes(hidden).find(node => node.type === 'FocusRegion').props.edges.right, undefined,
      'the region guide must also release the hidden page, rather than routing native Right to its disabled guide');
    registry.configure({id: returnTo.regionId, enabled: true});
    assert.equal(returnChanges, 4);
    const restored = render();
    assert.equal(nodes(restored).find(node => node.type === 'FocusRegion').props.edges.right, returnTo.regionId);
    assert.ok(controls(restored).every(node => node.props.nextFocusRight === 720), 'reactivation restores the current real native host');
  } finally {releaseReturn();}
  region.props.onFocusChange(true);
  assert.deepEqual(changes, [true]); assert.deepEqual(navigations, []);
  assert.equal(search.props.onFocus, undefined, 'Up/Down has no application navigation handler');
  search.props.onPress(); assert.deepEqual(navigations, [{kind: 'search'}]);
});

test('the TV rail uses one unified scroll container with Search/Home/Saved at top, Live TV as a library item, and Settings/Profile at bottom', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), registry = createFocusRegistry(), theme = createTheme({isTV: true, width: 1920}), ids = focusModel.tvFocusIds(authority);
  let edges = {top: false, bottom: true};
  const {TVRail, tvRailSections} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: h.react, '@portico/design': {motionRules}, 'react-native': {Image: 'Image', Platform: {OS: 'android'}, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: () => null},
    'react-native-svg': {default: 'Svg', Path: 'Path'}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
    '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})}, './model': shellModel,
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges, scroll: {}})}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
  });
  const libraries = Array.from({length: 15}, (_, index) => ({id: `lib${index}`, name: `Library ${index}`, kind: index % 2 === 0 ? 'movie' : 'tv'}));
  const render = (live: boolean, libs = libraries, destination: shellModel.ShellDestination = {kind: 'home'}) => nodes(h.render(() => TVRail({authority, libraries: libs, hasLiveTV: live, destination, profile: {id: 'p', name: 'Actual'},
    onNavigate() {}, onProfile() {}, profileRef: {current: null}, onExpandedChange() {}})));
  const focusIds = (list: any[]) => list.filter(node => node.type === 'Focusable').map(node => node.props.focusId);
  const libraryKeys = libraries.map(library => 'library:' + library.id);

  // Pure section model keeps Saved in core and Live TV with libraries.
  const sectionsWithLive = tvRailSections(libraries, true);
  assert.deepEqual(sectionsWithLive.core.map((entry: any) => entry.key), ['search', 'home', 'saved']);
  assert.deepEqual(sectionsWithLive.libraries.map((entry: any) => entry.key), [...libraryKeys, 'live']);
  const sectionsNoLive = tvRailSections(libraries, false);
  assert.deepEqual(sectionsNoLive.core.map((entry: any) => entry.key), ['search', 'home', 'saved']);
  assert.deepEqual(sectionsNoLive.libraries.map((entry: any) => entry.key), libraryKeys);

  // Single unified ScrollView contains all rail items (no separate nested library scroller).
  const tree = render(true);
  const scrollers = tree.filter(node => node.type === 'ScrollView');
  assert.equal(scrollers.length, 1, 'exactly one unified ScrollView for the whole rail');
  const scroller = scrollers[0];
  assert.equal(scroller.props.contentContainerStyle.flexGrow, 1, 'content container grows to viewport so Settings/Profile rest at the bottom when space allows');
  const expectedOrder = ['search', 'home', 'saved', ...libraryKeys, 'live', 'settings', ids.profile];
  assert.deepEqual(focusIds(nodes(scroller)), expectedOrder, 'all destinations, libraries, Live TV, Settings, and Profile live inside the one unified ScrollView');
  assert.deepEqual(focusIds(tree), expectedOrder, 'no Focusable rail items live outside the unified ScrollView');
  assert.deepEqual(tree.find(node => node.type === 'FocusRegion').props.order, expectedOrder, 'FocusRegion order matches visual top-to-bottom order');

  // Verify section grouping inside the unified scroller.
  const coreGroup = tree.find(node => node.props?.testID === 'tv-rail-core');
  const librariesGroup = tree.find(node => node.props?.testID === 'tv-rail-libraries');
  const spacer = tree.find(node => node.props?.testID === 'tv-rail-spacer');
  const bottomGroup = tree.find(node => node.props?.testID === 'tv-rail-bottom');
  assert.deepEqual(focusIds(nodes(coreGroup)), ['search', 'home', 'saved'], 'Saved sits with Search and Home at the top, not mixed into libraries');
  assert.deepEqual(focusIds(nodes(librariesGroup)), [...libraryKeys, 'live'], 'Live TV is rendered alongside libraries as a regular library item');
  assert.equal(spacer.props.style.flexGrow, 1, 'flexible spacer pushes Settings and Profile to the bottom when un-overflowed');
  assert.ok(spacer.props.style.minHeight > 0, 'spacer preserves breathing room when overflowing');
  assert.deepEqual(focusIds(nodes(bottomGroup)), ['settings', ids.profile], 'Settings and Profile sit together at the bottom');

  // Edge fades follow unified ScrollView edges.
  assert.deepEqual(tree.filter(node => node.type === 'ListEdgeFade').map(node => node.props.edge), ['bottom'], 'at the top of an overflowing rail: bottom fades');
  edges = {top: true, bottom: false};
  assert.deepEqual(render(true).filter(node => node.type === 'ListEdgeFade').map(node => node.props.edge), ['top'], 'scrolled to the bottom of an overflowing rail: top fades');
  edges = {top: false, bottom: false};
  assert.deepEqual(render(true).filter(node => node.type === 'ListEdgeFade'), [], 'when everything fits on screen (e.g. 3-5 libraries): no fades');

  // Omitting Live TV when the server does not have it, and handling empty libraries cleanly.
  const withoutLive = render(false);
  assert.deepEqual(focusIds(withoutLive), ['search', 'home', 'saved', ...libraryKeys, 'settings', ids.profile], 'Live TV is omitted when hasLiveTV is false');
  assert.deepEqual(focusIds(nodes(withoutLive.find(node => node.props?.testID === 'tv-rail-libraries'))), libraryKeys);
  const onlyLive = render(true, []);
  assert.deepEqual(focusIds(nodes(onlyLive.find(node => node.props?.testID === 'tv-rail-libraries'))), ['live'], 'Live TV still renders in the libraries section when no other libraries exist');
  const emptyLibsNoLive = render(false, []);
  assert.equal(emptyLibsNoLive.find(node => node.props?.testID === 'tv-rail-libraries'), undefined, 'empty libraries section is omitted when neither libraries nor Live TV exist');
  assert.deepEqual(focusIds(emptyLibsNoLive), ['search', 'home', 'saved', 'settings', ids.profile]);

  // Active indicator bar and FocusRegion entry work for Saved, Live TV, Libraries, and Settings.
  for (const [dest, expectedEntry] of [
    [{kind: 'saved'}, 'saved'],
    [{kind: 'live'}, 'live'],
    [{kind: 'library', libraryId: 'lib12'}, 'library:lib12'],
    [{kind: 'settings'}, 'settings'],
  ] as const) {
    const activeTree = render(true, libraries, dest);
    assert.equal(activeTree.find(node => node.type === 'FocusRegion').props.entry, expectedEntry);
    const activeItem = activeTree.find(node => node.type === 'Focusable' && node.props.focusId === expectedEntry);
    assert.equal(activeItem.props.accessibilityState.selected, true, `${expectedEntry} marks selected`);
    const renderChild = Array.isArray(activeItem.props.children) ? activeItem.props.children[0] : activeItem.props.children;
    const renderedChildren = nodes(renderChild({focused: false}));
    assert.ok(renderedChildren.some(node => node.type === 'View' && node.props?.style?.left === -16 && node.props?.style?.width === 4),
      `${expectedEntry} renders the active accent bar`);
  }
});

test('the unified TV rail reveals focused items immediately without 120ms lag and ignores stale async measurements after blur', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), registry = createFocusRegistry(), theme = createTheme({isTV: true, width: 1920});
  const {TVRail, tvRailRevealOffset} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: h.react, '@portico/design': {motionRules}, 'react-native': {Image: 'Image', Platform: {OS: 'ios'}, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: () => null},
    'react-native-svg': {default: 'Svg', Path: 'Path'}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
    '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, reduce: false, timing: () => ({duration: 0})})}, './model': shellModel,
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: true}, scroll: {}})}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
  });

  // Pure reveal-offset checks: non-overflowing rail never scrolls; overflowing rail clears top/bottom fades and clamps cleanly.
  assert.equal(tvRailRevealOffset({y: 600, height: 76, offset: 0, viewport: 898, contentHeight: 898, clear: 64}), undefined, 'no scroll when content fits viewport');
  assert.equal(tvRailRevealOffset({y: 16, height: 64, offset: 0, viewport: 898, contentHeight: 1576, clear: 64}), undefined, 'top item already visible at offset 0');
  assert.equal(tvRailRevealOffset({y: 16, height: 64, offset: 240, viewport: 898, contentHeight: 1576, clear: 64}), 0, 'focusing Search scrolls cleanly back to top');
  assert.equal(tvRailRevealOffset({y: 950, height: 64, offset: 0, viewport: 898, contentHeight: 1576, clear: 64}), 180, 'focusing a lower library reveals it clear of the bottom fade');
  assert.equal(tvRailRevealOffset({y: 1480, height: 76, offset: 500, viewport: 898, contentHeight: 1576, clear: 64}), 678, 'focusing Profile clamps at max scroll offset');
  assert.equal(tvRailRevealOffset({y: 500, height: 64, offset: 200, viewport: 898, contentHeight: 1576, clear: 64}), undefined, 'item already clear of both fades does not scroll');

  // Live ScrollView + FocusWithin integration on a 15-library rail.
  const libraries = Array.from({length: 15}, (_, index) => ({id: `lib${index}`, name: `Library ${index}`, kind: 'movie'}));
  const tree = nodes(h.render(() => TVRail({authority, libraries, hasLiveTV: true, destination: {kind: 'home'}, profile: {id: 'p', name: 'Actual'},
    onNavigate() {}, onProfile() {}, profileRef: {current: null}, onExpandedChange() {}})));
  const scroller = tree.find(node => node.type === 'ScrollView');
  const within = tree.find(node => node.type === 'FocusWithin');
  const contentView = Array.isArray(within.props.children) ? within.props.children[0] : within.props.children;
  const scrollCalls: unknown[] = [];
  scroller.props.ref.current = {scrollTo: (args: unknown) => scrollCalls.push(args)};
  contentView.props.ref.current = {};
  scroller.props.onLayout({nativeEvent: {layout: {height: 898}}});
  scroller.props.onContentSizeChange(384, 1576);
  scroller.props.onScroll({nativeEvent: {contentOffset: {y: 0}, contentSize: {height: 1576}, layoutMeasurement: {height: 898}}});

  // 1. Synchronous tracked onLayout path (no timer, no measureLayout round-trip needed!).
  const librariesSection = tree.find(node => node.props?.testID === 'tv-rail-libraries');
  const lowerItem = tree.find(node => node.type === 'Focusable' && node.props.focusId === 'library:lib10');
  const lowerHost = {tag: 99};
  lowerItem.props.ref(lowerHost);
  librariesSection.props.onLayout({nativeEvent: {layout: {y: 234}}});
  lowerItem.props.onLayout({nativeEvent: {layout: {y: 700, height: 64}}});
  within.props.onChange(true, lowerHost);
  assert.deepEqual(scrollCalls, [{y: 180, animated: true}], 'tracked onLayout scrolls immediately with zero debounce delay');

  // 2. Fallback measureLayout path also scrolls immediately (zero 120ms timer), and ignores stale callbacks after blur.
  let pendingCallback: ((x: number, y: number, w: number, h: number) => void) | undefined;
  const deferredHost = {
    measureLayout(_target: unknown, onSuccess: (x: number, y: number, w: number, h: number) => void) {pendingCallback = onSuccess;},
  };
  const region = tree.find(node => node.type === 'FocusRegion');
  within.props.onChange(true, deferredHost);
  region.props.onFocusChange(false);
  pendingCallback?.(0, 1464, 320, 76);
  assert.equal(scrollCalls.length, 1, 'blurring the rail ignores late measureLayout callbacks');
});

test('open TVRail chains explicit nextFocusUp and nextFocusDown across the unified list while keeping nextFocusRight intact', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), registry = createFocusRegistry(), theme = createTheme({isTV: true, width: 1920}), ids = focusModel.tvFocusIds(authority);
  const returnTo = {regionId: ids.row('continue'), childId: 'card-0'};
  const returnHost = {tag: 999, requestTVFocus() {}};
  registry.configure({id: returnTo.regionId, entry: returnTo.childId, order: [returnTo.childId]});
  registry.attach(returnTo, returnHost);
  const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: h.react, '@portico/design': {motionRules},
    'react-native': {Image: 'Image', Platform: {OS: 'ios'}, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: (host: any) => host?.tag ?? null},
    'react-native-svg': {default: 'Svg', Path: 'Path'}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
    '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, reduce: false, timing: () => ({duration: 0})})}, './model': shellModel,
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
  });
  const libraries = [{id: 'films', name: 'Films', kind: 'movie'}, {id: 'tv', name: 'TV Shows', kind: 'tv'}];
  const renderRail = (expanded: boolean) => nodes(h.render(() => TVRail({
    authority, libraries, hasLiveTV: true, destination: {kind: 'home'}, profile: {id: 'p', name: 'Actual'},
    onNavigate() {}, onProfile() {}, profileRef: {current: null}, onExpandedChange() {}, returnTo, expanded,
  })));

  // Attach mounted host nodes for every rail item.
  const initial = renderRail(false).filter(node => node.type === 'Focusable');
  const handles = new Map<string, number>();
  initial.forEach((node, index) => {
    const tag = 100 + index;
    handles.set(node.props.focusId, tag);
    node.props.ref({tag});
  });

  // Closed rail on tvOS: no vertical handles wired (single-entry UIFocusGuide handles entry).
  const closed = renderRail(false).filter(node => node.type === 'Focusable');
  assert.ok(closed.every(node => node.props.nextFocusUp === undefined && node.props.nextFocusDown === undefined && node.props.nextFocusLeft === undefined), 'closed tvOS rail omits vertical focus chaining');

  // Open rail: every consecutive item chains nextFocusUp/nextFocusDown across search -> home -> saved -> films -> tv -> live -> settings -> profile,
  // with explicit self-clamps at top (Search Up), bottom (Profile Down), and Left on every item.
  const openItems = renderRail(true).filter(node => node.type === 'Focusable');
  const order = ['search', 'home', 'saved', 'library:films', 'library:tv', 'live', 'settings', ids.profile];
  assert.deepEqual(openItems.map(node => node.props.focusId), order);
  openItems.forEach((node, index) => {
    const selfHandle = handles.get(order[index]!);
    const expectedUp = index > 0 ? handles.get(order[index - 1]!) : selfHandle;
    const expectedDown = index < order.length - 1 ? handles.get(order[index + 1]!) : selfHandle;
    assert.equal(node.props.nextFocusUp, expectedUp, `${order[index]} nextFocusUp`);
    assert.equal(node.props.nextFocusDown, expectedDown, `${order[index]} nextFocusDown`);
    assert.equal(node.props.nextFocusLeft, selfHandle, `${order[index]} clamps nextFocusLeft to self`);
    assert.equal(node.props.nextFocusRight, 999, `${order[index]} preserves nextFocusRight return handle`);
  });
});

test('overflowing TVRail disables conflicting Android scroll animations, resists stale onScroll during rapid repeats, keeps Android chains live before open, and reveals active entry on close', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), registry = createFocusRegistry(), theme = createTheme({isTV: true, width: 1920}), ids = focusModel.tvFocusIds(authority);
  const platform = {OS: 'android', isTV: true};
  const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: h.react, '@portico/design': {motionRules},
    'react-native': {Image: 'Image', Platform: platform, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: (host: any) => host?.tag ?? null},
    'react-native-svg': {default: 'Svg', Path: 'Path'}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
    '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, reduce: false, timing: () => ({duration: 0})})}, './model': shellModel,
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: true}, scroll: {}})}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
  });

  const libraries = Array.from({length: 14}, (_, index) => ({id: `lib${index}`, name: `Library ${index}`, kind: index % 2 === 0 ? 'movie' : 'tv'}));
  const renderRail = (expanded: boolean, destination: shellModel.ShellDestination = {kind: 'home'}) => nodes(h.render(() => TVRail({
    authority, libraries, hasLiveTV: true, destination, profile: {id: 'p', name: 'Owner'},
    onNavigate() {}, onProfile() {}, profileRef: {current: null}, onExpandedChange() {}, expanded,
  })));

  // Attach host handles for every item.
  const firstTree = renderRail(false);
  const handles = new Map<string, number>();
  const hosts = new Map<string, {tag: number}>();
  firstTree.filter(node => node.type === 'Focusable').forEach((node, index) => {
    const host = {tag: 200 + index};
    handles.set(node.props.focusId, host.tag);
    hosts.set(node.props.focusId, host);
    node.props.ref(host);
  });

  // 1. On Android TV, ScrollView disables competing scroll animations/clipping and wires vertical + left handles even before `open` flips true.
  const closedAndroid = renderRail(false);
  const scroller = closedAndroid.find(node => node.type === 'ScrollView');
  assert.equal(scroller.props.focusable, false, 'Android TV TVRail ScrollView is non-focusable so it never steals focus or escapes to page content');
  assert.equal(scroller.props.scrollAnimationEnabled, false, 'TVRail ScrollView disables native scroll animations that fight rapid D-pad repeats');
  assert.equal(scroller.props.removeClippedSubviews, false, 'TVRail ScrollView never clips off-screen rail items');
  assert.equal(scroller.props.snapToAlignment, 'item', 'Android TV TVRail uses item snap alignment so ReactScrollView.arrowScroll bypasses AOSP ScrollView self-focus-stealing');
  const focusRegion = closedAndroid.find(node => node.type === 'FocusRegion');
  assert.deepEqual(focusRegion.props.stops, {left: true, up: true, down: true}, 'TVRail FocusRegion traps Left, Up, and Down');
  assert.equal(focusRegion.props.nextFocusUp, handles.get('search'), 'Android TV FocusRegion clamps Up to top rail item');
  assert.equal(focusRegion.props.nextFocusDown, handles.get(ids.profile), 'Android TV FocusRegion clamps Down to bottom rail item');
  assert.equal(focusRegion.props.nextFocusLeft, handles.get('home'), 'Android TV FocusRegion clamps Left to active rail entry');
  const homeClosed = closedAndroid.find(node => node.type === 'Focusable' && node.props.focusId === 'home');
  const searchClosed = closedAndroid.find(node => node.type === 'Focusable' && node.props.focusId === 'search');
  const profileClosed = closedAndroid.find(node => node.type === 'Focusable' && node.props.focusId === ids.profile);
  assert.equal(homeClosed.props.nextFocusDown, handles.get('saved'), 'Android TV wires nextFocusDown on frame 0 before TVShell commits open=true');
  assert.equal(searchClosed.props.nextFocusUp, handles.get('search'), 'top rail item clamps nextFocusUp to self');
  assert.equal(profileClosed.props.nextFocusDown, handles.get(ids.profile), 'bottom rail item clamps nextFocusDown to self');
  assert.equal(profileClosed.props.nextFocusLeft, handles.get(ids.profile), 'rail items clamp nextFocusLeft to self');

  // If a neighbor node temporarily detaches (e.g. during library list update), verticalProps self-clamps
  // instead of omitting nextFocusDown and letting Android ViewGroup focus search escape to Customize Home.
  const savedNode = firstTree.find(node => node.type === 'Focusable' && node.props.focusId === 'saved');
  savedNode.props.ref(null);
  const detachedNeighborTree = renderRail(true);
  const homeWithDetachedNeighbor = detachedNeighborTree.find(node => node.type === 'Focusable' && node.props.focusId === 'home');
  assert.equal(homeWithDetachedNeighbor.props.nextFocusDown, handles.get('home'), 'missing neighbor self-clamps nextFocusDown instead of leaking out of rail');
  savedNode.props.ref(hosts.get('saved'));

  // 2. Wire layout geometry for the overflowing 14-library rail and verify Android rapid reveals use animated: false and close resets scroll to Home.
  const openTree = renderRail(true);
  const openScroller = openTree.find(node => node.type === 'ScrollView');
  const within = openTree.find(node => node.type === 'FocusWithin');
  const scrollCalls: Array<{y: number; animated: boolean}> = [];
  openScroller.props.ref.current = {scrollTo: (args: {y: number; animated: boolean}) => scrollCalls.push(args)};
  openScroller.props.onLayout({nativeEvent: {layout: {height: 880}}});
  openScroller.props.onContentSizeChange(384, 1576);
  openTree.find(node => node.props?.testID === 'tv-rail-core').props.onLayout({nativeEvent: {layout: {y: 0}}});
  openTree.find(node => node.props?.testID === 'tv-rail-libraries').props.onLayout({nativeEvent: {layout: {y: 236}}});
  openTree.find(node => node.props?.testID === 'tv-rail-bottom').props.onLayout({nativeEvent: {layout: {y: 1380}}});
  openTree.find(node => node.type === 'Focusable' && node.props.focusId === 'home').props.onLayout({nativeEvent: {layout: {y: 72, height: 64}}});
  openTree.find(node => node.type === 'Focusable' && node.props.focusId === 'library:lib10').props.onLayout({nativeEvent: {layout: {y: 720, height: 64}}});
  openTree.find(node => node.type === 'Focusable' && node.props.focusId === ids.profile).props.onLayout({nativeEvent: {layout: {y: 72, height: 76}}});

  const openRegion = openTree.find(node => node.type === 'FocusRegion');
  openRegion.props.onFocusChange(true);
  scrollCalls.length = 0;

  // Rapidly focus lower library then Profile -> Android scrolls synchronously (animated: false) with no 250ms ValueAnimator race.
  within.props.onChange(true, hosts.get('library:lib10'));
  within.props.onChange(true, hosts.get(ids.profile));
  assert.deepEqual(scrollCalls, [
    {y: 220, animated: false},
    {y: 696, animated: false},
  ], 'Android TV rapid rail focus reveals synchronously without conflicting ValueAnimator scrolls');

  // Closing the rail while scrolled at bottom (y=696) immediately scrolls active entry (Home) back into view!
  openRegion.props.onFocusChange(false);
  assert.deepEqual(scrollCalls.at(-1), {y: 0, animated: false}, 'closing a scrolled overflowing rail immediately brings active Home entry back on-screen');

  // 3. On animated platforms (ios), stale intermediate onScroll frames during rapid repeats never drag offset backwards.
  platform.OS = 'ios';
  const iosTree = renderRail(true);
  const iosScroller = iosTree.find(node => node.type === 'ScrollView');
  const iosWithin = iosTree.find(node => node.type === 'FocusWithin');
  const iosScrollCalls: Array<{y: number; animated: boolean}> = [];
  iosScroller.props.ref.current = {scrollTo: (args: {y: number; animated: boolean}) => iosScrollCalls.push(args)};
  iosScroller.props.onScroll({nativeEvent: {contentOffset: {y: 0}, contentSize: {height: 1576}, layoutMeasurement: {height: 880}}});
  iosTree.find(node => node.type === 'Focusable' && node.props.focusId === 'library:lib11').props.onLayout({nativeEvent: {layout: {y: 792, height: 64}}});
  iosWithin.props.onChange(true, hosts.get('library:lib10'));
  assert.deepEqual(iosScrollCalls, [{y: 220, animated: true}]);
  // Stale intermediate onScroll frame arrives while animated scroll is still moving (y=40 instead of 220), then user presses Down again!
  iosScroller.props.onScroll({nativeEvent: {contentOffset: {y: 40}, contentSize: {height: 1576}, layoutMeasurement: {height: 880}}});
  iosWithin.props.onChange(true, hosts.get('library:lib11'));
  assert.deepEqual(iosScrollCalls, [{y: 220, animated: true}, {y: 292, animated: true}], 'stale mid-animation onScroll frames do not cause backwards bounce on rapid D-pad repeats');
});

test('Apple TV: focus coming back to Profile and server after its menu stays there; an entry by position still goes to the page item', async () => {
  const {hooks} = await import('./helpers/screen-harness.mjs');
  const {motionRules} = await import('../../../packages/design/src/index');
  const {defaultI18n} = await import('../../../packages/i18n/src');
  const h = hooks(), registry = createFocusRegistry(), theme = createTheme({isTV: true, width: 1920}), ids = focusModel.tvFocusIds(authority);
  const frames: (() => void)[] = [], requestFrame = (globalThis as any).requestAnimationFrame;
  (globalThis as any).requestAnimationFrame = (run: () => void) => {frames.push(run); return frames.length;};
  const returns = await import('../src-next/shell/tv-profile-return.ts');
  try {
    const {TVRail} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
      react: h.react, '@portico/design': {motionRules}, 'react-native': {Image: 'Image', Platform: {OS: 'ios'}, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: () => null},
      'react-native-svg': {default: 'Svg', Path: 'Path'}, '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
      'react-native-reanimated': {default: {View: 'AnimatedView', Text: 'AnimatedText'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: number) => ({value}), withTiming: (value: unknown) => value, withDelay: (_delay: unknown, value: unknown) => value},
      '../../../../packages/i18n/src': {defaultI18n}, '../kit/controls': {Focusable: 'Focusable'},
      '../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', useFocusRegistry: () => registry, focusTestID: (await import('../src-next/kit/focus/registry')).focusTestID}, './tv-focus': focusModel,
      '../kit/artwork': {ProfileFace: 'ProfileFace'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme},
      '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})}, './model': shellModel,
      '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})},
      './tv-profile-return': returns,
    });
    let menus = 0;
    const tree = nodes(h.render(() => TVRail({authority, libraries: [], hasLiveTV: false, destination: {kind: 'settings'}, profile: {id: 'p', name: 'Actual'},
      onNavigate() {}, onProfile: () => {menus++;}, profileRef: {current: null}, onExpandedChange() {}})));
    const region = tree.find(node => node.type === 'FocusRegion'), profile = tree.find(node => node.props?.focusId === ids.profile);
    registry.configure({id: ids.rail, orientation: 'vertical'});
    const address = {regionId: ids.rail, childId: ids.profile};
    registry.attach(address, {});
    registry.didFocus(address);
    profile.props.onPress();
    assert.equal(menus, 1);
    region.props.onFocusChange(false);
    region.props.onFocusChange(true);
    assert.equal(frames.length, 0, 'Back from the menu stays on Profile and server');
    region.props.onFocusChange(false);
    region.props.onFocusChange(true);
    assert.equal(frames.length, 1, 'a later entry onto the same item by position still asks for the current page item');
    // #5060: choosing Switch server closes the menu and passes focus through the rail on its way to the page; the page's
    // Back is still the return. A plain return left at once (Right straight after Back) leaves nothing pending.
    profile.props.onPress();
    returns.profileMenuChose();
    region.props.onFocusChange(true);
    region.props.onFocusChange(false);
    region.props.onFocusChange(true);
    assert.equal(frames.length, 1, 'Back from the page the menu opened stays on Profile and server');
    region.props.onFocusChange(false);
    region.props.onFocusChange(true);
    assert.equal(frames.length, 2, 'after that return, the next entry is an entry again');
    // Apple TV: Back from the page the menu opened can land the rail on another item first (the profile item is still
    // covered); the return then asks for Profile and server.
    const settingsAddress = {regionId: ids.rail, childId: 'settings'};
    registry.attach(settingsAddress, {});
    profile.props.onPress();
    region.props.onFocusChange(false);
    registry.didFocus(settingsAddress);
    const asked: unknown[] = [], focus = registry.focus;
    registry.focus = (address: any) => {asked.push(address); return true;};
    region.props.onFocusChange(true);
    frames.at(-1)!();
    registry.focus = focus;
    assert.deepEqual(asked, [address], 'the return asks for Profile and server');
  } finally {(globalThis as any).requestAnimationFrame = requestFrame;}
});
