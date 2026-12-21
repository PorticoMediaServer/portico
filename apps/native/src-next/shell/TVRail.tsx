import {headerWordmark} from '../kit/shell/brand';
import {BrandSymbol} from '../kit/shell/BrandSymbol';
import React, {useCallback, useMemo, useRef, useSyncExternalStore} from 'react';
import {motionRules} from '@portico/design';
import {findNodeHandle, Image, Platform, ScrollView, Text, View} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withDelay, withTiming} from 'react-native-reanimated';
import {defaultI18n} from '../../../../packages/i18n/src';
import type {Library} from '../../../../packages/client-core/src';
import {Focusable} from '../kit/controls';
import {FocusRegion, FocusWithin, focusTestID, useFocusRegistry, type FocusAddress, type FocusHost} from '../kit/focus';
import {sameDestination, tvFocusIds} from './tv-focus';
import {ProfileFace, type ProfileOption} from '../kit/artwork';
import {Icon, type IconName} from '../kit/Icon';
import {useTheme} from '../kit/theme';
import {useMotion} from '../kit/useMotion';
import {ListEdgeFade, useListEdges} from '../kit/layout/ListEdgeFade';
import {libraryIcon, visibleLibraries, type ShellAuthority, type ShellDestination} from './model';
import {profileReturn} from './tv-profile-return';

export type RailEntry = Readonly<{key: string; label: string; icon: IconName; destination: ShellDestination}>;

/** The unified TV rail's sections: core destinations at the top (`Search`, `Home`, `Saved`), followed by visible
 * libraries in server order with `Live TV` rendered alongside them as a normal library item when available. */
export function tvRailSections(libraries: readonly Library[], hasLiveTV: boolean): Readonly<{
  core: readonly RailEntry[];
  libraries: readonly RailEntry[];
}> {
  const core: RailEntry[] = [
    {key: 'search', icon: 'i-search', label: defaultI18n.t('web.shell.search'), destination: {kind: 'search'}},
    {key: 'home', icon: 'i-home', label: defaultI18n.t('web.shell.home'), destination: {kind: 'home'}},
    {key: 'saved', icon: 'i-bookmark', label: defaultI18n.t('saved.title'), destination: {kind: 'saved'}},
  ];
  const libraryEntries: RailEntry[] = [
    ...visibleLibraries(libraries, true).map(library => ({key: 'library:' + library.id, label: library.name, icon: libraryIcon(library.kind), destination: {kind: 'library' as const, libraryId: library.id}})),
    ...(hasLiveTV ? [{key: 'live', icon: 'i-live' as const, label: defaultI18n.t('search.chip.liveTV'), destination: {kind: 'live' as const}}] : []),
  ];
  return {core, libraries: libraryEntries};
}

/** Compute the scroll offset that keeps a focused rail item clear of the edge fades when the unified rail overflows.
 * Returns `undefined` when everything fits on screen or the focused item is already cleanly in view. */
export function tvRailRevealOffset({y, height, offset, viewport, contentHeight, clear}: Readonly<{
  y: number; height: number; offset: number; viewport: number; contentHeight: number; clear: number;
}>): number | undefined {
  if (viewport <= 0 || contentHeight <= viewport + 1) return undefined;
  const maxOffset = Math.max(0, contentHeight - viewport);
  let next = offset;
  if (y + height + clear > offset + viewport) next = y + height + clear - viewport;
  if (y - clear < next) next = y - clear;
  next = Math.max(0, Math.min(maxOffset, next));
  // Avoid stopping a few pixels shy of the top or bottom (e.g. revealing Home at y=24 with Search clipped).
  if (next > 0 && next <= clear && y + height + clear <= viewport) next = 0;
  else if (next < maxOffset && maxOffset - next <= clear && y - clear >= maxOffset) next = maxOffset;
  return Math.abs(next - offset) > 1 ? next : undefined;
}

