/**
 * `react-native-reanimated` (and `react-native-worklets`) as the TV-web build has it: a small
 * single-threaded stand-in covering what the shared screens use, sized for the lite effects tier
 * every TV-web build runs in (`boot/effects.ts`).
 *
 * Shared values are observable boxes and animations run on one `requestAnimationFrame` loop
 * (`values.ts`, `animations.ts`); animated styles write CSS straight to their elements
 * (`components.tsx`); reactions run once a frame (`hooks.ts`). Worklets are ordinary functions:
 * `runOnJS` and `runOnUI` call them on this thread. Layout animations are dropped.
 *
 * The real library is not used because its web build carries its full worklet runtime and layout
 * animation machinery, which a 2022 TV browser with little memory to spare pays for on every
 * focus move without showing anything the lite tier keeps.
 */
import {Easing as WebEasing} from 'react-native-web';
import {AnimatedFlatList, AnimatedImage, AnimatedScrollView, AnimatedText, AnimatedView, createAnimatedComponent} from './components';

export {cancelAnimation, isSharedValue, makeMutable, type SharedValue} from './values';
export {withDecay, withDelay, withRepeat, withSequence, withSpring, withTiming,
  type SpringConfig as WithSpringConfig, type TimingConfig as WithTimingConfig, type DecayConfig as WithDecayConfig} from './animations';
export {scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useSharedValue,
  type AnimatedRef} from './hooks';
export {createAnimatedComponent};

export const Easing = WebEasing;

export const ReduceMotion = Object.freeze({System: 'system', Always: 'always', Never: 'never'} as const);

export function runOnJS<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return fn;
}

/** Reanimated runs these on its UI thread after the current work: here, after the current task. */
export function runOnUI<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
  return (...args: A) => queueMicrotask(() => fn(...args));
}

const Animated = {
  View: AnimatedView,
  Text: AnimatedText,
  ScrollView: AnimatedScrollView,
  Image: AnimatedImage,
  FlatList: AnimatedFlatList,
  createAnimatedComponent,
};

export default Animated;
