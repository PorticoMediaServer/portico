import React, {useEffect, useRef} from 'react';
import {View} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {focusSpec} from '@portico/design';
import {focusScale} from '../../kit/controls/control-model';
import {tvFocusGlow} from '../../kit/controls/Focusable';
import {useTheme} from '../../kit/theme';
import {useMotion} from '../../kit/useMotion';

/** Paint for a circular TV art card whose native Focusable owns the whole card.
 * The card grows together, but its pale ring follows only the artwork face. */
export function TVArtFocus({focused, width, faceSize, face, children}: {
  focused: boolean; width: number; faceSize: number; face: React.ReactNode; children?: React.ReactNode;
}) {
  const {colors} = useTheme();
  const motion = useMotion();
  const initialScale = focused && motion.transforms ? focusScale('card', true) : 1;
  const initialHalo = focused ? 1 : 0;
  const scale = useSharedValue(initialScale), halo = useSharedValue(initialHalo);
  const prevTargets = useRef({scale: initialScale, halo: initialHalo});
  useEffect(() => {
    const nextScale = focused && motion.transforms ? focusScale('card', true) : 1;
    const nextHalo = focused ? 1 : 0;
    if (nextScale !== prevTargets.current.scale) {
      prevTargets.current.scale = nextScale;
      scale.value = withTiming(nextScale, motion.timing('quick'));
    }
    if (nextHalo !== prevTargets.current.halo) {
      prevTargets.current.halo = nextHalo;
      halo.value = withTiming(nextHalo, motion.timing('quick'));
    }
  }, [focused, motion, scale, halo]);
  const card = useAnimatedStyle(() => ({transform: [{scale: scale.value}]}));
  const ring = useAnimatedStyle(() => ({opacity: halo.value}));
  const gap = focusSpec.offsetOuter.tv, outer = gap + focusSpec.ringWidth.tv;
  const allowGlow = motion.effects?.glow !== false;
  return <Animated.View style={[{width, alignItems: 'center'}, card]}>
    <View style={{width: faceSize, height: faceSize}}>
      {face}
      <Animated.View pointerEvents="none" accessible={false} style={[{position: 'absolute', top: -gap, right: -gap, bottom: -gap, left: -gap, borderRadius: faceSize / 2 + gap, borderWidth: gap, borderColor: colors.ink}, ring]}/>
      <Animated.View pointerEvents="none" accessible={false} style={[{position: 'absolute', top: -outer, right: -outer, bottom: -outer, left: -outer, borderRadius: faceSize / 2 + outer,
        borderWidth: focusSpec.ringWidth.tv, borderColor: colors.focus, ...(allowGlow ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {})}, ring]}/>
    </View>
    {children}
  </Animated.View>;
}
