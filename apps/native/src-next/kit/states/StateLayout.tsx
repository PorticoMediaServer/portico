import React, {useEffect} from 'react';
import {ActivityIndicator, Image, Platform, StyleSheet, Text, View, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {tvAccountSpec} from '@portico/design';
import {Icon} from '../Icon';
import {nativeType, useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {BlurView, glassRecipe} from '../../platform/native-blur';
import {useKeyboardHeight} from '../../platform/keyboard';
import {TVDesignCanvas} from '../overlays/TVDesignCanvas';
import {BrandBar} from '../../kit/states/BrandBar';
import {CountdownRing} from './CountdownRing';
import type {StateAction, StateContentProps} from './types';
import {StateActionButton} from './StateActionButton';

export type StateRetry = Readonly<{
  progress: number | null;
  label: React.ReactNode;
  detail?: React.ReactNode;
}>;
export type StateLayoutProps = StateContentProps & Readonly<{
  /** A containing transition may focus the real heading after its cover leaves. */
  titleRef?: React.Ref<Text>;
  shell?: React.ReactNode;
  alive?: React.ReactNode;
  retry?: StateRetry;
  beforeActions?: React.ReactNode;
  detailsAction?: StateAction;
  /** `link`: a compact centred link on touch. `quiet`: a text link on every device, for the one lesser way out of a
   * screen that is only waiting. The action's identity and callback remain the caller's. */
  detailsPresentation?: 'row' | 'link' | 'quiet';
  details?: React.ReactNode;
  help?: React.ReactNode;
  kicker?: React.ReactNode;
  visible?: boolean;
  /** Exact known content position, independent of the surrounding shell. */
  contentTop?: number;
  contentStyle?: StyleProp<ViewStyle>;
  /** A page that takes typing (the PIN page) centres in the space the keyboard leaves, so its last button stays tappable. */
  avoidKeyboard?: boolean;
  /** A full page with no app around it: it draws the Portico wordmark itself, and on a TV scales to 1920×1080. */
  standalone?: boolean;
  /** Standalone only: the signed-in person's picture, at the end of the wordmark's bar. */
  avatar?: React.ReactNode;
  /** A spinner in the icon's place, for a page that is only waiting. */
  loading?: boolean;
}> & (Readonly<{variant?: 'page'; frozenPicture?: never; playerChrome?: never}> | Readonly<{variant: 'player'; frozenPicture: React.ReactNode; playerChrome?: React.ReactNode}>);

/** Full-page state anatomy; all recovery, retry timing and navigation are supplied. */
export function StateLayout({title, body, icon, tone = 'neutral', primaryAction, secondaryAction, additionalActions, variant = 'page', frozenPicture, playerChrome,
  shell, alive, retry, beforeActions, detailsAction, detailsPresentation = 'row', details, help, kicker, children, visible = true, contentTop, contentStyle, avoidKeyboard = false, standalone = false, avatar, loading = false, style, testID, titleRef}: StateLayoutProps) {
  const theme = useTheme();
  const policy = useMotion();
  const tv = theme.isTV;
  const keyboardHeight = useKeyboardHeight(avoidKeyboard && !tv);
  const player = variant === 'player';
  const opacity = useSharedValue(visible ? 1 : 0);
  useEffect(() => {opacity.value = withTiming(visible ? 1 : 0, policy.timing(visible ? 'standard' : 'quick'));}, [visible, opacity, policy]);
  const animated = useAnimatedStyle(() => ({opacity: opacity.value}));
  const iconSize = tv ? 88 : player ? 42 : 54;
  const foreground = tone === 'warning' ? theme.colors.amber : tone === 'error' ? theme.colors.record : tone === 'accent' ? theme.colors.accentStrong : theme.colors.text;
  const glass = glassRecipe();
  const androidGlass = glass.nativeBlur && Platform.OS === 'android';
  const emblem = icon ? <Icon name={icon} color={foreground} size={tv ? 40 : player ? 22 : 26} />
    : loading ? <ActivityIndicator size={tv ? 'large' : 'small'} color={theme.colors.accentStrong} accessibilityElementsHidden importantForAccessibility="no"/> : null;
  const headingSize = tv ? player ? 72 : 88 : player ? 26 : 30;
  // Android draws a line of exactly the font size with its descenders clipped; give TV headings room and take it back from the margin, so the layout does not move.
  const descenderRoom = tv && Platform.OS === 'android' ? Math.ceil(headingSize * .12) : 0;
  const bodySize = tv ? 28 : player ? 14 : 15;
  // Centred with full-width buttons on a phone; on a tablet at the gutter with buttons at their own width, as on TV.
  const stacked = !tv && !player && theme.platform === 'phone';
  const left = tv ? player ? 96 : standalone ? theme.layout.gutter.tvAuth : theme.gutter : player ? 64 : stacked ? 24 : theme.gutter;
  const buttonStyle: ViewStyle | undefined = stacked ? {width: '100%', height: 50} : player && !tv ? {height: 40, paddingHorizontal: 16} : undefined;
  const action = (item: StateAction, primary: boolean) => <StateActionButton testID={testID} key={item.id} action={visible ? item : {...item, disabled: true}} size={player && !tv ? 'small' : 'hero'} variant={primary ? 'primary' : 'glass'} style={buttonStyle} textStyle={player && !tv ? {fontSize: 14.5 * theme.textScale} : undefined} />;
  const branded = standalone && !player && shell === undefined;
  const tvBrand = branded && tv
    ? <><Image accessible={false} source={require('../../../assets/wordmark.png')} resizeMode="contain"
        style={{position: 'absolute', left: theme.layout.gutter.tvAuth, top: tvAccountSpec.wordmark.top,
          width: tvAccountSpec.wordmark.width, height: tvAccountSpec.wordmark.height}}/>
      {avatar && <View style={{position: 'absolute', right: theme.layout.gutter.tvAuth, top: tvAccountSpec.wordmark.top,
        height: tvAccountSpec.wordmark.height, justifyContent: 'center'}}>{avatar}</View>}</>
    : shell;
  const contentLayer = <>
    {tvBrand}
    <Animated.View pointerEvents={visible ? 'box-none' : 'none'} accessibilityElementsHidden={!visible} importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      style={[{...StyleSheet.absoluteFillObject, justifyContent: contentTop === undefined ? 'center' : 'flex-start', paddingTop: contentTop, paddingBottom: keyboardHeight}, animated]}>
      <View style={[{marginLeft: left, marginRight: stacked ? 24 : tv ? 96 : undefined, width: stacked ? undefined : tv ? 1000 : 380, alignItems: stacked ? 'center' : 'flex-start'}, contentStyle]}>
        {kicker != null && <View style={{marginBottom: tv ? 24 : 18}}>{kicker}</View>}
        {emblem && <View style={{width: iconSize, height: iconSize, borderRadius: theme.baseRadii.pill, overflow: 'hidden', alignItems: 'center', justifyContent: 'center',
          backgroundColor: androidGlass ? 'transparent' : `${theme.colors.text}1A`, borderWidth: androidGlass ? 0 : 1, borderColor: `${theme.colors.text}1F`, marginBottom: tv ? 34 : player ? 12 : 18}}>
          {androidGlass ? <BlurView pointerEvents="none" blurType="dark" blurAmount={20} overlayColor={`${theme.colors.text}1A`} reducedTransparencyFallbackColor={theme.colors.raised} style={StyleSheet.absoluteFillObject}>
            <View collapsable={false} style={{...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center'}}>
              <View pointerEvents="none" style={{...StyleSheet.absoluteFillObject, borderRadius: theme.baseRadii.pill, borderWidth: 1, borderColor: `${theme.colors.text}1F`}} />
              {emblem}
            </View>
          </BlurView> : <>
            {glass.nativeBlur && <BlurView pointerEvents="none" blurType="dark" blurAmount={20} reducedTransparencyFallbackColor={theme.colors.raised} style={StyleSheet.absoluteFillObject} />}
            {emblem}
          </>}
        </View>}
        <Text ref={titleRef} accessibilityRole="header" textBreakStrategy="balanced" android_hyphenationFrequency="none" style={[{includeFontPadding: false}, nativeType({size: headingSize, lineHeight: tv ? headingSize + descenderRoom : headingSize * 1.08, weight: 800, tracking: tv ? -.045 : player ? -.03 : -.035}, theme.textScale),
          {color: theme.colors.text, textAlign: stacked ? 'center' : 'left', marginBottom: tv ? 24 - descenderRoom : player ? 8 : 10}]}>{title}</Text>
        {body != null && <Text style={[{includeFontPadding: false},nativeType({size: bodySize, lineHeight: bodySize * (tv ? 1.45 : 1.5), weight: 400, tracking: 0}, theme.textScale),
          {maxWidth: tv ? 900 : undefined, color: theme.colors.textSecondary, textAlign: stacked ? 'center' : 'left', marginBottom: tv ? 28 : player ? 14 : 16}]}>{body}</Text>}
        {retry && <View style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: stacked ? 'center' : 'flex-start', gap: tv ? 16 : 12, marginBottom: tv ? 40 : 22}}>
          <CountdownRing progress={retry.progress} />
          <Text style={[{includeFontPadding: false},nativeType({size: tv ? 24 : 13.5, lineHeight: tv ? 'normal' : 20.25, weight: 700, tracking: 0}, theme.textScale), {color: theme.colors.text}]}>{retry.label}</Text>
          {retry.detail != null && <Text style={[{includeFontPadding: false},nativeType({size: tv ? 24 : 13.5, lineHeight: tv ? 'normal' : 20.25, weight: 600, tracking: 0}, theme.textScale), {color: theme.colors.textTertiary, marginLeft: tv ? 16 : 0}]}>{retry.detail}</Text>}
        </View>}
        {alive}
        {beforeActions}
        <View style={{alignSelf: stacked ? 'stretch' : undefined, flexDirection: stacked ? 'column' : 'row', flexWrap: stacked ? 'nowrap' : 'wrap', alignItems: stacked ? 'stretch' : 'center', gap: tv ? 18 : player ? 8 : 10}}>
          {primaryAction && action(primaryAction, true)}
          {secondaryAction && action(secondaryAction, false)}
          {additionalActions?.map(item => action(item, false))}
          {detailsAction && <StateActionButton testID={testID} action={{...detailsAction, disabled: !visible || detailsAction.disabled, trailingIcon: detailsAction.trailingIcon ?? (tv || detailsPresentation !== 'row' ? undefined : 'i-right')}} size={tv ? 'hero' : 'small'} variant={tv ? detailsPresentation === 'quiet' ? 'link' : 'glass' : 'text'} iconSize={!tv ? 16 : undefined} iconColor={!tv ? theme.colors.textSecondary : undefined}
            style={!tv ? detailsPresentation === 'link' ? {height: 20, paddingHorizontal: 0, alignSelf: 'center'} : detailsPresentation === 'quiet' ? {height: 44, paddingHorizontal: 6, alignSelf: stacked ? 'center' : 'flex-start', marginLeft: stacked ? undefined : -6} : {height: player ? 40 : 44, paddingHorizontal: 6} : undefined}
            textStyle={!tv ? {fontSize: (player ? 14 : 14.5) * theme.textScale, color: theme.colors.textSecondary} : undefined} />}
        </View>
        {details}
        {help != null && <Text style={[{includeFontPadding: false},nativeType({size: tv ? 22 : 12.5, lineHeight: tv ? 33 : 18.75, weight: 400, tracking: 0}, theme.textScale), {maxWidth: tv ? 880 : undefined, color: theme.colors.textTertiary, textAlign: stacked ? 'center' : 'left', marginTop: tv ? 36 : 18, marginHorizontal: stacked ? 6 : 0}]}>{help}</Text>}
        {children}
      </View>
    </Animated.View>
  </>;
  return <View testID={testID} style={[{flex: 1, overflow: 'hidden'}, style]}>
    {player && <View pointerEvents="none" style={StyleSheet.absoluteFillObject}>{frozenPicture}</View>}
    {standalone && tv && !player ? <TVDesignCanvas>{contentLayer}</TVDesignCanvas>
      : branded ? <><BrandBar avatar={avatar}/><View style={{flex: 1}}>{contentLayer}</View></> : contentLayer}
    {playerChrome}
  </View>;
}
