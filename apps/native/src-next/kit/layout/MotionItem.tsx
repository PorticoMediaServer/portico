import React, {useLayoutEffect, useMemo} from 'react';
import {View, type ViewProps} from 'react-native';
import Animated, {cancelAnimation, useAnimatedStyle, useSharedValue, withTiming, type EntryExitAnimationFunction, type LayoutAnimationFunction} from 'react-native-reanimated';
import {useMotion} from '../useMotion';

type MotionItemProps = ViewProps & {mode?: 'row' | 'section'; enter?: boolean; exit?: boolean; staticLayout?: boolean};

function AnimatedMotionItem({mode = 'row', enter: animateEnter = true, exit: animateExit = true, style, motion, ...props}: MotionItemProps & {motion: ReturnType<typeof useMotion>}) {
  const x = useSharedValue(0), y = useSharedValue(0);
  const transforms = motion.transforms;
  const fades = motion.effects?.enterFades !== false;
  const needEnter = animateEnter && fades, needExit = animateExit && fades;
  const shift = useMemo(() => transforms ? motion.timing(mode === 'row' ? 'slow' : 'standard', 'inOut') : undefined, [mode, motion, transforms]);
  const enter = useMemo(() => needEnter ? motion.timing('quick') : undefined, [motion, needEnter]);
  const leave = useMemo(() => needExit ? motion.timing(mode === 'row' ? 'standard' : 'quick') : undefined, [mode, motion, needExit]);
  const layout = useMemo<LayoutAnimationFunction | undefined>(() => !transforms || !shift ? undefined : values => {
    'worklet';
    // Add the currently animated translation before retargeting an interrupted move.
    const dx = values.currentOriginX + x.value - values.targetOriginX;
    const dy = values.currentOriginY + y.value - values.targetOriginY;
    cancelAnimation(x); cancelAnimation(y);
    x.value = dx; y.value = dy;
    x.value = withTiming(0, shift); y.value = withTiming(0, shift);
    return {initialValues: {originX: values.targetOriginX, originY: values.targetOriginY, width: values.targetWidth, height: values.targetHeight}, animations: {}};
  }, [shift, transforms, x, y]);
  const entering = useMemo<EntryExitAnimationFunction | undefined>(() => !enter ? undefined : () => {
    'worklet';
    return {initialValues: {opacity: 0}, animations: {opacity: withTiming(1, enter)}};
  }, [enter]);
  const exiting = useMemo<EntryExitAnimationFunction | undefined>(() => !leave ? undefined : () => {
    'worklet';
    cancelAnimation(x); cancelAnimation(y);
    return {initialValues: {opacity: 1, transform: [{translateX: x.value}, {translateY: y.value}, {scale: 1}]},
      animations: {opacity: withTiming(0, leave), transform: [{translateX: x.value}, {translateY: y.value}, {scale: withTiming(transforms && mode === 'row' ? .96 : 1, leave)}]}};
  }, [leave, mode, transforms, x, y]);
  useLayoutEffect(() => {if (!transforms) {cancelAnimation(x); cancelAnimation(y); x.value = 0; y.value = 0;}}, [transforms, x, y]);
  const position = useAnimatedStyle(() => ({transform: [{translateX: x.value}, {translateY: y.value}]}));
  return <Animated.View {...props} collapsable={transforms || needEnter || needExit ? false : undefined} entering={entering} exiting={exiting} layout={layout} style={transforms ? [style, position] : style} />;
}

/** Yoga adopts the final geometry; only the retained visual translation animates. */
/** `enter` fades a genuinely inserted item; cached or windowed mounts appear at once.
 * `exit` is opt-out for windowed rows where unmounting on scroll or page tear-down must not hold zombie views.
 * On `motion.lite` (Vega / low-RAM Fire TV), renders a plain View with zero Reanimated shared values or worklets. */
export function MotionItem({mode = 'row', enter = true, exit = true, staticLayout = false, style, ...props}: MotionItemProps) {
  const motion = useMotion();
  if (motion.lite || staticLayout) return <View collapsable={false} {...props} style={style} />;
  return <AnimatedMotionItem {...props} mode={mode} enter={enter} exit={exit} style={style} motion={motion} />;
}
