import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Image, Modal, ScrollView, StyleSheet, Text, View} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import Svg, {Defs, LinearGradient, Rect, Stop} from 'react-native-svg';
import {tvAccountSpec} from '@portico/design';
import {defaultI18n} from '../../../../packages/i18n/src';
import {ProfileFace, type ProfileOption} from '../kit/artwork';
import {Focusable} from '../kit/controls';
import {BackCloseHints} from '../kit/controls/KeyHints';
import {createFocusRegistry, FocusProvider, FocusRegion, holdTVPageModal, UncoveredWindow, type TVPageModalHold} from '../kit/focus';
import {Icon} from '../kit/Icon';
import {TVRow} from '../kit/layout/TVRow';
import {useNativeDismissal} from '../kit/overlays/native-dismissal';
import {OverlayLayer, useOverlayLifecycle} from '../kit/overlays/OverlayHost';
import {OVERLAY_PAINT_LIVE, OverlayPaintProvider} from '../kit/overlays/OverlayPaintContext';
import {TVDesignCanvas} from '../kit/overlays/TVDesignCanvas';
import type {OverlayReason} from '../kit/overlays/types';
import type {AccountAction} from '../kit/shell/AccountShell';
import {Layer} from '../kit/shell/Layer';
import {alpha} from '../kit/shell/visual';
import {fontFamilies, nativeType, useTheme} from '../kit/theme';
import {useMotion} from '../kit/useMotion';
import type {NativeShellSnapshot} from './runtime';
import {tvFocusIds} from './tv-focus';
import {profileMenuChose} from './tv-profile-return';

/** Metro resolves the static require in native bundles; ESM test harnesses leave require undefined. */
const tvWordmark = typeof require === 'function' ? require('../../assets/wordmark.png') : undefined;

/** The choices that open a page (shell/account.ts routes and the owner's server settings). Only they keep the side menu's
 * return for that page's Back; Forget remembered profile and the pending-changes row stay where they are, so focus coming
 * back is the page's own return, used at once. */
const opensPage = new Set(['profiles', 'servers', 'notifications', 'together', 'settings', 'server']);

const AVATAR_SIZE = 176;
const AVATAR_TILE_WIDTH = 212;
const AVATAR_GLOW_PAD = 72;
const PILL_GLOW_PAD = 24;

export type TVProfileMenuProps = {
  snapshot: NativeShellSnapshot;
  open: boolean;
  onOpenChange: (open: boolean, reason?: OverlayReason) => void;
  returnFocusRef: React.RefObject<View | null>;
};

/** Full-screen TV Profile & Server page ("Who's watching on {Server}?") over the app's one backdrop.
 * Selecting the active profile or pressing Menu/Back returns cleanly to the TV rail's Profile item;
 * selecting another profile switches profiles cleanly, and server/account actions sit in a calm row below. */
export function TVProfileMenu(props: TVProfileMenuProps) {
  if (!props.open) return null;
  return <TVProfilePage {...props}/>;
}

function profileSubtitle(profile: ProfileOption): string | undefined {
  if (profile.pinRequired) return defaultI18n.t('profile.protected');
  if (profile.primary) return defaultI18n.t('profile.main');
  return undefined;
}

