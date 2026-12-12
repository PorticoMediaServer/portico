import {headerWordmark} from '../kit/shell/brand';
import React from 'react';
import {Image, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {defaultI18n} from '../../../../packages/i18n/src';
import {ProfileAvatar} from '../kit/shell';
import type {ProfileOption} from '../kit/artwork';
import {useTheme} from '../kit/theme';
import {BarScrim, BarSurface} from '../kit/layout/TopBar';
import {phoneHeaderGeometry} from './model';
import type {NativeShellSnapshot} from './runtime';
import type {NativeOwnerActivity} from './owner-activity';

export function PhoneHomeHeader({profile, unread, avatarRef, onProfile, castControl, scrolled = false}: {
  profile: ProfileOption; unread: boolean; avatarRef: React.RefObject<View | null>; onProfile: () => void; castControl?: React.ReactNode; scrolled?: boolean; activity?: NativeOwnerActivity;
  viewerRole?: NativeShellSnapshot['account']['viewerRole']; serverAction?: NativeShellSnapshot['account']['serverAction'];
}) {
  const theme = useTheme(), insets = useSafeAreaInsets();
  const geometry = phoneHeaderGeometry(insets.top, scrolled);
  // Clip the blurred backdrop to the header once scrolled: Android's BlurView otherwise dims the
  // whole screen under it once Home scrolls (walk, 1 Nov). Unscrolled, overflow stays visible so
  // the top BarScrim can taper gracefully 32px below the bar over bright hero artwork (UX-27).
  return <View pointerEvents="box-none" style={{position: 'absolute', left: 0, right: 0, top: 0, paddingTop: geometry.top, paddingHorizontal: 20, height: geometry.height, overflow: scrolled ? 'hidden' : 'visible', zIndex: theme.layers.navigation, flexDirection: 'row', alignItems: 'center'}}>
    {!scrolled && <BarScrim extendBottom={32}/>}
    {scrolled && <BarSurface/>}
    <Image accessible accessibilityLabel={defaultI18n.t('next.platform.appName')} source={require('../../assets/wordmark.png')} resizeMode="contain" style={{...headerWordmark.phone, flexShrink: 0}}/>
    <View style={{marginLeft: 'auto', flexDirection: 'row', gap: 10, alignItems: 'center'}}>
      {castControl}
      <ProfileAvatar ref={avatarRef} profile={profile} size={30} unread={unread} accessibilityLabel={defaultI18n.t('next.shell.settings')} onPress={onProfile}/>
    </View>
  </View>;
}