export function TVRail({libraries, hasLiveTV, destination, profile, unread = false, onNavigate, onProfile, profileRef, onExpandedChange, authority, returnTo, fallbackReturn, expanded: controlledExpanded, enabled = true, dimmed}: {
  authority: ShellAuthority; returnTo?: FocusAddress; fallbackReturn?: () => FocusAddress | undefined;
  /** Controlled expansion state from TVShell (single source of truth). Omit only in standalone previews/tests. */
  expanded?: boolean;
  /** False while a TV route push/pop transition or async loading route is settling focus so UIKit cannot fall back into the rail. */
  enabled?: boolean;
  libraries: readonly Library[]; hasLiveTV: boolean; destination: ShellDestination; profile: ProfileOption;
  /** The authorised Inbox unread flag already used by the phone and desktop rails. */
  unread?: boolean;
  onNavigate: (destination: ShellDestination) => void; onProfile: () => void;
  profileRef: React.RefObject<View | null>; onExpandedChange: (expanded: boolean) => void; dimmed?: boolean;
}) {
  const theme = useTheme(), motion = useMotion(), spec = theme.spec.navigation.tv;
  const registry = useFocusRegistry();
  const ids = tvFocusIds(authority);
  const expanded = useSharedValue(controlledExpanded ? 1 : 0), labelOpacity = useSharedValue(controlledExpanded ? 1 : 0);
  const [localOpen, setLocalOpen] = React.useState(false);
  const open = controlledExpanded ?? localOpen;
  const returnRegionId = returnTo?.regionId, returnChildId = returnTo?.childId;
  const fallbackReturnRef = useRef(fallbackReturn); fallbackReturnRef.current = fallbackReturn;
  const getReturnSnapshot = useMemo(() => {
    let previous: Readonly<{regionId?: string; host?: FocusHost}> | undefined;
    return () => {
      let regionId: string | undefined, host: FocusHost | undefined;
      if (returnRegionId !== undefined) {
        if (registry.config(returnRegionId)?.enabled !== false) {
          regionId = returnRegionId;
          host = returnChildId !== undefined ? registry.child({regionId: returnRegionId, childId: returnChildId}) : undefined;
        }
      }
      if (!regionId && fallbackReturnRef.current) {
        const fallback = fallbackReturnRef.current();
        if (fallback && registry.config(fallback.regionId)?.enabled !== false) {
          regionId = fallback.regionId;
          host = registry.child(fallback);
        }
      }
      if (!regionId && destination.kind === 'home' && (registry.entryTarget(ids.spotlight) || registry.host(ids.spotlight))) {
        regionId = ids.spotlight;
      }
      if (regionId && !host) {
        if ((Platform as {OS?: string} | undefined)?.OS === 'kepler') {
          const leaf = registry.entryAddress(regionId);
          host = leaf ? registry.child(leaf) : undefined;
        } else {
          host = registry.entryTarget(regionId);
        }
      }
      if (previous && previous.regionId === regionId && previous.host === host) return previous;
      return previous = {regionId, host};
    };
  }, [destination.kind, ids.spotlight, registry, returnChildId, returnRegionId]);
  const subscribeReturn = useCallback((listener: () => void) => {
    const check = (previous: {value: Readonly<{regionId?: string; host?: FocusHost}>}) => () => {
      const next = getReturnSnapshot();
      if (next === previous.value) return;
      previous.value = next;
      listener();
    };
    const previous = {value: getReturnSnapshot()};
    if (returnRegionId !== undefined && (!fallbackReturn || !open)) {
      return registry.subscribeRegion(returnRegionId, check(previous));
    }
    if (returnRegionId !== undefined && fallbackReturn && open) {
      return registry.subscribe(check(previous));
    }
    if (!fallbackReturn || !open) return () => {};
    return registry.subscribe(check(previous));
  }, [fallbackReturn, getReturnSnapshot, open, registry, returnRegionId]);
  const {regionId: returnRegion, host: returnHost} = useSyncExternalStore(subscribeReturn, getReturnSnapshot, getReturnSnapshot);
  const returnHandle = returnHost ? findNodeHandle(returnHost as View) : null;
  // The native engine handles Right directly, including the remembered child.
  // Without its live host, keep the region guide's normal memory/fallback path.
  const returnProps = returnHandle == null ? {} : {nextFocusRight: returnHandle};
  const syncMotion = useCallback((value: boolean) => {
    // Panel/page share standard/out timing; labels use token delay.
    expanded.value = motion.transforms ? withTiming(value ? 1 : 0, motion.timing('standard')) : value ? 1 : 0;
    labelOpacity.value = value ? withDelay(motion.transforms ? motionRules.staggerMs[0] : 0, withTiming(1, motion.timing('standard'))) : withTiming(0, motion.timing('quick'));
  }, [expanded, labelOpacity, motion]);
  const previousOpen = useRef(open);
  const lastReportedOpen = useRef(open);
  React.useEffect(() => {
    if (previousOpen.current !== open) {
      previousOpen.current = open;
      lastReportedOpen.current = open;
      syncMotion(open);
    }
  }, [open, syncMotion]);
  const change = (value: boolean) => {
    if (lastReportedOpen.current === value && previousOpen.current === value) return;
    lastReportedOpen.current = value;
    if (controlledExpanded === undefined) {
      setLocalOpen(value);
      previousOpen.current = value;
      syncMotion(value);
    }
    onExpandedChange(value);
  };
  const changeRef = useRef(change); changeRef.current = change;
  // Apple TV enters the closed rail by geometry (react-native-tvos places a nextFocusLeft guide inside a focused card that has
  // grown, so it is never used): Left lands on whichever item is level with the card. Entering from the page goes to the
  // current page's item, as Android TV's nextFocusLeft does.
  const opened = useRef(false);
  // Track mounted native item nodes and their layout geometry for:
  // 1) zero-flash native rail entry via TVFocusGuideView `destinations`,
  // 2) synchronous scroll reveal on focus (zero 120ms debounce lag), and
  // 3) explicit vertical `nextFocusUp` / `nextFocusDown` handles while open.
  const itemNodes = useRef(new Map<string, View>());
  const nodeKeys = useRef(new WeakMap<object, string>());
  const sectionTops = useRef<Record<'core' | 'libraries' | 'bottom', number>>({core: 0, libraries: 0, bottom: 0});
  const itemLayouts = useRef(new Map<string, Readonly<{section: 'core' | 'libraries' | 'bottom'; y: number; height: number}>>());
  const itemRefCallbacks = useRef(new Map<string, (node: View | null) => void>());
  const [, setNodeVersion] = React.useState(0);
  const entryKeyRef = useRef<string>(ids.destination(destination));
  const bindItemNode = useCallback((key: string) => {
    let cb = itemRefCallbacks.current.get(key);
    if (!cb) {
      cb = (node: View | null) => {
        const prev = itemNodes.current.get(key) ?? null;
        if (prev && prev !== node) nodeKeys.current.delete(prev);
        if (node) {
          itemNodes.current.set(key, node);
          nodeKeys.current.set(node, key);
        } else {
          itemNodes.current.delete(key);
          itemLayouts.current.delete(key);
        }
        if (prev !== node) setNodeVersion(v => v + 1);
      };
      itemRefCallbacks.current.set(key, cb);
    }
    return cb;
  }, []);
  const profileRefLatest = useRef(profileRef);
  profileRefLatest.current = profileRef;
  const setProfileNode = useCallback((node: View | null) => {
    profileRefLatest.current.current = node;
    bindItemNode(ids.profile)(node);
  }, [bindItemNode, ids.profile]);
  // The profile menu was opened from Profile and server: focus coming back to that item (the menu closed, or the page it
  // opened went Back) is a return, not an entry, and stays there (tv-focus "Choices made": Back returns to the rail's
  // profile item). Used once; kept in `profileReturn` (shell/tv-profile-return.ts).
  const destinationKey = JSON.stringify(destination), scopeKey = JSON.stringify([authority, profile.id]);
  const openProfile = () => {Object.assign(profileReturn, {pending: true, destination: destinationKey, scope: scopeKey, chose: false}); onProfile();};
  // A page the menu opened that leads elsewhere (Notifications opening a library), another server or another profile ends
  // the pending return: the next Left into the rail is an entry again. Drawing the rail again on the same ones does not.
  React.useEffect(() => {
    if (profileReturn.destination !== destinationKey || profileReturn.scope !== scopeKey) Object.assign(profileReturn, {pending: false, chose: false});
    Object.assign(profileReturn, {destination: destinationKey, scope: scopeKey});
  }, [destinationKey, scopeKey]);
  const scrollRef = useRef<ScrollView>(null), scrollContent = useRef<View>(null), focusedNode = useRef<View | null>(null);
  const scrollOffset = useRef(0), scrollViewport = useRef(0), scrollContentHeight = useRef(0);
  // Track an in-flight programmatic animated scroll target so throttled intermediate onScroll frames
  // never drag scrollOffset backwards during rapid D-pad repeats.
  const scrollTarget = useRef<Readonly<{y: number; until: number}> | undefined>(undefined);
  const currentScrollOffset = useCallback(() => {
    const pending = scrollTarget.current;
    if (pending) {
      if (Date.now() <= pending.until) return pending.y;
      scrollTarget.current = undefined;
    }
    return scrollOffset.current;
  }, []);
  const scrollToReveal = useCallback((innerY: number, height: number, options?: Readonly<{animated?: boolean}>) => {
    const next = tvRailRevealOffset({y: innerY + tvRailScrollPadTop, height, offset: currentScrollOffset(),
      viewport: scrollViewport.current, contentHeight: scrollContentHeight.current, clear: spec.itemSize});
    if (next !== undefined) {
      // On Android TV, synchronous scrollTo avoids starting ReactScrollView's 250ms ValueAnimator
      // (`DEFAULT_FLING_ANIMATOR`), which otherwise collides with 0.2-0.3s rapid D-pad repeats and
      // native requestChildFocus/scrollToChild.
      const animated = options?.animated ?? (Platform.OS !== 'android' && !motion.reduce);
      scrollOffset.current = next;
      scrollTarget.current = animated ? {y: next, until: Date.now() + 350} : undefined;
      scrollRef.current?.scrollTo({y: next, animated});
    }
  }, [currentScrollOffset, motion.reduce, spec.itemSize]);
  const revealNode = useCallback((node: View | null, options?: Readonly<{animated?: boolean; requireFocused?: boolean}>) => {
    if (!node) return;
    const key = nodeKeys.current.get(node);
    const layout = key ? itemLayouts.current.get(key) : undefined;
    if (layout) {
      scrollToReveal((sectionTops.current[layout.section] ?? 0) + layout.y, layout.height, options);
      return;
    }
    const content = scrollContent.current;
    if (!node.measureLayout || !content) return;
    node.measureLayout(content, (_x, innerY, _w, h) => {
      if (options?.requireFocused && focusedNode.current !== node) return;
      if (!options?.requireFocused && (opened.current || itemNodes.current.get(entryKeyRef.current) !== node)) return;
      scrollToReveal(innerY, h, options);
    }, () => undefined);
  }, [scrollToReveal]);
  // When a server has many libraries, reveal the focused rail item immediately (no 120ms debounce) using
  // tracked onLayout positions so fast D-pad Down presses never outrun the scroll and escape diagonally to the page.
  const revealFocused = useCallback((focused: boolean, host: FocusHost | null) => {
    if (!focused) return;
    const node = host as View | null;
    focusedNode.current = node;
    revealNode(node, {requireFocused: true});
  }, [revealNode]);
  // Keep the closed rail's active entry item scrolled cleanly into view so Left from any page control
  // (including bottom-of-page actions like Customize Home) never targets an off-screen ScrollView child.
  const revealEntry = useCallback((animated = false) => {
    const node = itemNodes.current.get(entryKeyRef.current) ?? null;
    revealNode(node, {animated, requireFocused: false});
  }, [revealNode]);
  const focusChanged = useCallback((owns: boolean) => {
    const wasOpen = opened.current;
    if (!owns) focusedNode.current = null;
    // What a menu choice opened has taken focus: its Back is the return, even if focus passed through the rail first.
    if (!owns && profileReturn.chose) Object.assign(profileReturn, {pending: true, chose: false});
    const returning = owns && profileReturn.pending;
    if (owns) profileReturn.pending = false;
    const landed = registry.capture();
    const toProfile = returning && landed?.regionId === ids.rail && landed.childId === ids.profile;
    const toEntry = !returning && landed?.regionId === ids.rail && landed.childId === entryKeyRef.current;
    // Silent safety fallback only: on tvOS, native `destinations` + collapsed entry focusability land Left
    // straight on the active destination in one native frame; this only runs if focus somehow entered elsewhere.
    // A frame later and only if focus is still in the rail: focus that only passed through it (dropped there while a page
    // opened, then asked onto that page's start) must not be pulled back to the rail.
    // On Apple TV the profile item can't take focus while the page the menu opened still covers it, so Back lands the rail
    // elsewhere (its current page's item): a return then asks for the profile item once the rail has focus.
    // The item may still be covered for a few frames while the page leaves, so the return asks again (at most about a
    // third of a second) while focus stays in the rail elsewhere.
    if (owns && !wasOpen && Platform.OS === 'ios' && !toProfile && !toEntry) {
      let frames = 0;
      const ask = () => {
        const at = registry.capture();
        if (at?.regionId !== ids.rail) return;
        if (!returning) {
          if (at.childId !== entryKeyRef.current) registry.focusRegion(ids.rail);
          return;
        }
        if (at.childId === ids.profile) return;
        registry.focus({regionId: ids.rail, childId: ids.profile});
        if (++frames < 20) requestAnimationFrame(ask);
      };
      requestAnimationFrame(ask);
    }
    opened.current = owns; changeRef.current(owns);
    if (!owns && wasOpen) revealEntry(false);
  }, [registry, ids.rail, ids.profile, revealEntry]);
  React.useEffect(() => {if (!motion.transforms) {expanded.value = open ? 1 : 0; labelOpacity.value = open ? 1 : 0;}}, [expanded, labelOpacity, motion.transforms, open]);
  const railGlow = tvRailGlowRoom(theme.spec.focus, spec.openItemWidth), closedFade = railGlow + 17 + 30 + 8;
  const closedWidth = spec.insetLeft + tvRailClosedColumn;
  const innerOpenWidth = spec.insetLeft + spec.openItemWidth;
  const openWidth = innerOpenWidth + railGlow;
  const symbolStyle = useAnimatedStyle(() => ({opacity: 1 - expanded.value}));
  const wordmarkStyle = useAnimatedStyle(() => ({opacity: labelOpacity.value}));
  const railTransforms = motion.transforms;
  const labels = useAnimatedStyle(() => ({opacity: labelOpacity.value, transform: railTransforms ? [{translateX: -8 * (1 - labelOpacity.value)}] : []}));
  // One unified vertical rail below the brand mark: core destinations (Search, Home, Saved), then libraries
  // (including Live TV when available), then Settings and Profile resting at the bottom when space allows or
  // flowing cleanly below libraries and scrolling naturally on servers with many libraries.
  const {core: coreEntries, libraries: libraryEntries} = tvRailSections(libraries, hasLiveTV);
  const entries = [...coreEntries, ...libraryEntries], {edges, scroll} = useListEdges();
  const destinationId = ids.destination(destination);
  const hasDestinationEntry = destinationId === 'settings' || entries.some(entry => entry.key === destinationId);
  const activeDestinationKey = hasDestinationEntry ? destinationId : 'home';
  const entryKey = profileReturn.pending ? ids.profile : activeDestinationKey;
  entryKeyRef.current = entryKey;
  React.useEffect(() => {
    if (!open && !opened.current) revealEntry(false);
  }, [entryKey, open, revealEntry]);
  const activeEntryNode = itemNodes.current.get(entryKey) ?? null;
  // Pass the active entry destination whenever enabled; FocusRegion gates liveDestinations on !ownsFocus,
  // avoiding a 1-commit autoFocus flicker when focus leaves the rail before TVShell updates `open`.
  const railDestinations = useMemo(
    () => (enabled && activeEntryNode ? [activeEntryNode] : undefined),
    [activeEntryNode, enabled],
  );
  const allRailKeys = [...entries.map(entry => entry.key), 'settings', ids.profile];
  // Chain explicit native nextFocusUp/nextFocusDown handles between consecutive rail items,
  // self-clamping top (Search Up), bottom (Profile Down), and Left on every item so rapid D-pad navigation stays
  // strictly inside the rail (including frame 0 on Android TV/Vega before `open` commits or during library updates,
  // and even when Android Fabric omits trapFocus* from getDiffProps). Fall back to `registry.child` and self-clamp
  // if a neighbor node is not yet attached so no rail item ever renders with an unclamped vertical edge.
  // On tvOS, keep vertical handles only while open so closed-rail UIFocusGuides keep single-entry targeting.
  const isKepler = (Platform as {OS?: string} | undefined)?.OS === 'kepler';
  const wireVerticalChain = open || Platform.OS !== 'ios';
  const railNodeFor = (key: string): View | undefined =>
    itemNodes.current.get(key) ?? (registry.child({regionId: ids.rail, childId: key}) as View | undefined);
  const railHandleFor = (key: string): number | null => {
    const node = railNodeFor(key);
    return node ? findNodeHandle(node) : null;
  };
  const verticalProps = (key: string) => {
    if (!wireVerticalChain) return {};
    const index = allRailKeys.indexOf(key);
    if (index < 0) return {};
    const selfHandle = railHandleFor(key);
    // On Kepler, Volta treats self-edges as an unfocusable cycle and drops vertical traversal;
    // wire only true neighbor handles and let FocusRegion trapFocus* clamp rail boundaries.
    const upHandle = index > 0 ? (railHandleFor(allRailKeys[index - 1]!) ?? (isKepler ? null : selfHandle)) : (isKepler ? null : selfHandle);
    const downHandle = index < allRailKeys.length - 1 ? (railHandleFor(allRailKeys[index + 1]!) ?? (isKepler ? null : selfHandle)) : (isKepler ? null : selfHandle);
    const leftHandle = isKepler ? null : selfHandle;
    return {
      ...(upHandle != null ? {nextFocusUp: upHandle} : {}),
      ...(downHandle != null ? {nextFocusDown: downHandle} : {}),
      ...(leftHandle != null ? {nextFocusLeft: leftHandle} : {}),
    };
  };
  // On Android, TVFocusGuideView sets `tvFocusable={enabled}` which leaves the outer guide natively focusable
  // after focus enters the rail; clamp its vertical/left nextFocus targets to real rail items so ViewGroup
  // focus search can never leak onto page controls like Customize Home during rapid D-pad repeats.
  const firstRailHandle = Platform.OS === 'android' ? railHandleFor(allRailKeys[0]!) : null;
  const lastRailHandle = Platform.OS === 'android' ? railHandleFor(allRailKeys[allRailKeys.length - 1]!) : null;
  const entryRailHandle = Platform.OS === 'android' ? (railHandleFor(entryKey) ?? firstRailHandle) : null;
  const regionClampProps = Platform.OS === 'android' ? {
    ...(firstRailHandle != null ? {nextFocusUp: firstRailHandle} : {}),
    ...(lastRailHandle != null ? {nextFocusDown: lastRailHandle} : {}),
    ...(entryRailHandle != null ? {nextFocusLeft: entryRailHandle} : {}),
  } : {};
  // On tvOS, UIKit prefers a directly-focusable subview aligned with the beam (e.g. Owner across from
  // Customize Home) over the enclosing UIFocusGuide. Keeping non-entry items unfocusable while the rail
  // is closed lets the outer TVFocusGuideView redirect Left straight to the active destination in 1 frame.
  // The TV browser builds (React Native Web reports `web`) search by geometry the same way, so a closed
  // rail's lower items would otherwise take Down from the bottom of a page.
  const restrictClosedToEntry = enabled && !open && !!activeEntryNode && (Platform.OS === 'ios' || Platform.OS === 'web');
  const item = (entry: RailEntry, section: 'core' | 'libraries' | 'bottom') => {
    const selected = sameDestination(entry.destination, destination);
    const focusable = !enabled || (restrictClosedToEntry && entry.key !== entryKey) ? false : undefined;
    return <Focusable key={entry.key} ref={bindItemNode(entry.key)} {...returnProps} {...verticalProps(entry.key)} focusable={focusable} focusId={entry.key} testID={focusTestID(ids.rail, entry.key)} accessibilityRole="button" accessibilityLabel={entry.label} accessibilityState={{selected}} onPress={() => onNavigate(entry.destination)} focusRadius={spec.itemRadius} focusKind="button"
      onLayout={event => {
        const {y, height} = event.nativeEvent.layout;
        itemLayouts.current.set(entry.key, {section, y, height});
        if (!opened.current && entry.key === entryKeyRef.current) revealEntry(false);
      }}
      style={({focused}) => ({height: spec.itemSize, width: spec.openItemWidth, paddingHorizontal: 17, flexDirection: 'row', alignItems: 'center', gap: spec.labelGap, borderRadius: spec.itemRadius, backgroundColor: focused ? `${theme.colors.text}0F` : undefined})}>
      {({focused}) => <>{selected && !focused && <View pointerEvents="none" style={{position: 'absolute', left: -16, top: 18, bottom: 18, width: 4, borderRadius: 2, backgroundColor: theme.colors.accent}}/>}
        <Icon name={entry.icon} size={30} color={selected || focused ? theme.colors.text : theme.colors.textTertiary}/>
        {/* The mock's 320-wide item fits short names; a long library name shrinks to 80% before it truncates. */}
        <Animated.Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={.8} style={[theme.type.bodyStrong, {color: selected || focused ? theme.colors.text : theme.colors.textTertiary, flexShrink: 1}, labels]}>{entry.label}</Animated.Text></>}
    </Focusable>;
  };
  return <View pointerEvents="box-none" collapsable={false} style={{position: 'absolute', left: 0, top: 0, bottom: 0, width: open ? openWidth : closedWidth, zIndex: theme.layers.navigation}}>
    {/* The rail's scrim is the shell's one rail scrim (NativeShell `tvRailScrim` / `KeplerRailScrim`), not drawn here. */}
    <FocusRegion id={ids.rail} enabled={enabled} entry={entryKey} entryPolicy="entry" orientation="vertical"
      destinations={railDestinations}
      order={allRailKeys} edges={{right: returnRegion}} stops={{left: true, up: true, down: true}} {...regionClampProps} onFocusChange={focusChanged}
      accessibilityLabel={defaultI18n.t('next.home.native.mainNavigation')} style={{flex: 1}}>
    <View collapsable={false} style={{flex: 1, width: innerOpenWidth, paddingLeft: spec.insetLeft, paddingTop: spec.paddingTop, paddingBottom: spec.paddingBottom}}>
      {/* Closed, the column ends at the page's 200 gutter: anything wider (the 512-wide entry list) lies over the page's first
          column, and tvOS refuses focus to what it covers. Open, it takes the panel's width. */}
      {/* Its clip starts left of the items by the current mark's room, so the current page's accent bar (3 px, left of the
          icon) shows on every page with the rail closed, not only open.
          Keep collapsable={false} so Android Fabric never flattens/destroys this wrapper when `overflow: 'hidden'`
          toggles off on open, which would detach the ScrollView and blur the newly focused rail item. */}
      <View collapsable={false} style={[{flex: 1}, open ? null : {width: tvRailClosedColumn + spec.markRoom, marginLeft: -spec.markRoom, paddingLeft: spec.markRoom, overflow: 'hidden'}, dimmed && !open ? {opacity: .5} : null]}>
        <View accessible={false} style={{height: 40, marginLeft: 16, marginBottom: 64}}>
          <Animated.View pointerEvents="none" style={[{position: 'absolute', left: 0, top: 0}, symbolStyle]}><BrandSymbol width={28} height={40}/></Animated.View>
          <Animated.View pointerEvents="none" style={[{position: 'absolute', left: 0, top: (40 - headerWordmark.tvRail.height) / 2}, wordmarkStyle]}><Image source={tvRailWordmark} resizeMode="contain" style={{...headerWordmark.tvRail, flexShrink: 0}}/></Animated.View>
        </View>
        {/* One unified scrollable column below the brand mark: reaches out for focus-ring and glow room on all sides so
            first/last items are never clipped, and fades at whichever edge has more items beyond it. */}
        <View testID="tv-rail-list" collapsable={false} style={{flex: 1, marginLeft: -railGlow, marginRight: -railGlow, marginTop: -tvRailScrollPadTop, marginBottom: -tvRailScrollPadBottom}}>
          <ScrollView ref={scrollRef} {...scroll} scrollEventThrottle={16}
            focusable={Platform.OS === 'android' || isKepler ? false : undefined}
            scrollEnabled={Platform.OS === 'android' ? false : undefined}
            scrollAnimationEnabled={false}
            removeClippedSubviews={false}
            snapToAlignment={Platform.OS === 'android' ? 'item' : undefined}
            onScroll={event => {
              const y = event.nativeEvent.contentOffset.y;
              scrollOffset.current = y;
              const pending = scrollTarget.current;
              if (pending && (Math.abs(y - pending.y) <= 2 || Date.now() > pending.until)) {
                scrollTarget.current = undefined;
              }
              scroll.onScroll?.(event);
            }}
            onLayout={event => {
              scrollViewport.current = event.nativeEvent.layout.height;
              scroll.onLayout?.(event);
              if (!opened.current) revealEntry(false);
            }}
            onContentSizeChange={(width, height) => {
              scrollContentHeight.current = height;
              scroll.onContentSizeChange?.(width, height);
              if (opened.current && focusedNode.current) revealFocused(true, focusedNode.current);
              else if (!opened.current) revealEntry(false);
            }}
            style={{flex: 1}}
            contentContainerStyle={{flexGrow: 1, paddingLeft: railGlow, paddingRight: railGlow, paddingTop: tvRailScrollPadTop, paddingBottom: tvRailScrollPadBottom}}
            showsVerticalScrollIndicator={false}>
            <FocusWithin onChange={revealFocused}>
              <View ref={scrollContent} collapsable={false} style={{flexGrow: 1}}>
                <View testID="tv-rail-core" onLayout={event => {sectionTops.current.core = event.nativeEvent.layout.y; if (!opened.current) revealEntry(false);}} style={{gap: spec.itemGap}}>{coreEntries.map(entry => item(entry, 'core'))}</View>
                {libraryEntries.length > 0 && <View testID="tv-rail-libraries" onLayout={event => {sectionTops.current.libraries = event.nativeEvent.layout.y; if (!opened.current) revealEntry(false);}} style={{gap: spec.itemGap, marginTop: tvRailSectionGap}}>{libraryEntries.map(entry => item(entry, 'libraries'))}</View>}
                <View testID="tv-rail-spacer" style={{flexGrow: 1, minHeight: tvRailSectionGap}}/>
                <View testID="tv-rail-bottom" onLayout={event => {sectionTops.current.bottom = event.nativeEvent.layout.y; if (!opened.current) revealEntry(false);}} style={{gap: spec.itemGap}}>
                  {item({key: 'settings', label: defaultI18n.t('settings.title'), icon: 'i-settings', destination: {kind: 'settings'}}, 'bottom')}
                  <Focusable ref={setProfileNode} {...returnProps} {...verticalProps(ids.profile)} focusable={!enabled || (restrictClosedToEntry && ids.profile !== entryKey) ? false : undefined} focusId={ids.profile} testID={focusTestID(ids.rail, ids.profile)} accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.home.native.profileAndServer')} onPress={openProfile} focusRadius={14}
                    onLayout={event => {
                      const {y, height} = event.nativeEvent.layout;
                      itemLayouts.current.set(ids.profile, {section: 'bottom', y, height});
                      if (!opened.current && ids.profile === entryKeyRef.current) revealEntry(false);
                    }}
                    style={{height: 76, width: spec.openItemWidth, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 22}}>
                    <View style={{width: 40, height: 40}}>
                      <ProfileFace {...profile} size={40} scaleOnFocus={false}/>
                      {unread && <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, width: 7, height: 7, borderRadius: 4,
                        backgroundColor: theme.colors.accentStrong, borderWidth: 2, borderColor: theme.colors.ink}}/>}
                    </View><Animated.View style={[{flex: 1}, labels]}><Text numberOfLines={1} style={[theme.type.bodyStrong, {color: theme.colors.text}]}>{profile.name}</Text><Text style={[theme.type.caption, {color: theme.colors.textTertiary, marginTop: 2}]}>{defaultI18n.t('next.home.native.profileAndServer')}</Text></Animated.View>
                  </Focusable>
                </View>
              </View>
            </FocusWithin>
          </ScrollView>
          {/* Closed, the fades cover the icons only: the list's box runs on under the page's first column (its glow room and
              the column's last pixels), and a fade there drew a dark block with a hard foot across a focused card's glow. */}
          {(edges.top || edges.bottom) && <View pointerEvents="none" style={{position: 'absolute', top: 0, bottom: 0, left: 0, ...(open ? {right: railGlow} : {width: closedFade})}}>
            {edges.top && <ListEdgeFade testID="tv-rail-fade-top" edge="top" length={spec.itemSize} opacity={0.9}/>}
            {edges.bottom && <ListEdgeFade testID="tv-rail-fade-bottom" edge="bottom" length={spec.itemSize} opacity={0.9}/>}
          </View>}
        </View>
      </View>
    </View></FocusRegion>
  </View>;
}

