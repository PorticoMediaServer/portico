import {headerWordmark} from '../kit/shell/brand';
import React, {useSyncExternalStore} from 'react';
import {Image, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {defaultI18n} from '../../../../packages/i18n/src';
import {ProfileAvatar} from '../kit/shell';
import {Focusable} from '../kit/controls';
import {Icon} from '../kit/Icon';
import type {ProfileOption} from '../kit/artwork';
import {useTheme} from '../kit/theme';
import {BarScrim, BarSurface} from '../kit/layout/TopBar';
import {phoneHeaderGeometry} from './model';
import type {NativeShellSnapshot} from './runtime';
import {ActivityGlyph, activityGlyphLabel} from './ActivityGlyph';
import type {NativeOwnerActivity} from './owner-activity';

export function PhoneHomeHeader({profile, unread, avatarRef, onProfile, viewerRole, serverAction, castControl, activity, scrolled = false}: {
  profile: ProfileOption; unread: boolean; avatarRef: React.RefObject<View | null>; onProfile: () => void; castControl?: React.ReactNode; scrolled?: boolean; activity?: NativeOwnerActivity;
  viewerRole: NativeShellSnapshot['account']['viewerRole']; serverAction?: NativeShellSnapshot['account']['serverAction'];
}) {
  const theme = useTheme(), insets = useSafeAreaInsets();
  const geometry = phoneHeaderGeometry(insets.top, scrolled);
  const overArtwork = !scrolled;
  // Clip the blurred backdrop to the header once scrolled: Android's BlurView otherwise dims the
  // whole screen under it once Home scrolls (walk, 1 Nov). Unscrolled, overflow stays visible so
  // the top BarScrim can taper gracefully 32px below the bar over bright hero artwork (UX-27).
  return <View pointerEvents="box-none" style={{position: 'absolute', left: 0, right: 0, top: 0, paddingTop: geometry.top, paddingHorizontal: 20, height: geometry.height, overflow: scrolled ? 'hidden' : 'visible', zIndex: theme.layers.navigation, flexDirection: 'row', alignItems: 'center'}}>
    {!scrolled && <BarScrim extendBottom={32}/>}
    {scrolled && <BarSurface/>}
    <Image accessible accessibilityLabel={defaultI18n.t('next.platform.appName')} source={require('../../assets/wordmark.png')} resizeMode="contain" style={{...headerWordmark.phone, flexShrink: 0}}/>
    <View style={{marginLeft: 'auto', flexDirection: 'row', gap: 12, alignItems: 'center'}}>{castControl}
      {viewerRole === 'owner' && serverAction && (activity ? <ActivityButton activity={activity} onPress={serverAction.onPress} overArtwork={overArtwork}/> : <Focusable accessibilityRole="button" accessibilityLabel={defaultI18n.t('next.shell.activity')} onPress={serverAction.onPress} focusRadius={20}
        style={{width: 40, height: 40, borderRadius: 20}}>
        {({hovered}) => <View style={{width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
          backgroundColor: overArtwork ? (hovered ? 'rgba(7,16,24,0.64)' : 'rgba(7,16,24,0.48)') : hovered ? `${theme.colors.text}1A` : 'transparent',
          ...(overArtwork ? {borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)'} : null)}}>
          <Icon name="i-activity" size={22} color={overArtwork || hovered ? theme.colors.text : theme.colors.textSecondary}/>
        </View>}
      </Focusable>)}
      <ProfileAvatar ref={avatarRef} profile={profile} size={30} unread={unread} accessibilityLabel={defaultI18n.t('next.shell.settings')} onPress={onProfile}/></View>
  </View>;
}

/** One tap opens the Dashboard (owner-dashboard 1a: no popover on a phone; the page is the summary). */
function ActivityButton({activity, onPress, overArtwork}: {activity: NativeOwnerActivity; onPress: () => void; overArtwork: boolean}) {
  const label = useSyncExternalStore(activity.subscribe, () => activityGlyphLabel(activity));
  return <Focusable testID="phone-home-activity" accessibilityRole="button" accessibilityLabel={label} onPress={onPress} focusRadius={20} style={{minWidth: 40, height: 40, borderRadius: 20}}>
    {({hovered}) => <ActivityGlyph activity={activity} hovered={hovered} overArtwork={overArtwork}/>}
  </Focusable>;
}
