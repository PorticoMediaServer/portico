import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Platform, View, useWindowDimensions} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {layout as designLayout} from '@portico/design';
import {useTheme} from '../kit/theme';
import {useMotion} from '../kit/useMotion';
import {registerBack} from '../kit/navigation/back';
import {registerTVMenuFallback} from '../platform/menu-key';
import {useTVMenuCapture} from '../platform/tv-menu';
import {CoveredLayer, CoveredSignal, createTVLayerStack, PageRailScope, provideTVPage, requestNativeFocus, TV_MINI_PLAYER_REGION, tvLayerSpecs, tvPageModal, tvRouteLayerKeys, useFocusRegistry, type FocusAddress, type FocusSnapshot} from '../kit/focus';
import {resolveTVHomeBackAction, sameDestination, tvFocusIds, tvRouteKeepsRail} from './tv-focus';
import {HomeScreen} from './HomeScreen';
import {canYieldTVHomeMenu, homeStartModel, resolveTVHomeStart} from '../screens/home/home-start';
import {authorityKey, canOpenLibrary, mediumRailMetrics, sameAuthority, shellLayout, type ShellDestination} from './model';
import {nativeScreenChromeHidden, subscribeNativeScreenChrome} from './chrome';
import type {NativeShellRuntime, NativeShellSnapshot} from './runtime';
import {TVRail} from './TVRail';
import {TVProfileMenu} from './TVProfileMenu';
import {profileReturn} from './tv-profile-return';
import {NativePlaybackLayer} from './NativePlaybackLayer';
import {ShellUnreachableLine} from './UnreachableLine';
import {createTVBackdropStore, TVBackdropStageContext, TVRouteBackdropTransparentContext} from './tv-backdrop';
import {KeplerRailScrim, TVBackdropStage} from './TVBackdropStage';

/** How long the rail's focus has to land after it opens, and again after the one retry, before it closes. */
export const TV_RAIL_FOCUS_CHECK_MS = 250;
/** Longer than a TV window's own exit: focus has settled after the profile page has gone. Apple TV is asked twice this. */
const TV_PROFILE_RETURN_MS = 350;
const noNavigation = () => () => {};
const fullFlex = {flex: 1} as const;
const hiddenHomeStyle = {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, display: 'none'} as const;
/** Whether the route-pages container should follow the TV rail's horizontal shift.
 * Only routes that keep the rail (`routeRail`) or Search while it is the active top-level page
 * shift right when the rail expands; full-screen routes (e.g. Server Settings / Dashboard) stay flush at x=0. */
export function tvRoutePagesShift(routeRail: boolean, topLayer: string | undefined, pageInRouteLayer: boolean): boolean {
  return routeRail || (topLayer === 'page' && pageInRouteLayer);
}

/** Whether the TV route-pages CoveredLayer should block focus.
 * Uncovered whenever a pushed route layer is on top (`route:*`), or when Search is the active
 * top-level page (`topLayer === 'page' && pageInRouteLayer`) — staying covered while the player
 * or listening screen sits above Search. */
export function tvRouteLayerCovered(topLayer: string | undefined, pageInRouteLayer: boolean): boolean {
  return !topLayer?.startsWith('route:') && !(topLayer === 'page' && pageInRouteLayer);
}

/** Whether the route layer only waits for a page to be pushed: on Android TV it is then hidden instead of blocked, so
 * that focus a pushed page takes as it is inserted reaches the window (`CoveredLayer`). */
export function tvRouteLayerResting(topLayer: string | undefined, pageInRouteLayer: boolean, os: string | undefined): boolean {
  return os === 'android' && topLayer === 'page' && !pageInRouteLayer;
}