function ProfileAvatarTile({profile, focused, selected}: {profile: ProfileOption; focused: boolean; selected: boolean}) {
  const theme = useTheme();
  const motion = useMotion();
  const scale = useSharedValue(1);
  useEffect(() => {
    scale.value = withTiming(focused && motion.transforms ? 1.08 : 1, motion.timing('quick'));
  }, [focused, motion, scale]);
  const animated = useAnimatedStyle(() => ({transform: [{scale: scale.value}]}));
  const subtitle = profileSubtitle(profile);
  return <Animated.View style={[{alignItems: 'center', width: '100%'}, animated]}>
    <ProfileFace initial={profile.initial} color={profile.color} tint={profile.tint} source={profile.source}
      size={AVATAR_SIZE} locked={profile.pinRequired} focused={focused} scaleOnFocus={false}/>
    <Text numberOfLines={1} style={{
      fontFamily: fontFamilies[700],
      fontSize: 28 * theme.textScale,
      textAlign: 'center',
      color: focused ? theme.colors.text : theme.colors.textSecondary,
      marginTop: 22,
      maxWidth: '100%',
    }}>{profile.name}</Text>
    {selected ? <View style={{
      marginTop: 8,
      paddingHorizontal: 12,
      paddingVertical: 3,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: alpha(theme.colors.text, 0.28),
      backgroundColor: alpha(theme.colors.text, 0.08),
    }}>
      <Text style={[nativeType({size: 18, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {color: theme.colors.text}]}>{defaultI18n.t('profile.current')}</Text>
    </View> : <Text numberOfLines={1} style={{
      fontFamily: fontFamilies[500],
      fontSize: 20 * theme.textScale,
      textAlign: 'center',
      color: theme.colors.textTertiary,
      marginTop: 6,
      minHeight: 28,
      maxWidth: '100%',
    }}>{subtitle}</Text>}
  </Animated.View>;
}

type ActionPillItem = Readonly<{
  id: string;
  label: string;
  icon: AccountAction['icon'];
  destructive?: boolean;
  tone?: 'owner';
  trailing?: React.ReactNode;
  onPress: () => void;
}>;

function TVProfileActionPill({item, testID}: {item: ActionPillItem; testID: string}) {
  const theme = useTheme();
  const isOwner = item.tone === 'owner';
  return <Focusable focusId={item.id} testID={testID} accessibilityRole="button" accessibilityLabel={item.label}
    focusKind="button" focusRadius={16} onPress={item.onPress}
    style={({focused}) => ({
      minHeight: 68,
      paddingHorizontal: 26,
      paddingVertical: 12,
      borderRadius: 16,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      overflow: 'hidden',
      backgroundColor: isOwner
        ? focused ? alpha(theme.colors.accent, 0.24) : 'transparent'
        : focused ? alpha(theme.colors.text, 0.18) : alpha(theme.colors.text, 0.09),
      borderWidth: isOwner ? 1.5 : 1,
      borderColor: isOwner
        ? alpha(theme.colors.accentStrong, focused ? 0.5 : 0.32)
        : alpha(theme.colors.text, focused ? 0.26 : 0.13),
    })}>
    {({focused}) => <>
      {isOwner && <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id="tv-profile-owner-pill" x1="0" y1="0" x2="1" y2="0">
              <Stop offset="0" stopColor="#2f86bb" stopOpacity={0.26}/>
              <Stop offset="1" stopColor="#1e5b52" stopOpacity={0.24}/>
            </LinearGradient>
          </Defs>
          <Rect width="100%" height="100%" fill="url(#tv-profile-owner-pill)"/>
        </Svg>
      </View>}
      <Icon name={item.icon} size={26} color={item.destructive ? theme.colors.record : isOwner ? theme.colors.accentStrong : focused ? theme.colors.text : theme.colors.textSecondary}/>
      <Text numberOfLines={1} style={[nativeType({size: 23, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {
        color: item.destructive ? theme.colors.record : theme.colors.text,
      }]}>{item.label}</Text>
      {item.trailing}
    </>}
  </Focusable>;
}

function TVProfileLifecycle({onBack, initialFocusRef, returnFocusRef, regionId, children}: {
  onBack: (reason: OverlayReason) => void;
  initialFocusRef: React.RefObject<View | null>;
  returnFocusRef: React.RefObject<View | null>;
  regionId: string;
  children: React.ReactNode;
}) {
  const layer = useOverlayLifecycle(true, true, onBack, initialFocusRef, returnFocusRef, 0, regionId, true);
  return <OverlayLayer.Provider value={layer}><View style={{flex: 1}}>{children}</View></OverlayLayer.Provider>;
}

function TVProfilePage({snapshot, onOpenChange, returnFocusRef}: TVProfileMenuProps) {
  const theme = useTheme();
  const ids = tvFocusIds(snapshot.authority);
  const testID = ids.profileMenu;
  const account = snapshot.account;
  const unread = snapshot.unreadNotificationCount;
  const firstFocusRef = useRef<View | null>(null);
  const hold = useRef<TVPageModalHold>(undefined);
  const pendingActionRef = useRef<(() => void) | undefined>(undefined);
  const closeReasonRef = useRef<OverlayReason>('back');
  const restoreFocusRef = useRef(true);
  const [pageRegistry] = useState(createFocusRegistry);

  useLayoutEffect(() => {
    const lease = holdTVPageModal();
    hold.current = lease;
    return lease.release;
  }, []);

  const handleGone = useCallback(() => {
    const action = pendingActionRef.current;
    const reason = closeReasonRef.current;
    pendingActionRef.current = undefined;
    onOpenChange(false, reason);
    action?.();
  }, [onOpenChange]);

  const dismissal = useNativeDismissal(handleGone);

  const closeWithReason = useCallback((reason: OverlayReason) => {
    if (pendingActionRef.current) return;
    closeReasonRef.current = reason;
    restoreFocusRef.current = true;
    dismissal.close();
  }, [dismissal]);

  const handleBack = useCallback(() => closeWithReason('back'), [closeWithReason]);

  const choosePageAction = useCallback((action: () => void) => {
    if (pendingActionRef.current) return;
    profileMenuChose();
    pendingActionRef.current = action;
    closeReasonRef.current = 'action';
    restoreFocusRef.current = false;
    dismissal.close();
  }, [dismissal]);

  const pageCurrent = useCallback(() => restoreFocusRef.current && (hold.current?.pageCurrent() ?? true), []);

  const activeProfileId = snapshot.profile.id;
  const rawProfiles = account.profiles?.profiles;
  const hasInlineProfileSwitcher = !!account.profiles && rawProfiles !== undefined && rawProfiles.length > 1;
  const displayedProfiles: readonly ProfileOption[] = rawProfiles && rawProfiles.length > 0
    ? rawProfiles.map(entry => ({
      ...entry,
      initial: entry.initial || [...entry.name.trim()][0] || '',
      source: entry.source ?? (entry.id === activeProfileId ? snapshot.profile.source : undefined),
    }))
    : [{
      ...snapshot.profile,
      initial: snapshot.profile.initial || [...snapshot.profile.name.trim()][0] || '',
    }];

  const preferredProfileId = displayedProfiles.some(entry => entry.id === activeProfileId)
    ? activeProfileId
    : displayedProfiles[0]?.id;

  const forgetAction = account.actions.find(action => action.id === 'forget-remembered');
  const profilesFallbackAction = account.actions.find(action => action.id === 'profiles');

  const actionPills: ActionPillItem[] = account.actions
    .filter(action => action.id !== 'forget-remembered' && !(action.id === 'profiles' && hasInlineProfileSwitcher))
    .map(action => ({
      id: action.id,
      label: action.label,
      icon: action.icon,
      destructive: action.destructive,
      trailing: action.id === 'notifications' && typeof unread === 'number' && Number.isSafeInteger(unread) && unread > 0
        ? <View style={{paddingVertical: 3, paddingHorizontal: 12, borderRadius: 999, backgroundColor: alpha(theme.colors.accent, 0.22)}}>
          <Text style={[nativeType({size: 19, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {color: theme.colors.accentStrong}]}>
            {defaultI18n.t('settings.unreadCount', {count: unread})}
          </Text>
        </View>
        : action.trailing,
      onPress: opensPage.has(action.id) ? () => choosePageAction(action.onPress) : action.onPress,
    }));

  if (account.serverAction && account.viewerRole !== 'member') {
    const serverAction = account.serverAction;
    actionPills.push({
      id: serverAction.id,
      label: serverAction.label,
      icon: serverAction.icon,
      tone: 'owner',
      trailing: <Text style={[nativeType({size: 18, weight: 700, tracking: 0, lineHeight: 'normal'}, theme.textScale), {
        color: theme.colors.textSecondary,
        backgroundColor: `${theme.colors.ink}99`,
        paddingVertical: 3,
        paddingHorizontal: 12,
        borderRadius: 8,
      }]}>{defaultI18n.t('next.shell.viewOnly')}</Text>,
      onPress: () => choosePageAction(serverAction.onPress),
    });
  }

  const profilesRegionId = `${testID}.profiles`;
  const rememberRegionId = `${testID}.remember`;
  const actionsRegionId = `${testID}.actions`;
  const hasForget = !!forgetAction;
  const hasActions = actionPills.length > 0;
  const belowProfilesRegion = hasForget ? rememberRegionId : hasActions ? actionsRegionId : undefined;
  const aboveActionsRegion = hasForget ? rememberRegionId : profilesRegionId;

  const hadForgetRef = useRef(hasForget);
  useEffect(() => {
    if (hadForgetRef.current && !hasForget) {
      const current = pageRegistry.capture();
      if (!current || current.regionId === rememberRegionId) {
        pageRegistry.focusRegion(hasActions ? actionsRegionId : profilesRegionId);
      }
    }
    hadForgetRef.current = hasForget;
  }, [actionsRegionId, hasActions, hasForget, pageRegistry, profilesRegionId, rememberRegionId]);

  const selectProfile = (profile: ProfileOption) => {
    if (profile.id === activeProfileId) {
      closeWithReason('action');
      return;
    }
    if (account.profiles?.onSelect) {
      choosePageAction(() => account.profiles!.onSelect(profile.id));
    } else if (profilesFallbackAction) {
      choosePageAction(profilesFallbackAction.onPress);
    } else {
      closeWithReason('action');
    }
  };

  const heading = snapshot.serverName
    ? defaultI18n.t('auth.whosWatchingOnServer', {server: snapshot.serverName})
    : defaultI18n.t('auth.whosWatching');

  return <Modal visible={dismissal.visible} transparent={false} animationType="none" onRequestClose={handleBack} onDismiss={dismissal.onDismiss}>
    <OverlayPaintProvider mode={OVERLAY_PAINT_LIVE} returnCurrent={pageCurrent}>
      <Layer testID={testID}>
        <TVDesignCanvas>
          <UncoveredWindow>
            <TVProfileLifecycle onBack={closeWithReason} initialFocusRef={firstFocusRef} returnFocusRef={returnFocusRef} regionId={testID}>
              <FocusProvider registry={pageRegistry}>
                <View style={{flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.layout.gutter.tvAuth, paddingTop: 120, paddingBottom: 112}}
                  onAccessibilityEscape={handleBack}>
                  {tvWordmark && <Image source={tvWordmark} accessibilityLabel={defaultI18n.t('accounts.brand')} resizeMode="contain"
                    style={{position: 'absolute', left: theme.layout.gutter.tvAuth, top: tvAccountSpec.wordmark.top,
                      width: tvAccountSpec.wordmark.width, height: tvAccountSpec.wordmark.height}}/>}

                  <Text accessibilityRole="header" style={[nativeType({size: 64, weight: 800, tracking: -0.04, lineHeight: 'normal'}, theme.textScale), {
                    color: theme.colors.text,
                    textAlign: 'center',
                    marginBottom: 56,
                    textShadowColor: 'rgba(7, 16, 24, 0.5)',
                    textShadowOffset: {width: 0, height: 2},
                    textShadowRadius: 30,
                  }]}>{heading}</Text>

                  <FocusRegion id={profilesRegionId} orientation="horizontal" entry={preferredProfileId}
                    order={displayedProfiles.map(entry => entry.id)}
                    stops={{up: true, left: true, right: true, ...(belowProfilesRegion ? {} : {down: true})}}
                    edges={belowProfilesRegion ? {down: belowProfilesRegion} : undefined}
                    style={{alignSelf: 'stretch', alignItems: 'center'}}>
                    <TVRow><ScrollView horizontal showsHorizontalScrollIndicator={false}
                      style={{margin: -AVATAR_GLOW_PAD, flexGrow: 0}}
                      contentContainerStyle={{padding: AVATAR_GLOW_PAD, flexGrow: 1, justifyContent: 'center', gap: 56}}>
                      {displayedProfiles.map(profile => {
                        const isCurrent = profile.id === activeProfileId;
                        const isStart = profile.id === preferredProfileId;
                        return <Focusable key={profile.id} ref={isStart ? firstFocusRef : undefined}
                          focusId={profile.id} testID={`${testID}-profile-${profile.id}`}
                          accessibilityRole="button" accessibilityLabel={profile.name}
                          accessibilityHint={isCurrent ? defaultI18n.t('profile.current') : profileSubtitle(profile)}
                          accessibilityState={{selected: isCurrent}}
                          focusTreatment="none" preferredFocus={isStart}
                          onPress={() => selectProfile(profile)}
                          style={{width: AVATAR_TILE_WIDTH, alignItems: 'center'}}>
                          {({focused}) => <ProfileAvatarTile profile={profile} focused={focused} selected={isCurrent}/>}
                        </Focusable>;
                      })}
                    </ScrollView></TVRow>
                  </FocusRegion>

                  {forgetAction && <FocusRegion id={rememberRegionId} orientation="horizontal"
                    entry={forgetAction.id} order={[forgetAction.id]}
                    stops={{left: true, right: true, ...(hasActions ? {} : {down: true})}}
                    edges={{up: profilesRegionId, ...(hasActions ? {down: actionsRegionId} : {})}}
                    style={{marginTop: 32, alignItems: 'center'}}>
                    <Focusable focusId={forgetAction.id} testID={`${testID}-item-${forgetAction.id}`}
                      accessibilityRole="button" accessibilityLabel={forgetAction.label}
                      focusKind="button" focusRadius={14} onPress={forgetAction.onPress}
                      style={({focused}) => ({
                        minHeight: 56,
                        paddingHorizontal: 24,
                        paddingVertical: 10,
                        borderRadius: 14,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 12,
                        backgroundColor: focused ? alpha(theme.colors.text, 0.16) : alpha(theme.colors.text, 0.06),
                        borderWidth: 1,
                        borderColor: alpha(theme.colors.text, focused ? 0.24 : 0.1),
                      })}>
                      {({focused}) => <>
                        <Icon name={forgetAction.icon} size={22} color={focused ? theme.colors.text : theme.colors.textSecondary}/>
                        <Text style={[nativeType({size: 20, weight: 600, tracking: 0, lineHeight: 'normal'}, theme.textScale), {
                          color: focused ? theme.colors.text : theme.colors.textSecondary,
                        }]}>{forgetAction.label}</Text>
                      </>}
                    </Focusable>
                  </FocusRegion>}

                  {hasActions && <FocusRegion id={actionsRegionId} orientation="horizontal"
                    entry={actionPills[0]!.id} order={actionPills.map(item => item.id)}
                    stops={{left: true, right: true, down: true}}
                    edges={{up: aboveActionsRegion}}
                    style={{marginTop: hasForget ? 24 : 48, alignSelf: 'stretch', alignItems: 'center'}}>
                    {/* One line at any text size or language: a second line would have no key that reaches it. */}
                    <TVRow><ScrollView horizontal showsHorizontalScrollIndicator={false}
                      style={{margin: -PILL_GLOW_PAD, flexGrow: 0}}
                      contentContainerStyle={{padding: PILL_GLOW_PAD, flexGrow: 1, justifyContent: 'center', gap: 18}}>
                      {actionPills.map(item => <TVProfileActionPill key={item.id} item={item} testID={`${testID}-item-${item.id}`}/>)}
                    </ScrollView></TVRow>
                  </FocusRegion>}

                  <View style={{position: 'absolute', left: 0, right: 0, bottom: 56, alignItems: 'center'}}>
                    <BackCloseHints/>
                  </View>
                </View>
              </FocusProvider>
            </TVProfileLifecycle>
          </UncoveredWindow>
        </TVDesignCanvas>
      </Layer>
    </OverlayPaintProvider>
  </Modal>;
}
