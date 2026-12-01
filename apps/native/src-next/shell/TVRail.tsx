import {headerWordmark} from '../kit/shell/brand';
import {BrandSymbol} from '../kit/shell/BrandSymbol';
import React, {useCallback, useMemo, useRef, useSyncExternalStore} from 'react';
import {motionRules} from '@portico/design';
import {findNodeHandle, Image, Platform, ScrollView, Text, View} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withDelay, withTiming} from 'react-native-reanimated';
import {defaultI18n} from '../../../../packages/i18n/src';
import type {Library} from '../../../../packages/client-core/src';
import {Focusable} from '../kit/controls';
import {FocusRegion, focusTestID, useFocusRegistry, type FocusAddress, type FocusHost} from '../kit/focus';
import {sameDestination, tvFocusIds} from './tv-focus';
import {ProfileFace, type ProfileOption} from '../kit/artwork';
import {Icon, type IconName} from '../kit/Icon';
import {useTheme} from '../kit/theme';
import {useMotion} from '../kit/useMotion';
import {ListEdgeFade, useListEdges, useWholeItems} from '../kit/layout/ListEdgeFade';
import {libraryIcon, visibleLibraries, type ShellAuthority, type ShellDestination} from './model';
import {profileReturn} from './tv-profile-return';

type RailEntry = {key: string; label: string; icon: IconName; destination: ShellDestination};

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
      } else if (fallbackReturnRef.current) {
        const fallback = fallbackReturnRef.current();
        if (fallback && registry.config(fallback.regionId)?.enabled !== false) {
          regionId = fallback.regionId;
          host = registry.child(fallback);
        }
      } else if (destination.kind === 'home' && (registry.entryTarget(ids.spotlight) || registry.host(ids.spotlight))) {
        regionId = ids.spotlight;
      }
      if (previous && previous.regionId === regionId && previous.host === host) return previous;
      return previous = {regionId, host};
    };
  }, [destination.kind, ids.spotlight, registry, returnChildId, returnRegionId]);
  const subscribeReturn = useCallback((listener: () => void) => {
    if (returnRegionId !== undefined) {
      let previous = getReturnSnapshot();
      return registry.subscribeRegion(returnRegionId, () => {
        const next = getReturnSnapshot();
        if (next === previous) return;
        previous = next; listener();
      });
    }
    if (!fallbackReturn || !open) return () => {};
    let previous = getReturnSnapshot();
    return registry.subscribe(() => {
      const next = getReturnSnapshot();
      if (next === previous) return;
      previous = next; listener();
    });
  }, [fallbackReturn, getReturnSnapshot, open, registry, returnRegionId]);
  const {regionId: returnRegion, host: returnHost} = useSyncExternalStore(subscribeReturn, getReturnSnapshot, getReturnSnapshot);
  const returnHandle = returnHost ? findNodeHandle(returnHost as View) : null;
  // The native engine handles Right directly, including the remembered child.
  // Without its live host, keep the region guide's normal memory/fallback path.
  const returnProps = returnHandle == null ? {} : {nextFocusRight: returnHandle};
  const syncMotion = useCallback((value: boolean) => {
    // motion.html 4.2: panel/page share standard/out; labels use token delay.
    expanded.value = motion.transforms ? withTiming(value ? 1 : 0, motion.timing('standard')) : value ? 1 : 0;
    labelOpacity.value = value ? withDelay(motion.transforms ? motionRules.staggerMs[0] : 0, withTiming(1, motion.timing('standard'))) : withTiming(0, motion.timing('quick'));
  }, [expanded, labelOpacity, motion]);
  const previousOpen = useRef(open);
  React.useEffect(() => {
    if (previousOpen.current !== open) {
      previousOpen.current = open;
      syncMotion(open);
    }
  }, [open, syncMotion]);
  const change = (value: boolean) => {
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
  // Track mounted native item nodes so the collapsed rail's TVFocusGuideView passes native `destinations`
  // pointing straight at the active destination item (UX-9 zero-flash native rail entry on tvOS).
  const itemNodes = useRef(new Map<string, View>());
  const itemRefCallbacks = useRef(new Map<string, (node: View | null) => void>());
  const [, setNodeVersion] = React.useState(0);
  const entryKeyRef = useRef<string>(ids.destination(destination));
  const bindItemNode = useCallback((key: string) => {
    let cb = itemRefCallbacks.current.get(key);
    if (!cb) {
      cb = (node: View | null) => {
        const prev = itemNodes.current.get(key) ?? null;
        if (node) itemNodes.current.set(key, node);
        else itemNodes.current.delete(key);
        if (prev !== node && key === entryKeyRef.current) setNodeVersion(v => v + 1);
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
  const focusChanged = useCallback((owns: boolean) => {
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
    if (owns && !opened.current && Platform.OS === 'ios' && !toProfile && !toEntry) {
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
  }, [registry, ids.rail, ids.profile]);
  React.useEffect(() => {if (!motion.transforms) expanded.value = open ? 1 : 0;}, [expanded, motion.transforms, open]);
  const closedWidth = spec.insetLeft + tvRailClosedColumn;
  const innerOpenWidth = spec.insetLeft + spec.openItemWidth;
  const openWidth = innerOpenWidth + tvRailGlow;
  const panel = useAnimatedStyle(() => ({transform: [{translateX: (expanded.value - 1) * (openWidth - closedWidth)}]}));
  const counter = useAnimatedStyle(() => ({transform: [{translateX: (1 - expanded.value) * (openWidth - closedWidth)}]}));
  const labels = useAnimatedStyle(() => ({opacity: labelOpacity.value, transform: motion.transforms ? [{translateX: -8 * (1 - labelOpacity.value)}] : []}));
  // Search and Home are pinned at the top, Live TV and Saved above Settings: destinations never need a scroll to find.
  // Only the libraries scroll, between them, fading at whichever end has more (lead ruling, 16 Nov).
  const pinnedTop: RailEntry[] = [
    {key: 'search', icon: 'i-search', label: defaultI18n.t('web.shell.search'), destination: {kind: 'search'}},
    {key: 'home', icon: 'i-home', label: defaultI18n.t('web.shell.home'), destination: {kind: 'home'}},
  ];
  const libraryEntries: RailEntry[] = visibleLibraries(libraries, true).map(library => ({key: 'library:' + library.id, label: library.name, icon: libraryIcon(library.kind), destination: {kind: 'library' as const, libraryId: library.id}}));
  const pinnedBottom: RailEntry[] = [
    ...(hasLiveTV ? [{key: 'live', icon: 'i-live' as const, label: defaultI18n.t('search.chip.liveTV'), destination: {kind: 'live' as const}}] : []),
    {key: 'saved', icon: 'i-bookmark', label: defaultI18n.t('saved.title'), destination: {kind: 'saved'}},
  ];
  const entries = [...pinnedTop, ...libraryEntries, ...pinnedBottom], {edges, scroll} = useListEdges();
  const whole = useWholeItems('y', 'blank', libraryEntries.map(entry => entry.key), spec.itemGap, spec.itemGap);
  const destinationId = ids.destination(destination);
  const hasDestinationEntry = destinationId === 'settings' || entries.some(entry => entry.key === destinationId);
  const activeDestinationKey = hasDestinationEntry ? destinationId : 'home';
  const entryKey = profileReturn.pending ? ids.profile : activeDestinationKey;
  entryKeyRef.current = entryKey;
  const activeEntryNode = itemNodes.current.get(entryKey) ?? null;
  const railDestinations = useMemo(
    () => (enabled && !open && activeEntryNode ? [activeEntryNode] : undefined),
    [activeEntryNode, enabled, open],
  );
  // On tvOS, UIKit prefers a directly-focusable subview aligned with the beam (e.g. Owner across from
  // Customize Home) over the enclosing UIFocusGuide. Keeping non-entry items unfocusable while the rail
  // is closed lets the outer TVFocusGuideView redirect Left straight to the active destination in 1 frame.
  const restrictClosedToEntry = enabled && !open && !!activeEntryNode && Platform.OS === 'ios';
  const item = (entry: RailEntry, onFocus?: () => void, blank = false) => {
    const selected = sameDestination(entry.destination, destination);
    const focusable = !enabled || (restrictClosedToEntry && entry.key !== entryKey) ? false : undefined;
    return <Focusable key={entry.key} ref={bindItemNode(entry.key)} {...returnProps} focusable={focusable} focusId={entry.key} testID={focusTestID(ids.rail, entry.key)} accessibilityRole="button" accessibilityLabel={entry.label} accessibilityState={{selected}} onPress={() => onNavigate(entry.destination)} onFocus={onFocus} focusRadius={spec.itemRadius} focusKind="button"
      style={({focused}) => ({height: spec.itemSize, width: spec.openItemWidth, paddingHorizontal: 17, flexDirection: 'row', alignItems: 'center', gap: spec.labelGap, borderRadius: spec.itemRadius, backgroundColor: focused ? `${theme.colors.text}0F` : undefined})}>
      {({focused}) => <>{selected && !blank && <View pointerEvents="none" style={{position: 'absolute', left: -16, top: 18, bottom: 18, width: 4, borderRadius: 2, backgroundColor: theme.colors.accent}}/>}
        <Icon name={entry.icon} size={30} color={blank && !focused ? 'transparent' : selected || focused ? theme.colors.text : theme.colors.textTertiary}/>
        {/* The mock's 320-wide item fits short names; a long library name shrinks to 80% before it truncates. */}
        <Animated.Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={.8} style={[theme.type.bodyStrong, {color: blank && !focused ? 'transparent' : selected || focused ? theme.colors.text : theme.colors.textTertiary, flexShrink: 1}, labels]}>{entry.label}</Animated.Text></>}
    </Focusable>;
  };
  return <View pointerEvents="box-none" style={{position: 'absolute', left: 0, top: 0, bottom: 0, width: open ? openWidth : closedWidth, zIndex: theme.layers.navigation}}>
    {/* The rail's scrim is the shell's one rail scrim (NativeShell `tvRailScrim`), not drawn here. */}
    <FocusRegion id={ids.rail} enabled={enabled} entry={entryKey} entryPolicy="entry" orientation="vertical"
      destinations={railDestinations}
      order={[...entries.map(entry => entry.key), 'settings', ids.profile]} edges={{right: returnRegion}} onFocusChange={focusChanged}
      accessibilityLabel={defaultI18n.t('next.home.native.mainNavigation')} style={{flex: 1}}>
    <Animated.View style={[{flex: 1, width: innerOpenWidth, paddingLeft: spec.insetLeft, paddingTop: spec.paddingTop, paddingBottom: spec.paddingBottom}, panel]}>
      {/* Closed, the column ends at the page's 200 gutter: anything wider (the 512-wide entry list) lies over the page's first
          column, and tvOS refuses focus to what it covers. Open, it takes the panel's width. */}
      {/* Its clip starts left of the items by the current mark's room, so the current page's accent bar (tv.html: 3 px, left
          of the icon) shows on every page with the rail closed, not only open (r7 S6). */}
      <Animated.View style={[{flex: 1}, counter, open ? null : {width: tvRailClosedColumn + spec.markRoom, marginLeft: -spec.markRoom, paddingLeft: spec.markRoom, overflow: 'hidden'}, dimmed && !open ? {opacity: .5} : null]}>
        <View accessible={false} style={{height: 40, marginLeft: 16, marginBottom: 64}}>
          {open ? <Image source={require('../../assets/wordmark.png')} resizeMode="contain" style={{...headerWordmark.tvRail, flexShrink: 0, position: 'absolute', top: (40 - headerWordmark.tvRail.height) / 2}}/> : <BrandSymbol width={28} height={40}/>}
        </View>
        {/* The list starts again from its first library when focus is above it, so Down from Home lands on the first library,
            not on whichever was in view after an earlier visit further down. */}
        <View style={{gap: spec.itemGap}}>{pinnedTop.map(entry => item(entry, whole.rest))}</View>
        {/* A library name is shown whole or not at all, never cut under the fade (owner, 20 Nov 20:30). */}
        {/* The libraries scroll, so they clip. The list owns the item gaps above and below it (room for the focus ring) and
            glow room at the sides, and reaches no further: past the gaps it would paint under the pinned entries. Where it
            continues, the kit's edge fade says so. */}
        {libraryEntries.length > 0 && <View testID="tv-rail-libraries" style={{flexShrink: 1, marginLeft: -24, marginRight: -tvRailGlow}}>
          <ScrollView {...scroll} ref={whole.scroll.ref} scrollEventThrottle={whole.scroll.scrollEventThrottle} onScroll={event => {scroll.onScroll?.(event); whole.scroll.onScroll(event);}}
            onLayout={event => {scroll.onLayout?.(event); whole.scroll.onLayout?.(event);}}
            onContentSizeChange={(width, height) => {scroll.onContentSizeChange?.(width, height); whole.scroll.onContentSizeChange(width, height);}} style={{flexGrow: 0, flexShrink: 1}} contentContainerStyle={{gap: spec.itemGap, paddingLeft: 24, paddingRight: tvRailGlow, paddingVertical: spec.itemGap}} showsVerticalScrollIndicator={false}>{libraryEntries.map(entry => <View key={entry.key} {...whole.item(entry.key)}>{item(entry, () => whole.focus(entry.key), whole.cut(entry.key))}</View>)}</ScrollView>
          {/* Closed, the fades cover the icons only: the list's box runs on under the page's first column (its glow room and
              the column's last pixels), and a fade there drew a dark block with a hard foot across a focused card's glow. */}
          {(edges.top || edges.bottom) && <View pointerEvents="none" style={{position: 'absolute', top: 0, bottom: 0, left: 0, ...(open ? {right: tvRailGlow} : {width: tvRailClosedFade})}}>
            {edges.top && <ListEdgeFade testID="tv-rail-fade-top" edge="top" length={spec.itemSize} opacity={0.9}/>}
            {edges.bottom && <ListEdgeFade testID="tv-rail-fade-bottom" edge="bottom" length={spec.itemSize} opacity={0.9}/>}
          </View>}
        </View>}
        <View style={{gap: spec.itemGap, marginTop: libraryEntries.length ? 0 : spec.itemGap}}>{pinnedBottom.map(entry => item(entry))}</View>
        <View style={{flex: 1}}/>
        <View style={{gap: spec.itemGap, paddingTop: 8}}>
          {item({key: 'settings', label: defaultI18n.t('settings.title'), icon: 'i-settings', destination: {kind: 'settings'}})}
          <Focusable ref={setProfileNode} {...returnProps} focusable={!enabled || (restrictClosedToEntry && ids.profile !== entryKey) ? false : undefined} focusId={ids.profile} testID={focusTestID(ids.rail, ids.profile)} accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.home.native.profileAndServer')} onPress={openProfile} focusRadius={14}
            style={{height: 76, width: spec.openItemWidth, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 22}}>
            <View style={{width: 40, height: 40}}>
              <ProfileFace {...profile} size={40} scaleOnFocus={false}/>
              {unread && <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, width: 7, height: 7, borderRadius: 4,
                backgroundColor: theme.colors.accentStrong, borderWidth: 2, borderColor: theme.colors.ink}}/>}
            </View><Animated.View style={[{flex: 1}, labels]}><Text numberOfLines={1} style={[theme.type.bodyStrong, {color: theme.colors.text}]}>{profile.name}</Text><Text style={[theme.type.caption, {color: theme.colors.textTertiary, marginTop: 2}]}>{defaultI18n.t('next.home.native.profileAndServer')}</Text></Animated.View>
          </Focusable>
        </View>
      </Animated.View>
    </Animated.View></FocusRegion>
  </View>;
}

/** Closed, the rail's column (from its 72 inset) ends at the page's 200 gutter. */
const tvRailClosedColumn = 200 - 72; // the page gutter less the rail's insetLeft (spec.navigation.tv)
/** Room around the rail list for a focused item's glow. */
const tvRailGlow = 40;
/** Closed, the edge fades' width from the list's left edge: its 24 of glow room, an item's 17 padding and 30 icon, and 8 more. */
const tvRailClosedFade = 24 + 17 + 30 + 8;

