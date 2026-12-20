import React from 'react';
import {ActivityIndicator, Text, View} from 'react-native';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {Artwork, type ArtworkSource} from '../artwork';
import {Focusable} from '../controls';
import {Icon, type IconName} from '../Icon';
import {textLines, useTheme} from '../theme';
import {BlurView} from '../../platform/native-blur';
import {alpha, dockStyles as s, dockType} from './visual';
import type {DockBarFrame} from './model';

/** O-159's starting surface: an accepted Play drawn at once from the pressed card, in a connecting
 * look (art under a pending ring, the title, Stop only). It never shows Pause or progress, and the
 * real player or dock replaces it in place.
 *
 * On TV (UX-12), every playback start (video and audio alike) opens full-screen immediately — never
 * as a top-right floating mini-pill — with Stop taking preferred focus. On touch, it draws in the
 * bottom dock slot. Untitled (a catalogue or group start before its first entry is known), it reads
 * "Starting…" with its kind's icon when known, and is named in place once the runtime learns it. */
export function StartingDock({title, subtitle, icon, artwork, reason, onStop, frame, testID = 'playback-starting-dock'}: {
  title?: string; subtitle?: string; icon?: IconName; artwork?: ArtworkSource; reason?: string; onStop: () => void; frame: DockBarFrame; testID?: string;
}) {
  const theme = useTheme(), t = defaultI18n.t, tv = theme.isTV;
  const second = reason ?? subtitle ?? (title ? t('next.dock.starting') : undefined);
  const label = [title ?? t('next.dock.starting'), second].filter(Boolean).join(', ');
  if (tv) {
    const artSize = 140;
    return <View testID={testID} accessibilityLabel={label} accessibilityState={{busy: true}}
      style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.ink, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 120}}>
      <View style={[s.art, {width: artSize, height: artSize, borderRadius: 20, backgroundColor: theme.colors.shadow}]}>
        {artwork ? <Artwork source={artwork} width={artSize} height={artSize} priority imageStyle={{opacity: .55}}/>
          : icon ? <View style={[s.fill, s.center]}><Icon name={icon} size={52} color={theme.colors.textSecondary}/></View> : null}
        <View style={[s.fill, s.center, {backgroundColor: alpha(theme.colors.dim, .55)}]}><ActivityIndicator size="large" color={theme.colors.text}/></View>
      </View>
      <Text testID={`${testID}.title`} {...textLines(2)} style={[theme.type.title, {color: theme.colors.text, textAlign: 'center', marginTop: 28, maxWidth: 1120}]}>{title ?? t('next.dock.starting')}</Text>
      {second && <Text testID={`${testID}.status`} {...textLines(reason ? 2 : 1)} style={[theme.type.body, {color: theme.colors.textSecondary, textAlign: 'center', marginTop: 10, maxWidth: 960}]}>{second}</Text>}
      <Focusable testID={`${testID}.stop`} accessibilityRole="button" accessibilityLabel={t('next.dock.native.stopConnecting')} focusRadius={36}
        preferredFocus onPress={onStop} style={[s.tvButton, {marginTop: 32, backgroundColor: alpha(theme.colors.text, .12)}]}>
        <Icon name="i-stop" size={30} color={theme.colors.text}/>
      </Focusable>
    </View>;
  }
  const artSize = 44;
  const stop = <Focusable testID={`${testID}.stop`} accessibilityRole="button" accessibilityLabel={t('next.dock.native.stopConnecting')} focusRadius={20}
    preferredFocus={false} onPress={onStop} style={s.phoneButton}>
    <Icon name="i-stop" size={20}/>
  </Focusable>;
  return <View testID={testID} accessibilityLabel={label} accessibilityState={{busy: true}}
    style={{position: 'absolute', left: frame.left, right: frame.right, bottom: frame.bottom, ...(frame.maxWidth ? {maxWidth: frame.maxWidth} : {})}}>
    <View style={[s.phone, {backgroundColor: alpha(theme.colors.raisedBright, .88), borderWidth: 1, borderColor: alpha(theme.colors.text, .08)}]}>
      <BlurView pointerEvents="none" style={s.fill} blurType="dark" blurAmount={24} reducedTransparencyFallbackColor={theme.colors.raisedBright}/>
      <View style={[s.art, {width: artSize, height: artSize, backgroundColor: theme.colors.shadow}]}>
        {artwork ? <Artwork source={artwork} width={artSize} height={artSize} priority imageStyle={{opacity: .55}}/>
          : icon ? <View style={[s.fill, s.center]}><Icon name={icon} size={20} color={theme.colors.textSecondary}/></View> : null}
        <View style={[s.fill, s.center, {backgroundColor: alpha(theme.colors.dim, .55)}]}><ActivityIndicator size={20} color={theme.colors.text}/></View>
      </View>
      <View style={s.text}>
        <Text testID={`${testID}.title`} numberOfLines={1} ellipsizeMode="tail" style={[dockType(theme, 14, 700), {color: theme.colors.text}]}>{title ?? t('next.dock.starting')}</Text>
        {second && <Text testID={`${testID}.status`} numberOfLines={reason ? 2 : 1} style={[dockType(theme, 12, 400), {color: theme.colors.textSecondary}]}>{second}</Text>}
      </View>
      {stop}
    </View>
  </View>;
}
