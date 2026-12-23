import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Platform, View} from 'react-native';
import {Gesture} from 'react-native-gesture-handler';
import Animated, {cancelAnimation, runOnJS, runOnUI, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue, type WithSpringConfig} from 'react-native-reanimated';
import {type PlaybackFence} from '../../../../../packages/player-core/src/index';
import {Icon} from '../Icon';
import {useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {playerPostureCrossFadeMs} from '../../platform/layout/player-presentation';
import {currentMorphFence} from './morph-fence';
import {releaseDock, validRect} from './model';
import {alpha, dockStyles} from './visual';
import type {DockRect, PlayerMorphController} from './types';

export type PlayerMorphOptions = {
  docked: boolean;
  travel: number;
  fence?: PlaybackFence;
  /** Caller supplies the single animated ancestor around picture and chrome. */
  dockMotionHosted?: boolean;
  onRelease: (docked: boolean, fence: PlaybackFence, fromDocked: boolean) => void;
};

/** One continuous value is retargeted, including during a reversal. It is never reset to an endpoint. */
export function usePlayerMorph({docked, travel, fence, dockMotionHosted = false, onRelease}: PlayerMorphOptions): PlayerMorphController {
  const motion = useMotion();
  const progress = useSharedValue(docked ? 1 : 0), velocity = useSharedValue(0), dragging = useSharedValue(false), releaseVelocity = useSharedValue(0);
  const presentationGoal = useSharedValue(docked ? 1 : 0);
  const dockX = useSharedValue(0), dockFade = useSharedValue(1), dockTravelFade = useSharedValue(1);
  const origin = useSharedValue(0), span = useSharedValue(travel), lastTime = useSharedValue(0);
  const intent = useRef({fence, docked, epoch: 1, sourceChanged: false, previousFence: fence, previousDocked: docked});
  if (intent.current.docked !== docked || (intent.current.fence !== fence && !currentMorphFence(intent.current.fence, fence))) {
    const sourceChanged = !currentMorphFence(intent.current.fence, fence);
    intent.current = {
      fence, docked, epoch: intent.current.epoch + 1, sourceChanged,
      previousFence: intent.current.fence, previousDocked: intent.current.docked,
    };
  }
  const source = intent.current;
  // A brand-new source starting from idle, switching posture across sources (e.g. expanded video → docked song,
  // or docked song → expanded video), or clearing to idle snaps directly to its endpoint BEFORE layout-effect
  // publishers (ListeningCoverPublication / PlayerMorphPublication) expose this controller. That prevents a
  // newly tapped song from flashing progress=0 (full-screen audio backdrop) and springing 0→1 into the mini bar.
  const snapToGoal = source.fence === undefined || (source.sourceChanged && (source.previousFence === undefined || source.previousDocked !== source.docked));
  const epoch = useSharedValue(source.epoch), run = useSharedValue(0), started = useSharedValue(0);
  const animationRun = useSharedValue(0);
  const completed = useSharedValue<{epoch: number; run: number; animation: number; goal: number} | null>(null);
  const callback = useRef(onRelease), mounted = useRef(false), consumed = useRef(0);
  const gestureGoal = useRef<Readonly<{fence: PlaybackFence; docked: boolean}> | undefined>(undefined);
  callback.current = onRelease;
  const released = useCallback((target: boolean, original: PlaybackFence, version: number, gestureRun: number) => {
    const current = intent.current;
    if (!mounted.current || current.epoch !== version || epoch.value !== version || run.value !== gestureRun
      || consumed.current === gestureRun || !currentMorphFence(current.fence, original)) return;
    consumed.current = gestureRun;
    gestureGoal.current = {fence: original, docked: target};
    callback.current(target, original, current.docked);
  }, [epoch, run]);
  useEffect(() => {span.value = Math.max(1, travel);}, [travel, span]);
  const spring = useMemo(() => {
    const base = motion.spring('player');
    if (!base) return undefined;
    const physics = base as {stiffness?: number; damping?: number; mass?: number; reduceMotion?: WithSpringConfig['reduceMotion']};
    // Near-critically-damped crisp flight with no overshoot stall at the mini-player slot.
    return {
      stiffness: Math.max(physics.stiffness ?? 200, 320),
      damping: Math.max(physics.damping ?? 24, 34),
      mass: physics.mass ?? 1,
      overshootClamping: true,
      ...(physics.reduceMotion !== undefined ? {reduceMotion: physics.reduceMotion} : {}),
    };
  }, [motion]);
  const timing = useMemo(() => motion.timing(), [motion]);
  const completionFor = useCallback((goal: number) => {
    'worklet';
    const completion = {epoch: epoch.value, run: run.value, animation: ++animationRun.value, goal};
    completed.value = null;
    return (finished?: boolean) => {
      'worklet';
      if (finished && epoch.value >= completion.epoch && run.value === completion.run
        && animationRun.value === completion.animation && !dragging.value) completed.value = completion;
    };
  }, [epoch, run, animationRun, completed, dragging]);
  const request = useCallback((target: boolean, speed?: number) => {
    // Capture the ticket on UI after preceding source/goal retirement writes.
    runOnUI((goal: number, requestedSpeed?: number) => {
      'worklet';
      const inherited = Math.max(-2.6, Math.min(2.6, requestedSpeed ?? velocity.value));
      presentationGoal.value = goal;
      releaseVelocity.value = inherited;
      const finish = completionFor(goal);
      // Reanimated inherits the running spring's instantaneous velocity on retarget.
      progress.value = spring ? withSpring(goal, {...spring, velocity: inherited}, finish) : withTiming(goal, timing, finish);
    })(target ? 1 : 0, speed);
  }, [progress, velocity, releaseVelocity, spring, timing, completionFor, presentationGoal]);
  useLayoutEffect(() => {
    if (!snapToGoal) return;
    gestureGoal.current = undefined;
    const goal = source.docked ? 1 : 0;
    epoch.value = source.epoch; run.value++; dragging.value = false; completed.value = null;
    cancelAnimation(progress); cancelAnimation(dockX); cancelAnimation(dockFade);
    progress.value = goal;
    presentationGoal.value = goal;
    velocity.value = 0;
    releaseVelocity.value = 0;
    dockX.value = 0; dockFade.value = 1; dockTravelFade.value = 1;
  }, [snapToGoal, source, epoch, run, dragging, completed, progress, presentationGoal, velocity, releaseVelocity, dockX, dockFade, dockTravelFade]);
  useLayoutEffect(() => {
    if (snapToGoal) return;
    const releasedTarget = gestureGoal.current;
    gestureGoal.current = undefined;
    // A drag release already launched the spring on the UI thread toward this
    // exact goal. Keep that continuous flight instead of cancelling and restarting it.
    if (!source.sourceChanged && releasedTarget && releasedTarget.docked === source.docked
      && currentMorphFence(releasedTarget.fence, source.fence)) {
      epoch.value = source.epoch;
      return;
    }
    epoch.value = source.epoch; run.value++; dragging.value = false;
    cancelAnimation(progress); cancelAnimation(dockX); cancelAnimation(dockFade);
    dockX.value = 0; dockFade.value = 1; dockTravelFade.value = 1;
    request(source.docked);
  }, [snapToGoal, source, request, epoch, run, dragging, progress, dockX, dockFade, dockTravelFade]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false; epoch.value++; run.value++; dragging.value = false;
      cancelAnimation(progress); cancelAnimation(dockX); cancelAnimation(dockFade);
    };
  }, [epoch, run, dragging, progress, dockX, dockFade]);
  useAnimatedReaction(() => ({p: progress.value, completed: completed.value}), (value, previous) => {
    const now = performance.now(), elapsed = now - lastTime.value;
    const changed = previous === null || value.p !== previous.p, completion = value.completed;
    // A later completion corrects the last derivative; an earlier completion
    // is consumed by the endpoint reaction itself. Neither leaves stale speed.
    if (completion && epoch.value >= completion.epoch && completion.run === run.value
      && completion.animation === animationRun.value && !dragging.value && value.p === completion.goal) velocity.value = 0;
    else if (!dragging.value && previous !== null && changed && elapsed > 0 && elapsed < 100) velocity.value = (value.p - previous.p) * 1000 / elapsed;
    if (changed) lastTime.value = now;
  });
  const gestures = useMemo(() => {
    // RNGH mutates handler identity on attachment. Each physical detector gets
    // its own instance, even while the outgoing dock chrome remains mounted.
    const pan = (forDock: boolean, current?: SharedValue<boolean>, paintCurrent?: () => boolean) => {
      const releaseFromTarget = (target: boolean, original: PlaybackFence, version: number, gestureRun: number) => {
        let allowed = false;
        try {allowed = (!current || current.value) && (!paintCurrent || paintCurrent());} catch { /* Expired UI paint refuses only this gesture. */ }
        if (allowed) {released(target, original, version, gestureRun); return;}
        // A queued lift can outlive this exact page/paint target while the same
        // playback stays expanded. Cancel only its original UI run, never a new
        // source/gesture and never by writing a business transition.
        if (!mounted.current || intent.current !== source) return;
        runOnUI((originalEpoch: number, originalRun: number, goal: number) => {
          'worklet';
          if (epoch.value !== originalEpoch || run.value !== originalRun) return;
          run.value++; dragging.value = false; cancelAnimation(progress);
          presentationGoal.value = goal;
          const finish = completionFor(goal);
          progress.value = spring ? withSpring(goal, {...spring, velocity: velocity.value}, finish) : withTiming(goal, timing, finish);
        })(version, gestureRun, source.docked ? 1 : 0);
      };
      return Gesture.Pan().enabled(!!source.fence && source.docked === forDock).activeOffsetY([-10, 10]).failOffsetX([-12, 12])
      .onBegin(() => {
        if (current && !current.value || epoch.value !== source.epoch || source.docked !== forDock) return;
        run.value++; started.value = run.value;
        cancelAnimation(progress); origin.value = progress.value; dragging.value = true;
      })
      .onUpdate(event => {
        if (current && !current.value || !dragging.value || epoch.value !== source.epoch || started.value !== run.value) return;
        const value = origin.value + event.translationY / span.value;
        progress.value = value < 0 ? value * .18 : value > 1 ? 1 + (value - 1) * .18 : value;
        velocity.value = event.velocityY / span.value;
      })
      .onEnd((event, success) => {
        // RNGH calls onEnd(false) BEFORE onFinalize(false) for ACTIVE cancellation.
        if (!success || current && !current.value || !dragging.value || epoch.value !== source.epoch || started.value !== run.value || !source.fence) return;
        const target = releaseDock(progress.value, event.velocityY);
        const launchVelocity = Math.max(-2.6, Math.min(2.6, velocity.value));
        presentationGoal.value = target;
        dragging.value = false;
        releaseVelocity.value = launchVelocity;
        const finish = completionFor(target);
        progress.value = spring ? withSpring(target, {...spring, velocity: launchVelocity}, finish) : withTiming(target, timing, finish);
        runOnJS(releaseFromTarget)(target === 1, source.fence, source.epoch, started.value);
      })
      .onFinalize((_event, success) => {
        if ((!success || current && !current.value) && dragging.value && epoch.value === source.epoch && started.value === run.value) {
          run.value++; dragging.value = false; cancelAnimation(progress);
          presentationGoal.value = source.docked ? 1 : 0;
          const finish = completionFor(source.docked ? 1 : 0);
          progress.value = spring ? withSpring(source.docked ? 1 : 0, {...spring, velocity: velocity.value}, finish) : withTiming(source.docked ? 1 : 0, timing, finish);
        }
      });
    };
    return {gesture: pan(false), dockGesture: pan(true), chromeGesture: (enabled: boolean, current?: SharedValue<boolean>, paintCurrent?: () => boolean) => pan(false, current, paintCurrent).enabled(enabled && !!source.fence && !source.docked)};
  }, [progress, origin, dragging, span, velocity, releaseVelocity, spring, timing, released, source, epoch, run, started, completionFor, presentationGoal]);
  return useMemo(() => ({progress, velocity, dragging, releaseVelocity, presentationGoal, request, dockX, dockFade, dockTravelFade, dockMotionHosted, ...gestures}), [progress, velocity, dragging, releaseVelocity, presentationGoal, request, dockX, dockFade, dockTravelFade, dockMotionHosted, gestures]);
}

