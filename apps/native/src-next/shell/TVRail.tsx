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
  return Math.abs(next - offset) > 1 ? next : undefined;
}

export function TVRail({libraries, hasLiveTV, destination, profile, unread = false, onNavigate, onProfile, profileRef, onExpandedChange, authority, returnTo, dimmed}: {
  authority: ShellAuthority; returnTo?: FocusAddress; libraries: readonly Library[]; hasLiveTV: boolean; destination: ShellDestination; profile: ProfileOption;
  /** The authorised Inbox unread flag already used by the phone and desktop rails. */
  unread?: boolean;
  onNavigate: (destination: ShellDestination) => void; onProfile: () => void;
  profileRef: React.RefObject<View | null>; onExpandedChange: (expanded: boolean) => void; dimmed?: boolean;
}) {
  const theme = useTheme(), motion = useMotion(), spec = theme.spec.navigation.tv;
  const registry = useFocusRegistry();
  const ids = tvFocusIds(authority);
  const returnRegionId = returnTo?.regionId, returnChildId = returnTo?.childId;
  const getReturnSnapshot = useMemo(() => {
    let previous: Readonly<{enabled: boolean; host?: FocusHost}> | undefined;
    return () => {
      const enabled = returnRegionId === undefined || registry.config(returnRegionId)?.enabled !== false;
      const host = enabled && returnRegionId !== undefined && returnChildId !== undefined ? registry.child({regionId: returnRegionId, childId: returnChildId}) : undefined;
      if (previous && previous.enabled === enabled && previous.host === host) return previous;
      return previous = {enabled, host};
    };
  }, [registry, returnChildId, returnRegionId]);
  const subscribeReturn = useCallback((listener: () => void) => {
    if (returnRegionId === undefined) return () => {};
    let previous = getReturnSnapshot();
    return registry.subscribeRegion(returnRegionId, () => {
      const next = getReturnSnapshot();
      if (next === previous) return;
      previous = next; listener();
    });
  }, [getReturnSnapshot, registry, returnRegionId]);
  const {enabled: returnEnabled, host: returnHost} = useSyncExternalStore(subscribeReturn, getReturnSnapshot, getReturnSnapshot);
  // Without a remembered element: Home's spotlight on Home; elsewhere the platform's own search to the right.
  const returnRegion = returnTo ? returnEnabled ? returnTo.regionId : undefined : destination.kind === 'home' ? ids.spotlight : undefined;
  const returnHandle = returnHost ? findNodeHandle(returnHost as View) : null;
  // The native engine handles Right directly, including the remembered child.
  // Without its live host, keep the region guide's normal memory/fallback path.
  const returnProps = returnHandle == null ? {} : {nextFocusRight: returnHandle};
  const expanded = useSharedValue(0), labelOpacity = useSharedValue(0), [open, setOpen] = React.useState(false);
  const change = (value: boolean) => {
    setOpen(value); onExpandedChange(value);
    // motion.html 4.2: panel/page share standard/out; labels use token delay.
    expanded.value = motion.transforms ? withTiming(value ? 1 : 0, motion.timing('standard')) : value ? 1 : 0;
    labelOpacity.value = value ? withDelay(motion.transforms ? motionRules.staggerMs[0] : 0, withTiming(1, motion.timing('standard'))) : withTiming(0, motion.timing('quick'));
  };
  const changeRef = useRef(change); changeRef.current = change;
  // Apple TV enters the closed rail by geometry (react-native-tvos places a nextFocusLeft guide inside a focused card that has
  // grown, so it is never used): Left lands on whichever item is level with the card. Entering from the page goes to the
  // current page's item, as Android TV's nextFocusLeft does.
  const opened = useRef(false);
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
  const revealTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(revealTimer.current), []);
  const focusChanged = useCallback((owns: boolean) => {
    if (!owns) {clearTimeout(revealTimer.current); focusedNode.current = null;}
    // What a menu choice opened has taken focus: its Back is the return, even if focus passed through the rail first.
    if (!owns && profileReturn.chose) Object.assign(profileReturn, {pending: true, chose: false});
    const returning = owns && profileReturn.pending;
    if (owns) profileReturn.pending = false;
    const landed = registry.capture();
    const toProfile = returning && landed?.regionId === ids.rail && landed.childId === ids.profile;
    // A frame later and only if focus is still in the rail: focus that only passed through it (dropped there while a page
    // opened, then asked onto that page's start) must not be pulled back to the rail.
    // On Apple TV the profile item can't take focus while the page the menu opened still covers it, so Back lands the rail
    // elsewhere (its current page's item): a return then asks for the profile item once the rail has focus.
    // The item may still be covered for a few frames while the page leaves, so the return asks again (at most about a
    // third of a second) while focus stays in the rail elsewhere.
    if (owns && !opened.current && Platform.OS === 'ios' && !toProfile) {
      let frames = 0;
      const ask = () => {
        const at = registry.capture();
        if (at?.regionId !== ids.rail) return;
        if (!returning) {registry.focusRegion(ids.rail); return;}
        if (at.childId === ids.profile) return;
        registry.focus({regionId: ids.rail, childId: ids.profile});
        if (++frames < 20) requestAnimationFrame(ask);
      };
      requestAnimationFrame(ask);
    }
    opened.current = owns; changeRef.current(owns);
  }, [registry, ids.rail, ids.profile]);
  // When a server has many libraries, keep the focused rail item clear of the top/bottom edge fades after D-pad moves settle.
  const revealFocused = useCallback((focused: boolean, host: FocusHost | null) => {
    if (!focused) return;
    const node = host as View | null;
    focusedNode.current = node;
    const content = scrollContent.current;
    if (!node?.measureLayout || !content) return;
    clearTimeout(revealTimer.current);
    revealTimer.current = setTimeout(() => node.measureLayout(content, (_x, innerY, _w, h) => {
      const next = tvRailRevealOffset({y: innerY + tvRailScrollPadTop, height: h, offset: scrollOffset.current,
        viewport: scrollViewport.current, contentHeight: scrollContentHeight.current, clear: spec.itemSize});
      if (next !== undefined) scrollRef.current?.scrollTo({y: next, animated: !motion.reduce});
    }, () => undefined), 120);
  }, [motion.reduce, spec.itemSize]);
  React.useEffect(() => {if (!motion.transforms) expanded.value = open ? 1 : 0;}, [expanded, motion.transforms, open]);
  const panel = useAnimatedStyle(() => ({transform: [{translateX: (expanded.value - 1) * (spec.openWidth - spec.width)}]}));
  const counter = useAnimatedStyle(() => ({transform: [{translateX: (1 - expanded.value) * (spec.openWidth - spec.width)}]}));
  const labels = useAnimatedStyle(() => ({opacity: labelOpacity.value, transform: motion.transforms ? [{translateX: -8 * (1 - labelOpacity.value)}] : []}));
  // One unified vertical rail below the brand mark: core destinations (Search, Home, Saved), then libraries
  // (including Live TV when available), then Settings and Profile resting at the bottom when space allows or
  // flowing cleanly below libraries and scrolling naturally on servers with many libraries.
  const {core: coreEntries, libraries: libraryEntries} = tvRailSections(libraries, hasLiveTV);
  const entries = [...coreEntries, ...libraryEntries], {edges, scroll} = useListEdges();
  const item = (entry: RailEntry) => {
    const selected = sameDestination(entry.destination, destination);
    return <Focusable key={entry.key} {...returnProps} focusId={entry.key} testID={focusTestID(ids.rail, entry.key)} accessibilityRole="button" accessibilityLabel={entry.label} accessibilityState={{selected}} onPress={() => onNavigate(entry.destination)} focusRadius={spec.itemRadius} focusKind="button"
      style={({focused}) => ({height: spec.itemSize, width: spec.openItemWidth, paddingHorizontal: 17, flexDirection: 'row', alignItems: 'center', gap: spec.labelGap, borderRadius: spec.itemRadius, backgroundColor: focused ? `${theme.colors.text}0F` : undefined})}>
      {({focused}) => <>{selected && <View pointerEvents="none" style={{position: 'absolute', left: -16, top: 18, bottom: 18, width: 4, borderRadius: 2, backgroundColor: theme.colors.accent}}/>}
        <Icon name={entry.icon} size={30} color={selected || focused ? theme.colors.text : theme.colors.textTertiary}/>
        {/* The mock's 320-wide item fits short names; a long library name shrinks to 80% before it truncates. */}
        <Animated.Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={.8} style={[theme.type.bodyStrong, {color: selected || focused ? theme.colors.text : theme.colors.textTertiary, flexShrink: 1}, labels]}>{entry.label}</Animated.Text></>}
    </Focusable>;
  };
  return <View pointerEvents="box-none" style={{position: 'absolute', left: 0, top: 0, bottom: 0, width: open ? spec.openWidth : spec.width, zIndex: theme.layers.navigation}}>
    {/* The rail's scrim is the shell's one rail scrim (NativeShell `tvRailScrim`), not drawn here. */}
    <FocusRegion id={ids.rail} entry={ids.destination(destination)} entryPolicy="entry" orientation="vertical"
      order={[...entries.map(entry => entry.key), 'settings', ids.profile]} edges={{right: returnRegion}} onFocusChange={focusChanged}
      accessibilityLabel={defaultI18n.t('next.home.native.mainNavigation')} style={{flex: 1}}>
    <Animated.View style={[{flex: 1, width: spec.openWidth, paddingLeft: spec.insetLeft, paddingTop: spec.paddingTop, paddingBottom: spec.paddingBottom}, panel]}>
      {/* Closed, the column ends at the page's 200 gutter: anything wider (the 512-wide entry list) lies over the page's first
          column, and tvOS refuses focus to what it covers. Open, it takes the panel's width. */}
      {/* Its clip starts left of the items by the current mark's room, so the current page's accent bar (tv.html: 3 px, left
          of the icon) shows on every page with the rail closed, not only open (r7 S6). */}
      <Animated.View style={[{flex: 1}, counter, open ? null : {width: tvRailClosedColumn + spec.markRoom, marginLeft: -spec.markRoom, paddingLeft: spec.markRoom, overflow: 'hidden'}, dimmed && !open ? {opacity: .5} : null]}>
        <View accessible={false} style={{height: 40, marginLeft: 16, marginBottom: 64}}>
          {open ? <Image source={require('../../assets/wordmark.png')} resizeMode="contain" style={{...headerWordmark.tvRail, flexShrink: 0, position: 'absolute', top: (40 - headerWordmark.tvRail.height) / 2}}/> : <BrandSymbol width={28} height={40}/>}
        </View>
        {/* One unified scrollable column below the brand mark: reaches out for focus-ring and glow room on all sides so
            first/last items are never clipped, and fades at whichever edge has more items beyond it. */}
        <View testID="tv-rail-list" style={{flex: 1, marginLeft: -24, marginRight: -tvRailGlow, marginTop: -tvRailScrollPadTop, marginBottom: -tvRailScrollPadBottom}}>
          <ScrollView ref={scrollRef} {...scroll} scrollEventThrottle={16}
            onScroll={event => {scrollOffset.current = event.nativeEvent.contentOffset.y; scroll.onScroll?.(event);}}
            onLayout={event => {scrollViewport.current = event.nativeEvent.layout.height; scroll.onLayout?.(event);}}
            onContentSizeChange={(width, height) => {
              scrollContentHeight.current = height;
              scroll.onContentSizeChange?.(width, height);
              if (opened.current && focusedNode.current) revealFocused(true, focusedNode.current);
            }}
            style={{flex: 1}}
            contentContainerStyle={{flexGrow: 1, paddingLeft: 24, paddingRight: tvRailGlow, paddingTop: tvRailScrollPadTop, paddingBottom: tvRailScrollPadBottom}}
            showsVerticalScrollIndicator={false}>
            <FocusWithin onChange={revealFocused}>
              <View ref={scrollContent} collapsable={false} style={{flexGrow: 1}}>
                <View testID="tv-rail-core" style={{gap: spec.itemGap}}>{coreEntries.map(item)}</View>
                {libraryEntries.length > 0 && <View testID="tv-rail-libraries" style={{gap: spec.itemGap, marginTop: tvRailSectionGap}}>{libraryEntries.map(item)}</View>}
                <View testID="tv-rail-spacer" style={{flexGrow: 1, minHeight: tvRailSectionGap}}/>
                <View testID="tv-rail-bottom" style={{gap: spec.itemGap}}>
                  {item({key: 'settings', label: defaultI18n.t('settings.title'), icon: 'i-settings', destination: {kind: 'settings'}})}
                  <Focusable ref={profileRef} {...returnProps} focusId={ids.profile} testID={focusTestID(ids.rail, ids.profile)} accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.home.native.profileAndServer')} onPress={openProfile} focusRadius={14}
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
          {(edges.top || edges.bottom) && <View pointerEvents="none" style={{position: 'absolute', top: 0, bottom: 0, left: 0, ...(open ? {right: tvRailGlow} : {width: tvRailClosedFade})}}>
            {edges.top && <ListEdgeFade testID="tv-rail-fade-top" edge="top" length={spec.itemSize} opacity={0.9}/>}
            {edges.bottom && <ListEdgeFade testID="tv-rail-fade-bottom" edge="bottom" length={spec.itemSize} opacity={0.9}/>}
          </View>}
        </View>
      </Animated.View>
    </Animated.View></FocusRegion>
  </View>;
}

/** Closed, the rail's column (from its 72 inset) ends at the page's 200 gutter. */
const tvRailClosedColumn = 200 - 72; // the page gutter less the rail's insetLeft (spec.navigation.tv)
/** Room around the rail list for a focused item's glow. */
const tvRailGlow = 40;
/** Vertical room inside the unified scroller so focused first/last items never clip their focus ring. */
const tvRailScrollPadTop = 16;
const tvRailScrollPadBottom = 20;
/** Breathing room between core destinations, libraries, and bottom controls when overflowing. */
const tvRailSectionGap = 20;
/** Closed, the edge fades' width from the list's left edge: its 24 of glow room, an item's 17 padding and 30 icon, and 8 more. */
const tvRailClosedFade = 24 + 17 + 30 + 8;

