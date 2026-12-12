import {headerWordmark} from '../kit/shell/brand';
import React, {useEffect, useSyncExternalStore} from 'react';
import {Image, ScrollView, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import Svg, {Rect} from 'react-native-svg';
import {BrandSymbol} from '../kit/shell/BrandSymbol';
import {defaultI18n} from '../../../../packages/i18n/src';
import type {Library} from '../../../../packages/client-core/src';
import {Focusable} from '../kit/controls';
import {Icon, type IconName} from '../kit/Icon';
import {ProfileFace, type ProfileOption} from '../kit/artwork';
import {nativeType, useTheme} from '../kit/theme';
import {BlurView} from '../platform/native-blur';
import {ListEdgeFade, useListEdges} from '../kit/layout/ListEdgeFade';
import {mediumLibraryIcon, mediumRailMetrics, mediumRailPadding, visibleLibraries, type ShellDestination} from './model';
import {sameDestination} from './tv-focus';
import {ActivityGlyph, activityGlyphLabel} from './ActivityGlyph';
import type {NativeOwnerActivity} from './owner-activity';

const noSubscription = () => () => {};
export type RailEntry = Readonly<{key: string; label: string; icon: IconName; destination: ShellDestination}>;

/** The unified tablet rail's sections: core destinations at the top (`Search`, `Home`, `Saved`), followed by visible
 * libraries in server order with `Live TV` rendered alongside them as a peer library item when available. */
export function mediumRailSections(libraries: readonly Library[], hasLiveTV: boolean): Readonly<{
  core: readonly RailEntry[];
  libraries: readonly RailEntry[];
}> {
  const core: RailEntry[] = [
    {key: 'search', icon: 'i-search', label: defaultI18n.t('web.shell.search'), destination: {kind: 'search'}},
    {key: 'home', icon: 'i-home', label: defaultI18n.t('web.shell.home'), destination: {kind: 'home'}},
    {key: 'saved', icon: 'i-bookmark', label: defaultI18n.t('saved.title'), destination: {kind: 'saved'}},
  ];
  const libraryEntries: RailEntry[] = [
    ...visibleLibraries(libraries, false).map(library => ({key: 'library:' + library.id, label: library.name,
      icon: mediumLibraryIcon(library.kind), destination: {kind: 'library' as const, libraryId: library.id}})),
    ...(hasLiveTV ? [{key: 'live', icon: 'i-tv' as const, label: defaultI18n.t('search.chip.liveTV'), destination: {kind: 'live' as const}}] : []),
  ];
  return {core, libraries: libraryEntries};
}

/** foldable1/tablet: the 84 pt medium rail (and 248 pt expanded sidebar) replaces the phone tab bar.
 * Below the brand header, all destinations scroll together in one unified list with bottom controls resting at the foot. */
export function MediumRail({libraries, hasLiveTV, destination, activeSection, hidden = false, profile, unread, serverAction, onNavigate, onProfile, profileRef, short, expanded = false, onToggle, serverName, notificationAction, activity}: {
  /** The owner's server activity: the rail's button draws the glyph (tablet-play 6), the sidebar a count. */
  activity?: NativeOwnerActivity;
  expanded?: boolean; onToggle?: () => void; serverName?: string;
  libraries: readonly Library[]; hasLiveTV: boolean; destination: ShellDestination;
  /** Non-destination bottom section currently open in the stack (Dashboard or Notifications). */
  activeSection?: 'server' | 'notifications';
  /** True while expanded media covers the shell, hiding the rail from pointer and VoiceOver hit-testing. */
  hidden?: boolean;
  profile: ProfileOption; unread: boolean;
  /** Owner/administrator-only Server activity, icon-only as tablet 2/3 draw it. */
  serverAction?: Readonly<{id: string; label: string; onPress: () => void}>;
  /** The real account Notifications action, with the unread badge on the bell. */
  notificationAction?: Readonly<{label: string; onPress: () => void}>;
  onNavigate: (destination: ShellDestination) => void; onProfile: () => void; profileRef: React.RefObject<View | null>; short: boolean;
}) {
  const theme = useTheme(), insets = useSafeAreaInsets(), padding = mediumRailPadding(insets.top, insets.bottom);
  // The sidebar's count reads the same summary; the folded rail's glyph holds it itself.
  const activityState = useSyncExternalStore(activity?.subscribe ?? noSubscription, () => activity?.getSnapshot());
  const activityLabel = activity ? activityGlyphLabel(activity) : undefined;
  useEffect(() => activity && expanded ? activity.hold() : undefined, [activity, expanded]);
  const {edges, scroll} = useListEdges();
  const {core: coreEntries, libraries: libraryEntries} = mediumRailSections(libraries, hasLiveTV);
  const item = (entry: RailEntry) => {
    const selected = !activeSection && sameDestination(entry.destination, destination);
    return <Focusable key={entry.key} testID={`medium-rail-${entry.key}`} accessibilityRole="button" accessibilityLabel={entry.label}
      accessibilityState={{selected}} onPress={() => onNavigate(entry.destination)} focusRadius={mediumRailMetrics.itemRadius}
      style={{width: expanded ? 224 : mediumRailMetrics.itemWidth, minHeight: expanded ? 44 : 48, paddingTop: 8, paddingBottom: 6, borderRadius: mediumRailMetrics.itemRadius,
        flexDirection: expanded ? 'row' : 'column', paddingHorizontal: expanded ? 12 : 0, alignItems: 'center', justifyContent: expanded ? 'flex-start' : 'center', gap: expanded ? 12 : 4, backgroundColor: selected ? `${theme.colors.text}1A` : undefined}}>
      <Icon name={entry.icon} size={expanded ? 20 : mediumRailMetrics.iconSize} color={selected ? theme.colors.text : theme.colors.textTertiary}/>
      {/* A label shows whole: a long library name takes another line, never an ellipsis (owner: no cut text). */}
      <Text style={[nativeType({size: expanded ? 15 : 10.5, weight: 600, tracking: expanded ? 0 : -0.005, lineHeight: 'normal'}, theme.textScale), {lineHeight: expanded ? 20 : 13.5, color: selected ? theme.colors.text : theme.colors.textTertiary, maxWidth: expanded ? 168 : mediumRailMetrics.itemWidth, textAlign: expanded ? 'left' : 'center'}]}>{entry.label}</Text>
    </Focusable>;
  };
  const hairline = () => <View accessible={false} style={{width: expanded ? 200 : 40, height: 1, backgroundColor: theme.colors.line, marginVertical: expanded ? 9 : 6}}/>;
  return <View testID="medium-rail" accessibilityLabel={defaultI18n.t('next.home.native.mainNavigation')}
    pointerEvents={hidden ? 'none' : 'auto'} accessibilityElementsHidden={hidden} importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
    style={{position: 'absolute', left: 0, top: 0, bottom: 0, width: expanded ? 248 : mediumRailMetrics.width, zIndex: theme.layers.navigation, overflow: 'hidden',
      borderRightWidth: 1, borderRightColor: theme.colors.line}}>
    {/* tablet-kit .trail/.tside: one tint, ink at 72 %, over an 18 blur of the backdrop running under the rail. Android's
        dark blur adds a tint of its own (rgba(16,12,12,.64)), which made the rail near-opaque; the rail's tint is its own. */}
    <BlurView pointerEvents="none" style={{position: 'absolute', inset: 0}} blurType="dark" blurAmount={18} overlayColor="transparent" reducedTransparencyFallbackColor={theme.colors.raised}/>
    <View pointerEvents="none" style={{position: 'absolute', inset: 0, backgroundColor: theme.colors.ink, opacity: .72}}/>
    <View style={{flex: 1, alignItems: 'center', paddingTop: padding.top, paddingBottom: padding.bottom}}>
      {/* The Portico mark heads the rail on every form, open and collapsed (tablet 11: the wordmark beside the collapse
          glyph; collapsed, the symbol above the expand glyph). The toggle sits with it only where the rail can open. */}
      {!expanded && <View style={{height: 44, alignItems: 'center', justifyContent: 'center'}}><BrandSymbol width={19} height={28}/></View>}
      {(expanded || onToggle) && <View style={{width: '100%', height: expanded ? 48 : 44, paddingHorizontal: expanded ? 24 : 0, flexDirection: 'row', alignItems: 'center', justifyContent: expanded ? 'space-between' : 'center'}}>
        {expanded && <Image accessible accessibilityLabel={defaultI18n.t('next.platform.appName')} source={require('../../assets/wordmark.png')} resizeMode="contain" style={{...headerWordmark.tabletRail, flexShrink: 0}}/>}
        {onToggle && <Focusable testID="sidebar-toggle" accessibilityRole="button" accessibilityLabel={defaultI18n.t(expanded ? 'web.shell.collapse' : 'web.shell.expand')} accessibilityState={{expanded}} onPress={onToggle} focusRadius={12} style={{width: 44, height: 44, alignItems: 'center', justifyContent: 'center'}}>
          <Svg width={22} height={22} viewBox="0 0 24 24" color={theme.colors.textSecondary}><Rect x={3.5} y={4.5} width={17} height={15} rx={3} fill="none" stroke="currentColor" strokeWidth={2}/><Rect x={8.5} y={4.5} width={1.5} height={15} fill="currentColor"/></Svg>
        </Focusable>}
      </View>}
      <View testID="medium-rail-list" style={{flex: 1, width: '100%', minHeight: 0}}>
        <ScrollView {...scroll} style={{flex: 1, width: '100%'}} contentContainerStyle={{flexGrow: 1, alignItems: 'center'}} showsVerticalScrollIndicator={false}>
          <View testID="medium-rail-core" style={{width: '100%', alignItems: 'center', gap: short ? 2 : 0}}>
            {coreEntries.map(item)}
          </View>
          {libraryEntries.length > 0 && <View testID="medium-rail-libraries" style={{width: '100%', alignItems: 'center'}}>
            {expanded
              ? <Text style={[nativeType({size: 12, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {alignSelf: 'flex-start', marginTop: 14, marginLeft: 24, marginBottom: 4, color: theme.colors.textTertiary}]}>{defaultI18n.t('web.shell.libraries')}</Text>
              : hairline()}
            <View style={{width: '100%', alignItems: 'center', marginTop: short ? 2 : 0, gap: short ? 2 : mediumRailMetrics.gap}}>
              {libraryEntries.map(item)}
            </View>
          </View>}
          <View testID="medium-rail-spacer" style={{flexGrow: 1, minHeight: expanded ? 12 : 8}}/>
          <View testID="medium-rail-bottom" style={{width: '100%', alignItems: 'center', gap: short ? 2 : 0}}>
            {hairline()}
            {notificationAction && <Focusable testID="medium-rail-notifications" accessibilityRole="button" accessibilityLabel={notificationAction.label} accessibilityState={{selected: activeSection === 'notifications'}} onPress={notificationAction.onPress} focusRadius={mediumRailMetrics.itemRadius}
              style={{width: expanded ? 224 : mediumRailMetrics.itemWidth, minHeight: expanded ? 44 : 48, paddingTop: expanded ? 0 : 8, paddingBottom: expanded ? 0 : 6,
                borderRadius: mediumRailMetrics.itemRadius, flexDirection: expanded ? 'row' : 'column', gap: expanded ? 12 : 0, paddingHorizontal: expanded ? 12 : 0, alignItems: 'center', justifyContent: expanded ? 'flex-start' : 'center',
                backgroundColor: activeSection === 'notifications' ? `${theme.colors.text}1A` : undefined}}>
              <View style={{width: expanded ? 20 : mediumRailMetrics.iconSize, height: expanded ? 20 : mediumRailMetrics.iconSize, alignItems: 'center', justifyContent: 'center'}}>
                <Icon name="i-bell" size={expanded ? 20 : mediumRailMetrics.iconSize} color={activeSection === 'notifications' ? theme.colors.text : theme.colors.textTertiary}/>
                {unread && <View accessible={false} style={{position: 'absolute', top: -1, right: -2, width: 7, height: 7, borderRadius: 4, backgroundColor: theme.colors.accentStrong, borderWidth: 2, borderColor: theme.colors.ink}}/>}
              </View>
              {expanded && <Text style={[nativeType({size: 15, weight: 600, tracking: 0, lineHeight: 'normal'}, theme.textScale), {flexShrink: 1, color: activeSection === 'notifications' ? theme.colors.text : theme.colors.textSecondary}]}>{notificationAction.label}</Text>}
            </Focusable>}
            {serverAction && <Focusable testID="medium-rail-server" accessibilityRole="button" accessibilityLabel={activity ? activityLabel : serverAction.label} accessibilityState={{selected: activeSection === 'server'}} onPress={serverAction.onPress} focusRadius={mediumRailMetrics.itemRadius}
              style={{width: expanded ? 224 : mediumRailMetrics.itemWidth, minHeight: expanded ? 44 : 48, paddingTop: 8, paddingBottom: 6, borderRadius: mediumRailMetrics.itemRadius, flexDirection: expanded ? 'row' : 'column', gap: expanded ? 12 : 0, paddingHorizontal: expanded ? 12 : 0, alignItems: 'center', justifyContent: expanded ? 'flex-start' : 'center',
                backgroundColor: activeSection === 'server' ? `${theme.colors.text}1A` : undefined}}>
              {activity && !expanded ? <ActivityGlyph activity={activity} size={mediumRailMetrics.iconSize}/>
                : <Icon name="i-activity" size={expanded ? 20 : mediumRailMetrics.iconSize} color={activeSection === 'server' ? theme.colors.text : activityState?.busy ? theme.colors.accentStrong : theme.colors.textTertiary}/>}
              {expanded && <Text style={[nativeType({size: 15, weight: 600, tracking: 0, lineHeight: 'normal'}, theme.textScale), {color: activeSection === 'server' ? theme.colors.text : theme.colors.textSecondary}]}>{serverAction.label}</Text>}
              {expanded && activityState?.busy && activityState.count > 0 && <Text testID="medium-rail-activity-count" style={[nativeType({size: 12, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {marginLeft: 'auto', paddingHorizontal: 7, paddingVertical: 1, borderRadius: 999, overflow: 'hidden', backgroundColor: 'rgba(64,159,212,.2)', color: theme.colors.accentStrong}]}>{defaultI18n.number(activityState.count)}</Text>}
            </Focusable>}
            {item({key: 'settings', icon: 'i-settings', label: defaultI18n.t('settings.title'), destination: {kind: 'settings'}})}
            <Focusable testID="medium-rail-profile" accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.home.native.profileAndServer')} onPress={onProfile} focusRadius={mediumRailMetrics.itemRadius}
              style={{width: expanded ? 224 : mediumRailMetrics.itemWidth, minHeight: expanded ? 60 : 48, marginTop: expanded ? 6 : 0, backgroundColor: expanded ? `${theme.colors.text}0F` : undefined, paddingTop: expanded ? 0 : 4, paddingBottom: expanded ? 0 : 4, borderRadius: 14, flexDirection: expanded ? 'row' : 'column', paddingHorizontal: expanded ? 10 : 0, alignItems: 'center', justifyContent: expanded ? 'flex-start' : 'center', gap: expanded ? 12 : 4}}>
              {/* tablet.html `.trail .bottom .avatar`: the collapsed rail ends on a 40 face with no word under it (its label is spoken). */}
              <View ref={profileRef} collapsable={false} style={{width: expanded ? 38 : 40, height: expanded ? 38 : 40}}><ProfileFace {...profile} size={expanded ? 38 : 40} locked={profile.pinRequired} scaleOnFocus={false}/></View>
              {expanded ? <View style={{flex: 1, minWidth: 0}}><Text style={[nativeType({size: 14, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {color: theme.colors.text}]}>{profile.name}</Text>{serverName && <Text style={[nativeType({size: 12, weight: 400, tracking: 0, lineHeight: 'normal'}, theme.textScale), {marginTop: 1, color: theme.colors.textTertiary}]}>{serverName}</Text>}</View> : null}
              {expanded && <Icon name="i-updown" size={18} color={theme.colors.textTertiary}/>}
            </Focusable>
          </View>
        </ScrollView>
        {(edges.top || edges.bottom) && <View pointerEvents="none" style={{position: 'absolute', inset: 0}}>
          {edges.top && <ListEdgeFade testID="medium-rail-fade-top" edge="top" length={mediumRailMetrics.fadeHeight} opacity={0.92}/>}
          {edges.bottom && <ListEdgeFade testID="medium-rail-fade-bottom" edge="bottom" length={mediumRailMetrics.fadeHeight} opacity={0.92}/>}
        </View>}
      </View>
    </View>
  </View>;
}