export function TVShell({runtime, snapshot}: {runtime: NativeShellRuntime; snapshot: NativeShellSnapshot}) {
  const theme = useTheme(), motion = useMotion(), dimensions = useWindowDimensions();
  const chromeHidden = useSyncExternalStore(subscribeNativeScreenChrome, nativeScreenChromeHidden);
  const layout = shellLayout(dimensions.width, dimensions.height, true);
  const destination = snapshot.destination, registry = useFocusRegistry(), ids = useMemo(() => tvFocusIds(snapshot.authority), [snapshot.authority]);
  const backdropStore = useMemo(() => createTVBackdropStore(), []);
  const hasRouteBackdrop = useSyncExternalStore(backdropStore.subscribe, () => backdropStore.hasLayer('route'), () => false);
  const [tvListeningPresent, setTVListeningPresent] = useState(false);
  const tvListeningPresentRef = useRef(tvListeningPresent); tvListeningPresentRef.current = tvListeningPresent;
  /** The element the rail returns to, per page (a rail page, or a pushed page that keeps the rail). */
  const pageFocus = useRef(new Map<string, FocusSnapshot>());
  const railRelease = useRef<(() => void) | undefined>(undefined);
  /** Pending focus handoff after OK on a rail item: lets the incoming destination claim focus off
   * the departing rail item and cancels immediately if focus leaves the rail or moves to another item. */
  const [railHandoff, setRailHandoff] = useState<Readonly<{destinationKey: string; railChildId?: string}> | undefined>(undefined);
  const railHandoffRef = useRef(railHandoff); railHandoffRef.current = railHandoff;
  const clearRailHandoff = useCallback(() => {
    if (!railHandoffRef.current) return;
    railHandoffRef.current = undefined;
    setRailHandoff(undefined);
  }, []);
  /** Whose element the rail returns to: the rail page, or a pushed page that keeps the rail. Read from navigation when
   * asked, because a pushed page's first element is focused before this shell renders again. */
  const pageOwner = useRef((): string | undefined => undefined);
  pageOwner.current = () => {
    const nav = runtime.navigation?.getSnapshot();
    if (nav && nav.route.kind !== 'shell') {
      const top = runtime.navigation?.presentationStack?.().at(-1);
      return tvRouteKeepsRail(nav.route) ? `route:${top?.occurrence ?? nav.revision}` : undefined;
    }
    return JSON.stringify(runtime.getSnapshot().destination);
  };
  useEffect(() => {
    const original = runtime.retirementSignal;
    let lastSeen: FocusSnapshot | undefined;
    const remember = () => {
      // Native region cleanup may publish before React's passive unsubscribe.
      // Refuse that original observer before touching any retired business accessor.
      if (original?.aborted) return;
      const now = runtime.getSnapshot(), saved = registry.capture();
      // Only a focus move counts: when a pushed page closes, navigation already names the page under it while focus
      // is still on the closing page's element, which must not become that page's.
      const moved = saved?.regionId !== lastSeen?.regionId || saved?.childId !== lastSeen?.childId;
      lastSeen = saved;
      if (!moved) return;
      const handoff = railHandoffRef.current;
      if (handoff && (saved?.regionId !== ids.rail || saved.childId !== handoff.railChildId)) clearRailHandoff();
      if (saved) {
        if (saved.regionId === ids.rail) {
          openRailAfterSettleRef.current = false;
        } else if (openRailAfterSettleRef.current && layersRef.current?.isSettling?.() !== true) {
          // Only cancel once layer focus settlement has finished: during Android TV's 1-frame
          // deferred restore delay, the platform's own recovery focus can briefly land on the
          // layer's first control before the owed opener arrives, which must not cancel Back.
          const isLayerRestore = layersRef.current?.isSettlingTarget?.(saved) === true;
          if (!isLayerRestore) openRailAfterSettleRef.current = false;
        }
      }
      // A pushed page that keeps the rail is the rail's page: its element is the one to return to.
      const owner = pageOwner.current();
      if (!owner || now.mediaExpanded || tvListeningPresent || !owner.startsWith('route:') && (now.contentVisible === false || now.homeObscured
        || now.destination.kind === 'home' && !now.homeVisible)) return;
      // The mini player lies over every page: it is no page's element.
      if (saved && saved.regionId !== ids.rail && saved.regionId !== TV_MINI_PLAYER_REGION && registry.config?.(saved.regionId)?.hold !== true) {
        const pages = pageFocus.current;
        pages.delete(owner); pages.set(owner, saved);
        if (pages.size > 16) pages.delete(pages.keys().next().value!);
      }
    };
    remember();
    if (original?.aborted) return;
    const off = registry.subscribe(remember);
    original?.addEventListener('abort', off, {once: true});
    if (original?.aborted) off();
    return () => {original?.removeEventListener('abort', off); off();};
  }, [clearRailHandoff, ids, registry, runtime, tvListeningPresent]);
  /** The page's and the routes' own layers (CoveredLayer hosts): a layer that takes focus asks its host, which
   * lands on the element last focused there or its first focusable. */
  const baseLayer = useRef<View>(null), routeLayer = useRef<View>(null);
  /** Search keeps its page alive in the route layer (shell/search-route.tsx), so on Search that layer is the page's. */
  const pageInRouteLayer = useRef(false);
  pageInRouteLayer.current = destination.kind === 'search';
  /** One layer stack owns which full-screen layer is on top, what is covered, and where focus
   * goes when a layer opens over another or closes. */
  const railRegion = useRef(ids.rail); railRegion.current = ids.rail;
  const layers = useMemo(() => createTVLayerStack(registry, undefined, undefined, focus => focus.regionId === railRegion.current), [registry]);
  const layersRef = useRef(layers); layersRef.current = layers;
  useEffect(() => () => layers.dispose(), [layers]);
  const navigationPort = runtime.navigation;
  const routeLayerKeys = useSyncExternalStore(navigationPort?.subscribe ?? noNavigation, () => tvRouteLayerKeys(navigationPort), () => '[]');
  // A TV page `Modal` over the shell (a refused content link): every layer under it is covered (context only).
  const pageModalOpen = useSyncExternalStore(tvPageModal.subscribe, tvPageModal.getSnapshot, () => false);
  const destinationKey = JSON.stringify(destination);
  const homeStartNow = useMemo(() => {
    const readLibraryIds = new Set(snapshot.libraries.filter(library => library.kind === 'books').map(library => library.id));
    // Asked on every focus move while Home is up, so the model is built again only when Home's own data changes.
    let built: Readonly<{document: unknown; mixesReady: boolean; playbackAvailable: boolean; model: ReturnType<typeof homeStartModel>}> | undefined;
    return () => {
      const document = runtime.home.getSnapshot().document, mixes = runtime.mixes?.getSnapshot();
      const mixesReady = mixes?.phase === 'ready' && mixes.rows.length > 0, playbackAvailable = !!runtime.playback;
      if (!built || built.document !== document || built.mixesReady !== mixesReady || built.playbackAvailable !== playbackAvailable) {
        built = {document, mixesReady, playbackAvailable,
          model: homeStartModel(document, snapshot.authority, {readLibraryIds, mixesReady, playbackAvailable, spotlight: false})};
      }
      return resolveTVHomeStart(registry, built.model);
    };
  }, [registry, runtime, snapshot.authority, snapshot.libraries]);
  const homeStartNowRef = useRef(homeStartNow); homeStartNowRef.current = homeStartNow;
  const layerSpecs = useMemo(() => {
    const routes = JSON.parse(routeLayerKeys) as string[];
    // A runtime without the Back stack still says whether a route covers the page.
    if (!routes.length && snapshot.contentVisible === false) routes.push('route:current');
    const homeClaim = destination.kind === 'home' ? () => {
      const start = homeStartNowRef.current();
      return start.kind === 'ready' && registry.focus(start.address);
    } : undefined;
    return tvLayerSpecs(routes, snapshot.mediaExpanded === true, tvListeningPresent, () => pageInRouteLayer.current ? routeLayer.current : baseLayer.current, () => routeLayer.current, homeClaim);
  }, [destination.kind, registry, routeLayerKeys, snapshot.contentVisible, snapshot.mediaExpanded, tvListeningPresent]);
  const topLayer = layerSpecs.at(-1)?.key;
  /** A title, person, collection, or See all page pushed over a rail page keeps the closed rail. */
  const routeRail = !!topLayer?.startsWith('route:') && !!navigationPort && tvRouteKeepsRail(navigationPort.getSnapshot().route);
  const focusOwner = pageOwner.current();
  const currentPageFocus = focusOwner === undefined ? undefined : pageFocus.current.get(focusOwner);
  const lastPageDestination = useRef(destinationKey);
  useLayoutEffect(() => {
    if (runtime.retirementSignal?.aborted) return;
    if (topLayer === 'page') {
      if (lastPageDestination.current !== destinationKey) layers.dropOpener('page');
      lastPageDestination.current = destinationKey;
    }
    layers.sync(layerSpecs);
  }, [destinationKey, layers, layerSpecs, runtime, topLayer]);
  useEffect(() => () => {railRelease.current?.();}, []);
  const [accountOpen, setAccountOpen] = useState(false), [railExpanded, setRailExpanded] = useState(false);
  const railExpandedRef = useRef(false);
  const openRailAfterSettleRef = useRef(false);
  const [settledLayer, setSettledLayer] = useState<string | undefined>(topLayer);
  const layerSettling = useSyncExternalStore(layers.subscribe, () => layers.isSettling?.() ?? false, () => false);
  // Back from a page the profile menu opened returns focus to the rail's own Profile item.
  const restoresRail = useSyncExternalStore(layers.subscribe, () => layers.restoring?.()?.regionId === ids.rail, () => false);
  // A mounted page state may dim the rail while its own copy is the only thing to read. The
  // lease is the caller's own object, so a stale release can never clear a successor's lease.
  const [railDim, setRailDim] = useState<Readonly<{retired: boolean}>>();
  const holdRailDim = useCallback((lease: Readonly<{retired: boolean}>) => setRailDim(lease), []);
  const releaseRailDim = useCallback((lease: Readonly<{retired: boolean}>) => setRailDim(current => current === lease ? undefined : current), []);
  const homeScrolled = useRef(false);
  const homeScrolledListeners = useRef(new Set<() => void>());
  const onHomeScrolledChange = useCallback((value: boolean) => {
    if (homeScrolled.current === value) return;
    homeScrolled.current = value;
    for (const listener of [...homeScrolledListeners.current]) listener();
  }, []);
  const getFocusSnapshot = useMemo(() => {
    let previous: Readonly<{inRail: boolean; homeStart: boolean; hasLoadingHold: boolean; focusedInContent: boolean; railEnabled: boolean}> | undefined;
    return () => {
      if (runtime.retirementSignal?.aborted) return previous ??= {inRail: false, homeStart: false, hasLoadingHold: false, focusedInContent: false, railEnabled: false};
      const focused = registry.capture();
      const inRail = focused?.regionId === ids.rail;
      let homeStart = false;
      if (snapshot.destination.kind === 'home' && snapshot.homeVisible && !snapshot.mediaExpanded && !tvListeningPresent
        && snapshot.contentVisible !== false) {
        const start = homeStartNow();
        homeStart = canYieldTVHomeMenu(start, focused, {home: true, visible: snapshot.homeVisible, obscured: snapshot.homeObscured,
          expanded: snapshot.mediaExpanded, listening: tvListeningPresent, scrolled: homeScrolled.current, account: accountOpen,
          rail: railExpanded || inRail, chromeHidden, contentVisible: true,
          // The existing return lease is reactive and lasts through actual overlay exit.
          // Keyboard/overlay Menu-capture leases retain their independent precedence.
          overlay: !!snapshot.selectionActive || registry.hasRetainedFocus()});
      }
      const hasLoadingHold = registry.hasLoadingHold?.() ?? false;
      const focusedConfig = focused ? registry.config?.(focused.regionId) : undefined;
      const focusedInContent = !!focused && !inRail && focusedConfig?.loadingHold !== true && focusedConfig?.hold !== true;
      const hasRailConfig = typeof registry.config === 'function';
      const railConfig = hasRailConfig ? registry.config(ids.rail) : undefined;
      const railEnabled = !hasRailConfig || (!!railConfig && railConfig.enabled !== false);
      if (previous && previous.inRail === inRail
        && previous.homeStart === homeStart && previous.hasLoadingHold === hasLoadingHold
        && previous.focusedInContent === focusedInContent && previous.railEnabled === railEnabled) return previous;
      return previous = {inRail, homeStart, hasLoadingHold, focusedInContent, railEnabled};
    };
  }, [accountOpen, chromeHidden, homeStartNow, ids.rail, railExpanded, registry, runtime, snapshot, tvListeningPresent]);
  // A page that changed while a TV page `Modal` covered it (a profile switch, a route, or
  // the player opened under it) opens on its own entry once the Modal goes, not the old page's element. Asked when
  // the Modal's hold ends, before this shell uncovers its layers: Home's declared start, else the top layer's
  // host (its first control). A control that declares its start asks for itself once uncovered, so it lands last
  // and wins. The host is never asked when Home declares a start: that request would land first, and Home's own
  // entry would then count it as already owned. The player and the listening screen claim themselves.
  const pageIdentity = useRef(''), enterPage = useRef(() => {});
  pageIdentity.current = JSON.stringify([authorityKey(snapshot.authority), snapshot.profile.id, destination, topLayer]);
  enterPage.current = () => {
    if (topLayer === 'page' && destination.kind === 'home') {
      const start = homeStartNow();
      // Not ready yet: Home's own entry takes it when it is.
      if (start.kind === 'ready') registry.focus(start.address);
    } else if (topLayer === 'page') requestNativeFocus(pageInRouteLayer.current ? routeLayer.current : baseLayer.current);
    else if (topLayer?.startsWith('route:')) requestNativeFocus(routeLayer.current);
  };
  useEffect(() => provideTVPage({identity: () => pageIdentity.current, enter: () => enterPage.current()}), []);
  const subscribeFocus = useCallback((listener: () => void) => {
    let previous = getFocusSnapshot();
    const check = () => {
      const next = getFocusSnapshot();
      if (next === previous) return;
      previous = next; listener();
    };
    const offRegistry = registry.subscribe(check);
    const scrolledSet = homeScrolledListeners.current;
    scrolledSet.add(check);
    return () => {offRegistry(); scrolledSet.delete(check);};
  }, [getFocusSnapshot, registry]);
  // Exact page focus still updates the rail opener; unrelated host/config changes do not render
  // the entire shell. Menu yield remains reactive to actual start readiness and retained overlays.
  const {homeStart, hasLoadingHold, focusedInContent, railEnabled} = useSyncExternalStore(subscribeFocus, getFocusSnapshot, getFocusSnapshot);
  // Guard the left rail synchronously during any TV layer transition (route push or Back restore) and
  // while a pushed route is still loading its primary CTA so UIKit cannot fall back to Search and pop the rail open.
  // Never while the layer below is owed a control inside the rail: a shut rail refuses that focus, and the settle that
  // would reopen it could only end by timing out onto the page.
  const onPushedRoute = !!topLayer?.startsWith('route:');
  const railRouteLoading = onPushedRoute && hasLoadingHold;
  const layerTransitioning = topLayer !== settledLayer;
  const railGuarded = !railExpanded && !railHandoff && !restoresRail && (layerTransitioning || layerSettling || railRouteLoading);
  const railGuardedRef = useRef(railGuarded); railGuardedRef.current = railGuarded;
  /** The rail and its dim sit in the route layer, above the page under them and under that page's own sheets: a rail
   * page (Search is kept alive there) or a pushed page that keeps the rail. */
  const railShown = topLayer === 'page' ? snapshot.contentVisible !== false : routeRail;
  const railVisible = railShown && !snapshot.selectionActive && !chromeHidden;
  const railVisibleRef = useRef(railVisible); railVisibleRef.current = railVisible;
  const topLayerRef = useRef(topLayer); topLayerRef.current = topLayer;
  const accountOpenRef = useRef(accountOpen); accountOpenRef.current = accountOpen;
  const pageModalOpenRef = useRef(pageModalOpen); pageModalOpenRef.current = pageModalOpen;
  useTVMenuCapture(!homeStart);
  const avatarRef = useRef<View>(null), alive = useRef<{runtime: NativeShellRuntime} | undefined>(undefined);
  const shift = useSharedValue(0), opened = useSharedValue(0);
  const current = useCallback(() => alive.current?.runtime === runtime && !runtime.retirementSignal?.aborted && sameAuthority(snapshot.authority, runtime.getSnapshot().authority), [runtime, snapshot.authority]);
  useEffect(() => {
    const lifetime = alive, session = {runtime};
    lifetime.current = session;
    return () => {
      if (lifetime.current !== session) return;
      lifetime.current = undefined;
    };
  }, [runtime]);
  useEffect(() => {
    if (destination.kind === 'library' && !canOpenLibrary(snapshot.libraries, destination.libraryId, true)) runtime.onDestination({kind: 'libraries'});
    if (destination.kind === 'live' && !snapshot.hasLiveTV) runtime.onDestination({kind: 'home'});
  }, [destination, runtime, snapshot.hasLiveTV, snapshot.libraries]);
  const navigate = (next: ShellDestination) => {
    if (!current()) return;
    setAccountOpen(false);
    // Keep the chrome and page painted while switching destinations so the frame does not blank.
    runtime.onDestination(next);
  };
  const openLibrary = (id: string) => {
    if (!current() || !canOpenLibrary(snapshot.libraries, id, true)) return;
    navigate({kind: 'library', libraryId: id});
  };
  const expanded = useCallback((value: boolean) => {
    if (value) openRailAfterSettleRef.current = false;
    if (railExpandedRef.current === value) return;
    railExpandedRef.current = value;
    setRailExpanded(value);
    const owner = pageOwner.current(), saved = owner === undefined ? undefined : pageFocus.current.get(owner);
    if (value && !railRelease.current && saved) railRelease.current = registry.retain(saved);
    if (!value) {railRelease.current?.(); railRelease.current = undefined;}
    // Slide page content right when the rail expands and cross-fade the scrim in lockstep.
    shift.value = motion.transforms ? withTiming(value ? 270 : 0, motion.timing('standard')) : value ? 270 : 0;
    opened.value = withTiming(value ? 1 : 0, motion.timing('standard'));
  }, [motion, opened, registry, shift]);
  /** Sends focus to the rail and opens it. A request can be lost while a page is still taking its own focus, and an open
   * rail over a page that kept focus would let OK open a card nobody can see: asked again once, then closed. */
  const railCheck = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(railCheck.current), []);
  const openRail = useCallback((childId?: string): boolean => {
    const ask = () => childId === undefined ? registry.focusRegion(ids.rail) : registry.focus({regionId: ids.rail, childId});
    if (!ask()) return false;
    expanded(true);
    clearTimeout(railCheck.current);
    const missed = () => railExpandedRef.current && !runtime.retirementSignal?.aborted && registry.capture()?.regionId !== ids.rail;
    railCheck.current = setTimeout(() => {
      if (!missed()) return;
      ask();
      railCheck.current = setTimeout(() => {if (missed()) expanded(false);}, TV_RAIL_FOCUS_CHECK_MS);
    }, TV_RAIL_FOCUS_CHECK_MS);
    return true;
  }, [expanded, ids.rail, registry, runtime]);
  // The rail is open exactly while it holds focus. Focus can move in or out without the rail's own report (a region kept
  // alive under a dialog never "loses" focus), so each move is checked here as well.
  useEffect(() => {
    const original = runtime.retirementSignal;
    let last: string | undefined;
    const check = () => {
      if (original?.aborted) return;
      const at = registry.capture(), key = at && JSON.stringify([at.regionId, at.childId]);
      if (key === last) return;
      last = key;
      if (!at || !railVisibleRef.current || accountOpenRef.current || pageModalOpenRef.current) return;
      if (at.regionId === ids.rail) {if (!railExpandedRef.current && !railGuardedRef.current) expanded(true);}
      else if (railExpandedRef.current && !railHandoffRef.current) expanded(false);
    };
    return registry.subscribe(check);
  }, [expanded, ids.rail, registry, runtime]);
  /** The page's own control that focus goes back to from beside it: the one last used there, else where the page starts. */
  const pageControl = useCallback((): FocusAddress | undefined => {
    const owner = pageOwner.current(), saved = owner === undefined ? undefined : pageFocus.current.get(owner);
    if (saved && registry.child(saved)) return saved;
    const start = !owner?.startsWith('route:') && runtime.getSnapshot().destination.kind === 'home' ? homeStartNowRef.current() : undefined;
    return start?.kind === 'ready' ? start.address : registry.fallbackReturnTo?.(ids.rail, 'left');
  }, [ids.rail, registry, runtime]);
  // Closing the profile page gives focus back to the rail's Profile item. Its window can go before that request lands, or
  // the item can already have focus and report nothing: either way the rail must be open under it, never shut with focus in it.
  // Apple TV gives focus back in its own time as the window goes, after the rail may have closed, and a closed rail lets
  // Up, Down and Left go nowhere. There a profile page left without a choice returns to the page itself.
  const returnsToPage = (Platform as {OS?: string} | undefined)?.OS === 'ios';
  const profileReturnRef = useMemo(() => ({get current(): View | null {
    const to = returnsToPage && !profileReturn.chose ? pageControl() : undefined;
    return (to && registry.child(to) as View | undefined) ?? avatarRef.current;
  }}), [pageControl, registry, returnsToPage]);
  const accountWasOpen = useRef(false);
  useEffect(() => {
    const closed = accountWasOpen.current && !accountOpen;
    accountWasOpen.current = accountOpen;
    if (!closed) return;
    const settledTop = topLayerRef.current;
    // Nothing is owed to the Profile item once focus goes to the page: the next Left enters the rail on the page's own item.
    if (returnsToPage && !profileReturn.chose) profileReturn.pending = false;
    const settle = (last: boolean) => {
      if (runtime.retirementSignal?.aborted || profileReturn.chose || !railVisibleRef.current || pageModalOpenRef.current || topLayerRef.current !== settledTop) return;
      const at = registry.capture();
      if (returnsToPage && at && at.regionId !== ids.rail) {expanded(false); return;}
      const to = returnsToPage && !last ? pageControl() : undefined;
      if (to && registry.focus(to)) return;
      if (at?.regionId === ids.rail) expanded(true);
      else if (!at) openRail(ids.profile);
    };
    const frame = requestAnimationFrame(() => settle(false)), later = setTimeout(() => settle(!returnsToPage), TV_PROFILE_RETURN_MS);
    const end = returnsToPage ? setTimeout(() => settle(true), TV_PROFILE_RETURN_MS * 2) : undefined;
    return () => {cancelAnimationFrame(frame); clearTimeout(later); clearTimeout(end);};
  }, [accountOpen, expanded, ids.profile, ids.rail, openRail, pageControl, registry, returnsToPage, runtime]);
  const isLiveTopHome = useCallback(() => {
    if (runtime.retirementSignal?.aborted) return false;
    const now = runtime.getSnapshot();
    const nav = runtime.navigation?.getSnapshot();
    const onShellRoute = nav ? nav.route.kind === 'shell' : now.contentVisible !== false;
    return onShellRoute
      && now.destination.kind === 'home'
      && now.contentVisible !== false
      && !now.mediaExpanded
      && !tvListeningPresentRef.current
      && !now.selectionActive
      && !now.homeObscured
      && !accountOpenRef.current
      && !pageModalOpenRef.current
      && !nativeScreenChromeHidden();
  }, [runtime]);
  useEffect(() => {
    if (openRailAfterSettleRef.current && (!isLiveTopHome() || railExpanded || registry.capture()?.regionId === ids.rail)) {
      openRailAfterSettleRef.current = false;
    }
    if (topLayer !== settledLayer) {
      if (layerSettling || railRouteLoading) return;
      if (onPushedRoute && !focusedInContent) {
        const timer = setTimeout(() => setSettledLayer(topLayer), 450);
        return () => clearTimeout(timer);
      }
      setSettledLayer(topLayer);
      return;
    }
    if (!openRailAfterSettleRef.current || railGuarded || layerSettling || topLayer !== 'page' || !railVisible || !railEnabled) return;
    openRailAfterSettleRef.current = false;
    openRail();
  }, [accountOpen, destinationKey, expanded, focusedInContent, ids.rail, isLiveTopHome, layerSettling, onPushedRoute, openRail, pageModalOpen, railEnabled, railExpanded, railGuarded, railRouteLoading, railVisible, registry, settledLayer, snapshot.homeObscured, snapshot.mediaExpanded, snapshot.selectionActive, topLayer, tvListeningPresent]);
  useEffect(() => {
    if (!navigationPort) return;
    const original = runtime.retirementSignal;
    if (original?.aborted) return;
    const off = navigationPort.subscribe(() => {
      if (original?.aborted) return;
      if (openRailAfterSettleRef.current && !isLiveTopHome()) openRailAfterSettleRef.current = false;
    });
    original?.addEventListener('abort', off, {once: true});
    if (original?.aborted) off();
    return () => {original?.removeEventListener('abort', off); off();};
  }, [isLiveTopHome, navigationPort, runtime]);
  useEffect(() => {
    const original = runtime.retirementSignal;
    if (original?.aborted) return;
    const railHasLiveFocus = () => railVisibleRef.current && registry.capture()?.regionId === ids.rail;
    const homeBackAction = (inRail: boolean) => {
      const os = (Platform as {OS?: string} | undefined)?.OS;
      return typeof resolveTVHomeBackAction === 'function'
        ? resolveTVHomeBackAction(os, inRail)
        : (os === 'android' || os === 'kepler' ? (inRail ? 'yield' : 'open-rail') : (inRail ? 'close-rail' : 'yield'));
    };
    // TV rail Back runs in the `surface` scope ONLY when the rail is visible and no player/overlay is active:
    // - On Android TV and Vega OS top-level Home: Back from Home content opens the left rail; a second Back
    //   while already focused in the rail yields so the OS exits the app cleanly.
    // - On non-Home pages, pushed routes, and Apple tvOS: Back while focused in the rail closes the rail and
    //   restores page focus (on tvOS, Home Menu yields to the system at homeStart).
    const off = registerBack(() => {
      if (original?.aborted) return false;
      const inRail = railHasLiveFocus();
      if (!inRail) {
        if (!isLiveTopHome() || homeBackAction(false) !== 'open-rail') return false;
        const hasRailConfig = typeof registry.config === 'function';
        const railConfig = hasRailConfig ? registry.config(ids.rail) : undefined;
        const railRegionEnabled = !hasRailConfig || (!!railConfig && railConfig.enabled !== false);
        const canFocusRailNow = railVisibleRef.current
          && topLayerRef.current === 'page'
          && !railGuardedRef.current
          && !(layers.isSettling?.() ?? false)
          && railRegionEnabled;
        if (canFocusRailNow) {
          openRailAfterSettleRef.current = false;
          return openRail();
        }
        // Never allow a first Home Back to fall through to OS exit while the layer stack is settling,
        // before TVShell commits the return to Home, or before TVRail's effect re-enables the rail
        // region; open the rail once the guard clears.
        openRailAfterSettleRef.current = true;
        return true;
      }
      if (isLiveTopHome() && homeBackAction(true) === 'yield') return false;
      clearRailHandoff();
      railRelease.current?.(); railRelease.current = undefined;
      const owner = pageOwner.current(), saved = owner === undefined ? undefined : pageFocus.current.get(owner);
      const now = runtime.getSnapshot();
      let requested = registry.restore(saved);
      // A pushed page whose element wasn't recorded gets focus back through its layer, which remembers it natively.
      if (!requested) {
        if (owner?.startsWith('route:')) requested = requestNativeFocus(routeLayer.current);
        else if (now.destination.kind === 'home') {
          const start = homeStartNow();
          requested = start.kind === 'ready' && registry.focus(start.address);
          if (!requested) runtime.scrollToTop(now.destination);
        } else {
          const beforeRequests = registry.requestCount?.() ?? 0;
          runtime.scrollToTop(now.destination);
          requested = (registry.requestCount?.() ?? 0) > beforeRequests;
          if (!requested) {
            const fallback = registry.fallbackReturnTo?.(ids.rail, 'left');
            if (fallback) requested = registry.focus(fallback);
          }
        }
      }
      if (!requested && railHasLiveFocus()) {
        requestNativeFocus(pageInRouteLayer.current ? routeLayer.current : baseLayer.current);
      }
      // Collapse immediately when focus already left the rail synchronously; otherwise TVRail's onFocusChange(false)
      // collapses both shell and rail in lockstep once native focus arrives on the page.
      if (!railHasLiveFocus()) expanded(false);
      return true;
    }, {
      scope: 'surface',
      active: () => {
        if (original?.aborted) return false;
        const now = runtime.getSnapshot();
        if (now.mediaExpanded || tvListeningPresentRef.current || now.selectionActive || now.homeObscured || accountOpenRef.current || pageModalOpenRef.current) return false;
        if (railHasLiveFocus()) return true;
        return isLiveTopHome() && homeBackAction(false) === 'open-rail';
      },
    });
    original?.addEventListener('abort', off, {once: true});
    if (original?.aborted) off();
    return () => {original?.removeEventListener('abort', off); off();};
  }, [clearRailHandoff, expanded, homeStartNow, ids, isLiveTopHome, layers, openRail, registry, runtime]);
  useEffect(() => {
    const original = runtime.retirementSignal;
    if (original?.aborted) return;
    const off = registerTVMenuFallback(() => {
      // An original retirement can precede React's passive effect cleanup.
      if (original?.aborted || !current()) return;
      const now = runtime.getSnapshot();
      if (now.contentVisible === false || now.mediaExpanded || tvListeningPresent
        || now.homeObscured || now.destination.kind === 'home' && !now.homeVisible || accountOpen || chromeHidden) return;
      // Context Menu on an open rail is consumed without closing or navigating it.
      if (registry.capture()?.regionId === ids.rail) return;
      openRail();
    });
    original?.addEventListener('abort', off, {once: true});
    if (original?.aborted) off();
    return () => {original?.removeEventListener('abort', off); off();};
  }, [accountOpen, chromeHidden, current, ids.rail, openRail, registry, runtime, tvListeningPresent]);
  useEffect(() => {if (!motion.transforms) shift.value = railExpanded ? 270 : 0;}, [motion.transforms, railExpanded, shift]);
  const shiftsRoutePages = tvRoutePagesShift(routeRail, topLayer, pageInRouteLayer.current);
  const routeShifts = useSharedValue(shiftsRoutePages ? 1 : 0);
  useLayoutEffect(() => {routeShifts.value = shiftsRoutePages ? 1 : 0;}, [routeShifts, shiftsRoutePages]);
  const pageStyle = useAnimatedStyle(() => ({transform: [{translateX: shift.value}]}));
  // Keep one permanently attached animated style on the route-pages container so Reanimated never
  // detaches mid-shift and leaves a stale translateX=270 on full-screen routes (Server Settings, Switch server, Who's watching).
  const routePageStyle = useAnimatedStyle(() => ({transform: [{translateX: routeShifts.value ? shift.value : 0}]}));
  const openScrim = useAnimatedStyle(() => ({opacity: opened.value}));
  const closedScrim = useAnimatedStyle(() => ({opacity: 1 - opened.value}));
  useLayoutEffect(() => {
    if (railVisible) return;
    clearRailHandoff();
    if (railExpanded) expanded(false);
  }, [clearRailHandoff, expanded, railExpanded, railVisible]);
  const fallbackHomeReturn = useCallback(() => homeStartNow().address, [homeStartNow]);
  const fallbackPageReturn = useCallback(() => registry.fallbackReturnTo?.(ids.rail, 'left'), [ids.rail, registry]);
  // On TV the page is covered whenever another layer is on top (the stack's one answer).
  const baseHidden = topLayer !== 'page';
  const activeRouteKind = navigationPort?.getSnapshot().route.kind;
  const routeUsesStage = hasRouteBackdrop || activeRouteKind === 'title';
  const backdropStageVisible = !snapshot.mediaExpanded && !tvListeningPresent && (!baseHidden || routeUsesStage);
  // Keep TV Home mounted across rail switches so returning to Home avoids full subtree remount,
  // re-measurement cascades, and hero decode/fade pop-in; increment entryEpoch on rail return.
  // On lite-tier devices while full-screen Watch is active, render basePage once with
  // active=false so HomeScreen cleanly tears down reveal/demand/live-expiry/prefetch timers,
  // then park that committed inactive element reference to skip reconciliation during playback.
  const onHome = destination.kind === 'home';
  const [homeVisit, setHomeVisit] = useState({onHome, epoch: 0});
  if (homeVisit.onHome !== onHome) setHomeVisit({onHome, epoch: onHome ? homeVisit.epoch + 1 : homeVisit.epoch});
  const parkedBasePage = useRef<React.ReactNode>(undefined);
  const parkedInactiveCommitted = useRef(false);
  const parkingBasePage = motion.lite && !!snapshot.mediaExpanded;
  const reuseParkedBasePage = parkingBasePage && parkedInactiveCommitted.current && parkedBasePage.current !== undefined;
  const basePage = reuseParkedBasePage ? parkedBasePage.current : <>
    <View pointerEvents={onHome ? 'auto' : 'none'} accessibilityElementsHidden={!onHome} importantForAccessibility={onHome ? 'auto' : 'no-hide-descendants'}
      style={onHome ? fullFlex : hiddenHomeStyle}>
      <CoveredLayer covered={!onHome} style={fullFlex}>
        <HomeScreen runtime={runtime} authority={snapshot.authority} playOnHidden={!!snapshot.selectionActive || chromeHidden} active={onHome && !snapshot.mediaExpanded && snapshot.homeVisible} heroObscured={snapshot.homeObscured} railExpanded={railExpanded} enteringFromRail={railHandoff?.destinationKey === destinationKey} bottomInset={0} onScrolledChange={onHomeScrolledChange} holdRailDim={holdRailDim} releaseRailDim={releaseRailDim} entryEpoch={homeVisit.epoch}/>
      </CoveredLayer>
    </View>
    {!onHome && <View style={fullFlex}>
      {runtime.renderDestination(destination, openLibrary)}
    </View>}
  </>;
  const pendingBasePage = useRef<React.ReactNode>(undefined);
  pendingBasePage.current = basePage;
  useLayoutEffect(() => {
    if (parkingBasePage) {
      parkedBasePage.current = pendingBasePage.current;
      parkedInactiveCommitted.current = true;
    } else {
      parkedBasePage.current = undefined;
      parkedInactiveCommitted.current = false;
    }
  }, [parkingBasePage]);
  const tvRail = <TVRail authority={snapshot.authority} expanded={railExpanded} enabled={!railGuarded} returnTo={currentPageFocus} fallbackReturn={destination.kind === 'home' && !routeRail ? fallbackHomeReturn : fallbackPageReturn} libraries={snapshot.libraries} hasLiveTV={snapshot.hasLiveTV} destination={snapshot.railDestination ?? destination} profile={snapshot.profile} unread={snapshot.unreadNotifications} dimmed={destination.kind === 'home' && snapshot.homeVisible && !snapshot.mediaExpanded && !!railDim && !railDim.retired} onNavigate={next => {
    railRelease.current?.(); railRelease.current = undefined;
    const focused = registry.capture(), inRail = focused?.regionId === ids.rail;
    const nextKey = JSON.stringify(next);
    if (snapshot.contentVisible !== false && sameDestination(next, destination)) {
      if (inRail) {
        const handoff = {destinationKey: nextKey, railChildId: focused.childId};
        railHandoffRef.current = handoff; setRailHandoff(handoff);
        const beforeRequests = registry.requestCount?.() ?? 0;
        runtime.scrollToTop(destination);
        if (destination.kind === 'home') {
          // Home goes back to its top, so focus goes to its start with it, never to the element last used there: that one
          // is down the page (Customize Home, at the foot) and would scroll straight back or hold focus out of sight. From
          // far down the first row is not drawn yet, so the page asks again as it comes (createTVPageBack), and focus waits
          // in the open rail. A request the platform dropped is made once more.
          const claimStart = () => {const start = homeStartNowRef.current(); return start.kind === 'ready' && registry.focus(start.address);};
          if (registry.capture()?.regionId === ids.rail && (registry.requestCount?.() ?? 0) === beforeRequests) claimStart();
          clearTimeout(railCheck.current);
          railCheck.current = setTimeout(() => {
            if (!runtime.retirementSignal?.aborted && railHandoffRef.current === handoff && registry.capture()?.regionId === ids.rail) claimStart();
          }, TV_RAIL_FOCUS_CHECK_MS);
        } else if (registry.capture()?.regionId === ids.rail && (registry.requestCount?.() ?? 0) === beforeRequests) {
          const owner = pageOwner.current(), saved = owner === undefined ? undefined : pageFocus.current.get(owner);
          if (!registry.restore(saved)) {
            const fallback = fallbackPageReturn();
            if (!fallback || !registry.focus(fallback)) {
              requestNativeFocus(pageInRouteLayer.current ? routeLayer.current : baseLayer.current);
            }
          }
        }
        if (registry.capture()?.regionId !== ids.rail) {clearRailHandoff(); expanded(false);}
      } else {
        clearRailHandoff();
        expanded(false);
        runtime.scrollToTop(destination);
      }
      return;
    }
    // OK opens that page and hands focus to its entry; the shell and rail collapse together
    // once focus actually leaves the rail (never prematurely shifting the page under an open rail).
    if (inRail) {
      const handoff = {destinationKey: nextKey, railChildId: focused.childId};
      railHandoffRef.current = handoff; setRailHandoff(handoff);
    } else {
      clearRailHandoff();
      expanded(false);
    }
    if (next.kind === 'library') openLibrary(next.libraryId); else navigate(next);
  }}
  onProfile={() => setAccountOpen(true)} profileRef={avatarRef} onExpandedChange={expanded}/>;
  const routeRailLayer = railVisible ? <View pointerEvents="box-none" collapsable={false} style={{position: 'absolute', left: layout.left, top: layout.top,
    width: layout.width, height: layout.height, zIndex: theme.layers.navigation, transformOrigin: 'top left', transform: [{scale: layout.scale}]}}>
    {/* The rail's one scrim: the closed rail's own fade, cross-fading to the open panel running into one even dim over the page.
        Plain views with a gradient and no input: tvOS's focus engine looks through them.
        Kepler (Vega OS) ignores experimental_backgroundImage, so use a smooth native SVG LinearGradient there. */}
    {/* Mount only the active KeplerRailScrim on Vega OS so only one 1920x1080 SVG gradient
        layer occupies GPU/Skia texture RAM at a time instead of two simultaneous surfaces. */}
    {(Platform?.OS as string | undefined) === 'kepler' ? (
      <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}}>
        <KeplerRailScrim ink={theme.colors.ink} open={railExpanded}/>
      </View>
    ) : <>
      <Animated.View pointerEvents="none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, experimental_backgroundImage: tvRailScrim(theme.colors.ink, false)}, closedScrim]}/>
      <Animated.View pointerEvents="none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, experimental_backgroundImage: tvRailScrim(theme.colors.ink, true)}, openScrim]}/>
    </>}
    {tvRail}
  </View> : undefined;
  const content = <>
    <Animated.View pointerEvents={baseHidden && routeUsesStage ? 'none' : 'auto'} accessibilityElementsHidden={baseHidden} importantForAccessibility={baseHidden ? 'no-hide-descendants' : 'auto'} style={[baseHidden && routeUsesStage ? hiddenHomeStyle : fullFlex, pageStyle]}>
      {/* A pushed TV route covers this page: nothing under it may take D-pad focus (CoveredLayer). */}
      <CoveredSignal covered={pageModalOpen}><CoveredLayer covered={baseHidden} hostRef={baseLayer} style={{flex: 1}} testID="native-shell-base">{basePage}</CoveredLayer></CoveredSignal>
    </Animated.View>
    <TVProfileMenu snapshot={snapshot} open={accountOpen} onOpenChange={setAccountOpen} returnFocusRef={profileReturnRef}/>
  </>;
  return <TVBackdropStageContext.Provider value={backdropStore}>
    <View testID="native-shell" style={{flex: 1, overflow: 'hidden'}}>
      <View style={{position: 'absolute', left: layout.left, top: layout.top, width: layout.width, height: layout.height, transformOrigin: 'top left', transform: [{scale: layout.scale}]}}>
        <TVBackdropStage store={backdropStore} runtime={runtime} visible={backdropStageVisible} allowHomeLayer={onHome}/>
        {content}
      </View>
      {runtime.playback && <View pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: theme.layers.player}}>
        {/* TV: under a page `Modal` (a refused link) the player and the listening screen are covered (context only), so
            nothing in them (the chrome's preferred picture as it hides) asks for focus in its own window. No native view. */}
        <CoveredSignal covered={pageModalOpen}><NativePlaybackLayer adapter={runtime.playback} runtime={runtime} authority={snapshot.authority} contentInset={mediumRailMetrics.width} tvRailExpanded={railExpanded} onTVListeningPresenceChange={setTVListeningPresent}/></CoveredSignal>
      </View>}
      {runtime.renderWatch && <View pointerEvents="box-none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: theme.layers.player + 1}}>
        <CoveredSignal covered={pageModalOpen}>{runtime.renderWatch()}</CoveredSignal>
      </View>}
      <TVRouteBackdropTransparentContext.Provider value={routeUsesStage}>
        <CoveredSignal covered={pageModalOpen} resting={tvRouteLayerResting(topLayer, pageInRouteLayer.current, Platform?.OS)}><PageRailScope rail={routeRail ? ids.rail : undefined}>{runtime.renderRoutes({covered: tvRouteLayerCovered(topLayer, pageInRouteLayer.current), hostRef: routeLayer, rail: routeRailLayer, wrapPages: pages => <Animated.View pointerEvents="box-none" style={[{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: theme.layers.content}, routePageStyle]}>{pages}</Animated.View>})}</PageRailScope></CoveredSignal>
      </TVRouteBackdropTransparentContext.Provider>
      <ShellUnreachableLine reachability={runtime.reachability} serverName={snapshot.serverName} layout={layout}
        hidden={!!snapshot.mediaExpanded || tvListeningPresent}/>
      {runtime.renderSelection()}
      {runtime.renderDownloads?.()}
    </View>
  </TVBackdropStageContext.Provider>;
}

/** The rail's scrim gradient. Closed: fades out before the page's first column (the 200 px gutter
 * minus the 20 px room a focused card grows into), so a first-column card and its caption are never
 * dimmed. Open: covers the 560 px panel and dims the page evenly to the right edge so nothing reads as cut. */
export function tvRailScrim(ink: string, open: boolean): string {
  const at = (alpha: number) => `${ink.slice(0, 7)}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
  const clear = designLayout.gutter.tv - railFocusRoom;
  return open
    ? `linear-gradient(to right, ${at(.99)} 0px, ${at(.96)} 370px, ${at(.42)} 560px, ${at(.42)} 100%)`
    : `linear-gradient(to right, ${at(.78)} 0px, ${at(.42)} ${Math.round(clear * .45)}px, ${at(0)} ${clear}px)`;
}
/** A free-standing control's focus ring plus its scale growth needs 20 px on each side. */
const railFocusRoom = 20;
