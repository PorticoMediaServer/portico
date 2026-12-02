import {useEffect, useRef, useState} from 'react';
import {cancelAnimation, useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {useOverlayPaintMode} from '../overlays/OverlayPaintContext';
import {contentFadeDuration} from '../states/loading-boundary-model';
import {skeletonTiming} from '../states/model';
import {useMotion} from '../useMotion';

/** TV views at opacity 0 cannot receive tvOS focus; match TitleFrame's non-zero floor. */
const tvArrivalFloor = 0.03;

/** Quiet loading window + smooth content arrival for frames (`BrowseFrame`, `TitleFrame`):
 * - Already-loaded / cached mount (`loading === false`): immediate, no quiet wait, no fade.
 * - Loading mount or reload cycle: stay quiet for `skeletonTiming.delayMs` (300 ms) before
 *   mounting skeleton blocks so fast loads never flash half-faded placeholders.
 * - Loading -> loaded transition: fade arriving content over 180 ms (160 ms linear under
 *   reduced motion) using a UI-thread Reanimated timing. */
export function useFrameLoading(loading: boolean, isTV: boolean) {
  const motion = useMotion(), paint = useOverlayPaintMode();
  const [quietCycle, setQuietCycle] = useState(0);
  const [revealedCycle, setRevealedCycle] = useState(-1);
  const [prevLoading, setPrevLoading] = useState(loading);
  if (prevLoading !== loading) {
    setPrevLoading(loading);
    if (loading) setQuietCycle(cycle => cycle + 1);
  }
  const wasLoading = useRef(loading);
  const opacity = useSharedValue(loading ? (isTV ? tvArrivalFloor : 0) : 1);

  useEffect(() => {
    if (!loading || !paint.interactive) return;
    let live = true;
    const timer = setTimeout(() => {if (live) setRevealedCycle(quietCycle);}, skeletonTiming.delayMs);
    return () => {live = false; clearTimeout(timer);};
  }, [loading, quietCycle, paint.interactive]);

  useEffect(() => {
    if (loading) {
      wasLoading.current = true;
      cancelAnimation(opacity);
      opacity.value = isTV ? tvArrivalFloor : 0;
      return;
    }
    if (!wasLoading.current) return;
    wasLoading.current = false;
    if (!paint.interactive) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = isTV ? tvArrivalFloor : 0;
    const base = motion.timing('standard');
    opacity.value = withTiming(1, {...base, duration: contentFadeDuration(motion.reduce, 180, base.duration)});
    return () => cancelAnimation(opacity);
  }, [loading, isTV, motion, opacity, paint.interactive]);

  const arrivalStyle = useAnimatedStyle(() => ({opacity: opacity.value}));
  return {showSkeleton: loading && revealedCycle === quietCycle, arrivalStyle};
}
