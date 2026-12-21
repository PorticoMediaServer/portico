import {useCallback, useEffect, useRef, useState} from 'react';
import {useTVKeyEvent} from '../../platform/tv-keys';
import Animated, {cancelAnimation, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {anchoredOffset} from './model';

/** Guards Reanimated `scrollTo` against uninitialized animated refs during initial route mount. */
function dispatchScrollTo(ref: ReturnType<typeof useAnimatedRef<Animated.ScrollView>>, x: number, y: number, animated: boolean) {
  'worklet';
  if (typeof ref === 'function' && !ref()) return;
  scrollTo(ref, x, y, animated);
}

/** Native focus search chooses the target. This hook animates only its containing scroll. */
export function useFocusAnchor(horizontal: boolean, ownsFocus = true, alignment: 'visible' | 'start' = 'visible') {
  const {isTV} = useTheme(), motion = useMotion();
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const offset = useSharedValue(0), target = useSharedValue(0), driving = useSharedValue(false), requests = useSharedValue(0);
  const settledTarget = useSharedValue(0), animating = useSharedValue(false), anchored = useSharedValue(false), lastCorrectedOffset = useSharedValue(-1);
  const opacity = useSharedValue(1);
  const opacityStyle = useAnimatedStyle(() => ({opacity: opacity.value}));
  const scrollStyle = motion.reduce ? opacityStyle : undefined;
  const [repeating, setRepeating] = useState(false);
  // Native repeat and focus notifications may arrive before React commits.
  // The timing decision must follow that stroke, not the previous render.
  const repeatStroke = useRef(false), destination = useRef(0);
  const last = useRef({key: '', at: 0});
  const release = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useTVKeyEvent(event => {
    if (!isTV || !ownsFocus || !(horizontal ? ['left', 'right'] : ['up', 'down']).includes(event.key)) return;
    if (release.current) clearTimeout(release.current);
    const ended = event.phase === 'long-end';
    const now = Date.now(), repeat = !ended && (event.repeat || event.phase === 'long-begin' || last.current.key === event.key && now - last.current.at < 180);
    last.current = ended ? {key: '', at: 0} : {key: event.key, at: now};
    repeatStroke.current = repeat;
    setRepeating(repeat);
    release.current = ended ? undefined : setTimeout(() => {
      repeatStroke.current = false; last.current = {key: '', at: 0}; setRepeating(false);
    }, 180);
  });
  // `requests` makes every move() observable: false→true on `driving` and an unchanged target coalesce within a frame, so a
  // jump to the offset the JS side believes it holds (a stale 0 while native sits lower) never reached scrollTo.
  // Return null when idle to avoid per-frame object allocations on the UI thread.
  useAnimatedReaction(() => driving.value ? {value: target.value, requests: requests.value} : null, next => {
    if (next) dispatchScrollTo(scrollRef, horizontal ? next.value : 0, horizontal ? 0 : next.value, false);
  }, [horizontal]);
  // Reconcile any unexpected native OS focus-scroll drift (Android requestChildRectangleOnScreen,
  // Kepler Volta focus-reveal, UIScrollView focus scroll) back to the exact anchored vertical target.
  useAnimatedReaction(
    () => !horizontal && isTV && alignment === 'start' && anchored.value && !animating.value
      ? {actual: offset.value, expected: settledTarget.value}
      : null,
    next => {
      if (next && Math.abs(next.actual - next.expected) > 1 && next.actual !== lastCorrectedOffset.value) {
        lastCorrectedOffset.value = next.actual;
        dispatchScrollTo(scrollRef, 0, next.expected, false);
      }
    },
    [alignment, horizontal, isTV],
  );
  const onScroll = useAnimatedScrollHandler(event => {offset.value = horizontal ? event.contentOffset.x : event.contentOffset.y;});
  const move = useCallback((next: number, immediate = false) => {
    if (!immediate && anchored.value && !animating.value && Math.abs(next - destination.current) < 1 && Math.abs(offset.value - next) < 1) {
      return;
    }
    destination.current = next;
    // Native focus and the destination move immediately; only the newly positioned
    // scrolling surface fades. Direct finger scrolling never enters this path.
    if (motion.reduce && Math.abs(next - offset.value) >= .5) {opacity.value = 0; opacity.value = withTiming(1, motion.timing());}
    settledTarget.value = next;
    anchored.value = true;
    lastCorrectedOffset.value = -1;
    requests.value += 1;
    driving.value = false;
    cancelAnimation(target);
    target.value = offset.value;
    driving.value = true;
    const animate = motion.transforms && !immediate;
    animating.value = animate;
    target.value = animate
      ? withTiming(next, motion.timing('slow', repeatStroke.current ? 'linear' : 'inOut'), finished => {
        'worklet';
        if (finished !== false && driving.value) {
          dispatchScrollTo(scrollRef, horizontal ? next : 0, horizontal ? 0 : next, false);
          animating.value = false;
          driving.value = false;
        } else if (finished !== false) {
          animating.value = false;
        }
      })
      : next;
  }, [anchored, animating, driving, horizontal, lastCorrectedOffset, motion, offset, opacity, requests, scrollRef, settledTarget, target]);
  const anchor = useCallback((start: number, size: number, viewport: number, extent: number, leading = 0, trailing = 0) => {
    move(alignment === 'start' ? Math.max(0, Math.min(Math.max(0, extent - viewport), start - leading))
      : anchoredOffset(start, size, viewport, offset.value, extent, leading, trailing));
  }, [alignment, move, offset]);
  const stop = useCallback(() => {
    driving.value = false;
    anchored.value = false;
    animating.value = false;
    lastCorrectedOffset.value = -1;
    cancelAnimation(target);
    cancelAnimation(opacity);
    opacity.value = 1;
  }, [anchored, animating, driving, lastCorrectedOffset, opacity, target]);
  const previouslyOwnedFocus = useRef(ownsFocus);
  useEffect(() => {
    const leftFocus = previouslyOwnedFocus.current && !ownsFocus;
    previouslyOwnedFocus.current = ownsFocus;
    // Only cancel an active scroll drive when leaving focus; cancelling on initial mount when
    // `ownsFocus` starts false would abort touch grids' initial scroll restoration scheduled in layout.
    if (leftFocus) {
      stop(); repeatStroke.current = false; setRepeating(false); last.current = {key: '', at: 0};
      if (release.current) clearTimeout(release.current);
    }
  }, [ownsFocus, stop]);
  const previousTransforms = useRef(motion.transforms);
  useEffect(() => {
    if (previousTransforms.current === motion.transforms) return;
    previousTransforms.current = motion.transforms;
    if (!motion.transforms && driving.value) {cancelAnimation(target); animating.value = false; settledTarget.value = destination.current; target.value = destination.current; opacity.value = 0; opacity.value = withTiming(1, motion.timing());}
    if (motion.transforms) {cancelAnimation(opacity); opacity.value = 1;}
  }, [animating, driving, motion, opacity, settledTarget, target]);
  useEffect(() => () => {stop(); if (release.current) clearTimeout(release.current);}, [stop]);
  return {scrollRef, scrollStyle, offset, onScroll, move, anchor, stop, repeating};
}

export {anchoredOffset as focusAnchorOffset} from './model';