export type PlayerMorphProps = {
  controller: PlayerMorphController;
  fence?: PlaybackFence;
  docked: boolean;
  /** Picture in Picture shows the picture outside the app. */
  away?: boolean;
  fullFrame: DockRect;
  dockFrame: DockRect;
  /** The SAME child/native surface stays under this parent across every layout state. */
  children: React.ReactNode | ((context: PlayerSurfaceContext) => React.ReactNode);
  onPresentationChange?: (state: Readonly<{fence: PlaybackFence; docked: boolean; moving: boolean; hideSubtitles: boolean}>) => void;
  testID?: string;
};
export type PlayerSurfaceContext = Readonly<{active: boolean; bounds: DockRect; docked: boolean; moving: boolean; subtitlesVisible: boolean; surfaceActive: boolean}>;

const sameRect = (a: DockRect, b: DockRect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Only transforms/opacity move. Native SurfaceView bounds change once on settlement. */
export function PlayerMorph({controller, fence, docked, away = false, fullFrame, dockFrame, children, onPresentationChange, testID}: PlayerMorphProps) {
  const theme = useTheme(), motion = useMotion();
  const {progress, dragging, velocity} = controller;
  const [frame, setFrame] = useState(docked && validRect(dockFrame) ? dockFrame : fullFrame);
  const [movingFor, setMovingFor] = useState<PlaybackFence | undefined>(undefined);
  const moving = currentMorphFence(movingFor, fence);
  const full = useSharedValue(fullFrame), dock = useSharedValue(dockFrame), base = useSharedValue(frame);
  const target = useSharedValue(docked ? 1 : 0), surfaceFade = useSharedValue(fence ? 1 : 0);
  const active = useSharedValue(fence !== undefined), dragRun = useSharedValue(0), movingReportedRun = useSharedValue(-1);
  const targetFrame = docked && validRect(dockFrame) ? dockFrame : fullFrame;
  const lifetime = useRef({fence, docked, frame: targetFrame});
  if (lifetime.current.docked !== docked || !sameRect(lifetime.current.frame, targetFrame)
    || (lifetime.current.fence !== fence && !currentMorphFence(lifetime.current.fence, fence))) lifetime.current = {fence, docked, frame: targetFrame};
  const transition = lifetime.current;
  const settledTransition = useRef(transition), settledDragRun = useRef(0), wasMoving = useRef(false), mounted = useRef(false);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false; cancelAnimation(surfaceFade);};}, [surfaceFade]);
  const currentFence = useRef(fence), previousFence = useRef<PlaybackFence | undefined>(undefined);
  currentFence.current = fence;
  useLayoutEffect(() => {
    // Sync the transform baseline and endpoints atomically with the committed layout
    // so settling or refining dock/expanded bounds never flashes 1 frame of stale geometry.
    if (validRect(frame)) base.value = frame;
    if (validRect(fullFrame)) full.value = fullFrame;
    if (validRect(dockFrame)) dock.value = dockFrame;
    target.value = docked ? 1 : 0;
  }, [frame, base, fullFrame, dockFrame, full, dock, docked, target]);
  useEffect(() => {
    if (fence === undefined && previousFence.current === undefined || currentMorphFence(previousFence.current, fence)) return;
    previousFence.current = fence;
    active.value = fence !== undefined;
    cancelAnimation(surfaceFade);
    setMovingFor(undefined); wasMoving.current = false; settledTransition.current = transition; settledDragRun.current = dragRun.value;
    surfaceFade.value = fence ? 1 : 0;
    // A new source starts at its own actual layout; an idle gap retains no previous fence.
    const nextFrame = docked && validRect(dockFrame) ? dockFrame : fullFrame;
    if (validRect(nextFrame)) setFrame(nextFrame);
  }, [fence, docked, dockFrame, fullFrame, active, surfaceFade, transition, dragRun]);
  const settle = useCallback((value: number, observedDragRun: number) => {
    if (!mounted.current || lifetime.current !== transition || !currentMorphFence(currentFence.current, fence)
      || dragging.value || dragRun.value !== observedDragRun) return;
    const finalFrame = value === 1 ? dockFrame : fullFrame;
    if (!validRect(finalFrame)) return;
    const previous = settledTransition.current;
    const geometryOnly = previous.docked === transition.docked && currentMorphFence(previous.fence, transition.fence) && !sameRect(previous.frame, transition.frame);
    setFrame(prev => prev.x === finalFrame.x && prev.y === finalFrame.y && prev.width === finalFrame.width && prev.height === finalFrame.height ? prev : finalFrame);
    setMovingFor(undefined);
    // Reduced layout settles immediately, before its progress timing finishes.
    // That timing's intermediate samples must not re-arm its consumed fade;
    // a genuine new drag can still fade once on return to the same goal.
    // Normal-motion expand/collapse already morphed continuously to finalFrame,
    // so keep opacity at 1 instead of blinking to 0 on iOS settlement.
    if (settledTransition.current !== transition || (motion.reduce ? settledDragRun.current !== observedDragRun : wasMoving.current)) {
      const fade = geometryOnly ? {...motion.timing(), duration: playerPostureCrossFadeMs} : motion.timing();
      const needsCrossFade = Platform.OS !== 'android' && (geometryOnly ? !motion.reduce && !docked : motion.reduce);
      if (!needsCrossFade) {
        cancelAnimation(surfaceFade); surfaceFade.value = 1;
      } else {
        cancelAnimation(surfaceFade);
        surfaceFade.value = 0;
        surfaceFade.value = withTiming(1, fade);
      }
    }
    settledTransition.current = transition; settledDragRun.current = observedDragRun; wasMoving.current = false;
  }, [fence, docked, fullFrame, dockFrame, surfaceFade, motion, transition, dragging, dragRun]);
  const updateMoving = useCallback((value: boolean, observedDragRun: number) => {
    if (mounted.current && lifetime.current === transition && currentMorphFence(currentFence.current, fence) && dragRun.value === observedDragRun) {
      wasMoving.current = value; setMovingFor(value ? fence : undefined);
    }
  }, [fence, transition, dragRun]);
  useEffect(() => {
    if (motion.reduce && !dragging.value) settle(docked ? 1 : 0, dragRun.value);
  }, [docked, motion.reduce, dragging, settle, dragRun, frame, transition]);
  useEffect(() => {
    // A fold/rotation can change only geometry while progress is already at
    // its goal. It must settle the existing native view without a new source,
    // drag or dock transition. Active drags settle through the reaction below.
    const goal = docked ? 1 : 0;
    if (dragging.value || !motion.reduce && (Math.abs(progress.value - goal) >= .002 || Math.abs(velocity.value) >= .02)) return;
    settle(goal, dragRun.value);
  }, [transition, docked, fence, frame, dragging, progress, velocity, settle, dragRun, motion.reduce]);
  useAnimatedReaction(() => ({active: active.value, p: progress.value, v: velocity.value, drag: dragging.value, goal: target.value}), (now, previous) => {
    if (!now.active) return;
    const beganDrag = now.drag && !previous?.drag;
    if (beganDrag) dragRun.value++;
    const displaced = Math.abs(now.p - now.goal) >= .002;
    const settled = !now.drag && !displaced && Math.abs(now.v) < .02;
    const wasSettled = previous && !previous.drag && Math.abs(previous.p - previous.goal) < .002 && Math.abs(previous.v) < .02;
    if (settled && !wasSettled) {
      movingReportedRun.value = -1;
      runOnJS(settle)(now.goal, dragRun.value);
    } else if (!settled && displaced && (wasSettled || (now.drag && movingReportedRun.value !== dragRun.value))) {
      movingReportedRun.value = dragRun.value;
      runOnJS(updateMoving)(true, dragRun.value);
    }
  }, [settle, updateMoving, dragRun, movingReportedRun]);
  useEffect(() => {if (fence && currentMorphFence(currentFence.current, fence)) onPresentationChange?.({fence, docked, moving, hideSubtitles: docked || moving});}, [fence, docked, moving, onPresentationChange]);
  const interpolateFrame = () => {
    'worklet';
    // Clamp non-drag spring progress so overshoot never pushes the collapsed video
    // below the mini-player bar or shrinks it smaller than the thumbnail slot.
    const p = dragging.value ? progress.value : Math.max(0, Math.min(1, progress.value));
    return {x: full.value.x + (dock.value.x - full.value.x) * p, y: full.value.y + (dock.value.y - full.value.y) * p,
      width: full.value.width + (dock.value.width - full.value.width) * p, height: full.value.height + (dock.value.height - full.value.height) * p};
  };
  const surfaceStyle = useAnimatedStyle(() => {
    const rect = interpolateFrame();
    const transform = (motion.transforms || dragging.value) && Platform.OS !== 'android';
    const bw = Math.max(1, base.value.width), bh = Math.max(1, base.value.height);
    const p = Math.max(0, Math.min(1, progress.value));
    // Preserve picture aspect ratio with uniform scale during flight (no landscape squash/snap)
    // and smoothly interpolate corner radius to match the docked 7 pt thumbnail slot.
    const scale = Math.max(0.05, Math.min(rect.width / bw, rect.height / bh));
    return {
      opacity: surfaceFade.value,
      ...(transform ? {borderRadius: (7 * p) / scale} : {}),
      transform: transform ? [{translateX: rect.x - base.value.x + (rect.width - base.value.width) / 2}, {translateY: rect.y - base.value.y + (rect.height - base.value.height) / 2}, {scale}] : [],
    };
  });
  // Picture in Picture has taken the picture out of the app and the dock with it: the tile it left would be a black box that
  // answers nothing. It is only made invisible, so the player keeps its view and the picture has a place to return to.
  // Android SurfaceView punches a native composition hole even beneath an alpha-zero
  // ancestor. Hide the idle host from native layout while retaining the SAME child.
  return <View testID={testID} pointerEvents="none" accessibilityElementsHidden={!fence} importantForAccessibility={fence ? 'auto' : 'no-hide-descendants'} style={[dockStyles.fill, {zIndex: theme.layers.player + 1, display: fence ? 'flex' : 'none', opacity: away && docked ? 0 : 1}]}>
    <Animated.View style={[{position: 'absolute', left: frame.x, top: frame.y, width: frame.width, height: frame.height, overflow: 'hidden', borderRadius: docked && !moving ? 7 : 0, backgroundColor: theme.colors.shadow}, surfaceStyle]}>
      {typeof children === 'function' ? children({active: fence !== undefined, bounds: {x: 0, y: 0, width: frame.width, height: frame.height}, docked, moving,
        subtitlesVisible: fence !== undefined && !docked && !moving, surfaceActive: fence !== undefined}) : children}
      {fence && docked && !moving && <View style={[dockStyles.expand, {backgroundColor: alpha(theme.colors.dim, .62)}]}><Icon name="i-full" size={11}/></View>}
    </Animated.View>
  </View>;
}