/** Metro resolves the static require in native bundles; ESM test harnesses leave require undefined. */
const tvRailWordmark = typeof require === 'function' ? require('../../assets/wordmark.png') : undefined;
/** Closed, the rail's column (from its 72 inset) ends at the page's 200 gutter. */
const tvRailClosedColumn = 200 - 72; // the page gutter less the rail's insetLeft (spec.navigation.tv)
/** Vertical room inside the unified scroller so focused first/last items never clip their focus ring. */
const tvRailScrollPadTop = 16;
const tvRailScrollPadBottom = 20;
/** Breathing room between core destinations, libraries, and bottom controls when overflowing. */
const tvRailSectionGap = 20;
/** Room around the rail list for a focused item's scale, ring, and centered glow. */
export function tvRailGlowRoom(focus: Readonly<{scale: {button: {tv: number}}; offsetOuter: {tv: number}; ringWidth: {tv: number}; glow: {x: number; blur: number; spread: number}}>, itemWidth: number): number {
  const scale = focus.scale.button.tv, ring = (focus.offsetOuter.tv + focus.ringWidth.tv) * scale;
  const reach = Math.max(0, focus.glow.blur * 1.25 + focus.glow.spread) + Math.abs(focus.glow.x);
  return Math.ceil(itemWidth * (scale - 1) / 2 + ring + reach * scale);
}

