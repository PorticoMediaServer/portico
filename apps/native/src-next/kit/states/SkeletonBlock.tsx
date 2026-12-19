import React, {useEffect} from 'react';
import {View, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {cancelAnimation, useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {useOverlayPaintMode} from '../overlays/OverlayPaintContext';

export type SkeletonBlockProps = Readonly<{
  width?: number | `${number}%`;
  height?: number;
  radius?: number;
  /** A frozen light band from the reference, never an ambient animation. */
  shine?: boolean;
  accent?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}>;

const hexAlpha = (color: string, opacity: number): string => {
  const clamped = Math.max(0, Math.min(1, opacity));
  return color.startsWith('#') && (color.length === 7 || color.length === 9)
    ? `${color.slice(0, 7)}${Math.round(clamped * 255).toString(16).padStart(2, '0')}`
    : color;
};

export function SkeletonBlock({width, height = 14, radius, shine = false, accent = false, style, testID}: SkeletonBlockProps) {
  const theme = useTheme();
  const motion = useMotion(), paint = useOverlayPaintMode();
  const skipFade = motion.reduce || motion.effects?.enterFades === false;
  const opacity = useSharedValue(skipFade ? 1 : 0);
  useEffect(() => {
    if (skipFade) {opacity.value = 1; return;}
    if (!paint.interactive) {cancelAnimation(opacity); return;}
    opacity.value = withTiming(1, motion.timing('quick'));
    return () => cancelAnimation(opacity);
  }, [opacity, motion, paint.interactive, skipFade]);
  const arrival = useAnimatedStyle(() => ({opacity: opacity.value}));
  const shineGradient = shine && !motion.reduce
    ? `linear-gradient(100deg, ${theme.colors.raised} 0%, ${theme.colors.raised} 35%, ${hexAlpha(theme.colors.raisedBright, 0.45)} 50%, ${theme.colors.raised} 65%, ${theme.colors.raised} 100%)`
    : undefined;
  return <Animated.View testID={testID} accessible={false} focusable={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={[{width, height, borderRadius: radius ?? theme.radii.artwork, overflow: 'hidden', backgroundColor: accent ? `${theme.colors.accent}2E` : theme.colors.raised}, style, arrival]}>
    {shineGradient ? <View pointerEvents="none" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, experimental_backgroundImage: shineGradient}}/> : null}
  </Animated.View>;
}
