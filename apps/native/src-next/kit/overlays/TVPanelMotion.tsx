import React, {createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {StyleSheet, TVFocusGuideView, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withTiming, type SharedValue} from 'react-native-reanimated';
import {useMotion} from '../useMotion';
import {useNativeModalPresence} from './native-dismissal';
import {OverlayPaintProvider, useOverlayPaintMode, useOverlayPaintReturnCurrent, type OverlayPaintMode} from './OverlayPaintContext';

/** Retain presentation only. Controllers retire their actions as soon as they close. */
export function useTVPanelPresence<T>(value: T | undefined, scope: unknown) {
  const last = useRef<{value: T; scope: unknown} | undefined>(undefined);
  const latest = useRef(value); latest.current = value;
  const [present, setPresent] = useState(value !== undefined);
  useLayoutEffect(() => {
    if (value !== undefined) {last.current = {value, scope}; setPresent(true);}
  }, [value, scope]);
  const exited = useCallback(() => {
    // A reversed exit must not discard the new opening.
    if (latest.current !== undefined) return;
    last.current = undefined; setPresent(false);
  }, []);
  const retained = last.current;
  return {value: value ?? (present && retained && retained.scope === scope ? retained.value : undefined), open: value !== undefined, exited};
}

/** Completion ownership survives queued JS callbacks without extending any animation. */
export function useTVPresentationCompletion() {
  const generation = useRef(0);
  return useMemo(() => ({
    begin: () => ++generation.current,
    current: (ticket: number) => generation.current === ticket,
    cancel: (ticket: number) => {if (generation.current === ticket) generation.current++;},
  }), []);
}

type PanelModal = Readonly<{visible: boolean; onDismiss?: () => void; onShow?: () => void; key?: number}>;
type PanelMotion = {progress: SharedValue<number>; reduced: boolean; interactive: boolean; modal: PanelModal};
const Context = createContext<PanelMotion | undefined>(undefined);
export function useTVPanelInteractive() {return useContext(Context)?.interactive ?? true;}
const SHOWN: PanelModal = Object.freeze({visible: true});
/** A panel drawn as a native `Modal`: pass these as its `key`, `visible` and `onDismiss` (a `modal` TVPanelTransition). */
export function useTVPanelModal(): PanelModal {return useContext(Context)?.modal ?? SHOWN;}

/** One interruptible UI-thread path for every custom TV panel. A `modal` panel (its own native
 * `Modal`, useTVPanelModal) exits only once the platform reports the `Modal` gone (useNativeModalPresence). */
export function TVPanelTransition({open, onExited, modal = false, children}: {open: boolean; onExited: () => void; modal?: boolean; children: ReactNode}) {
  const motion = useMotion(), progress = useSharedValue(0), [landed, setLanded] = useState(false);
  const motionRef = useRef(motion); motionRef.current = motion;
  const exitRef = useRef(onExited); exitRef.current = onExited;
  const completion = useTVPresentationCompletion();
  // `out`: the slide out has ended and the panel's Modal is leaving.
  const [out, setOut] = useState(false), native = useNativeModalPresence(modal && !out);
  const finished = useCallback((ticket: number, arrived: boolean) => {
    if (!completion.current(ticket)) return;
    completion.cancel(ticket);
    setLanded(arrived);
    if (!arrived) {if (modal) setOut(true); else exitRef.current();}
  }, [completion, modal]);
  const finishedRef = useRef(finished); finishedRef.current = finished;
  useEffect(() => {if (out && !native.mounted) exitRef.current();}, [out, native.mounted]);
  const shown = useMemo(() => modal ? {visible: native.visible, onDismiss: native.onDismiss, onShow: native.onShow, key: native.key} : SHOWN, [modal, native.visible, native.onDismiss, native.onShow, native.key]);
  useEffect(() => {
    const ticket = completion.begin();
    setLanded(false);
    if (open) setOut(false);
    const currentMotion = motionRef.current;
    const duration = currentMotion.reduce ? 160 : open ? 320 : 240;
    const finish = (arrived: boolean) => finishedRef.current(ticket, arrived);
    // Bounded fallback timer ensures the panel always becomes interactive / completes exit even
    // if Reanimated's UI-thread completion callback is delayed or dropped during video decode stalls.
    const safetyTimer = setTimeout(() => finish(open), duration + 120);
    (safetyTimer as {unref?: () => void}).unref?.();
    progress.value = withTiming(open ? 1 : 0, {...currentMotion.timing(open ? 'slow' : 'quick', open ? 'out' : 'in'),
      duration}, done => {if (done) runOnJS(finish)(open);});
    return () => {clearTimeout(safetyTimer); completion.cancel(ticket); cancelAnimation(progress);};
  }, [open, progress, completion]);
  return <Context.Provider value={{progress, reduced: motion.reduce, interactive: open && landed, modal: shown}}>{children}</Context.Provider>;
}

export function TVPanelScrim({color = '#0710189e'}: {color?: string}) {
  const context = useContext(Context);
  const fade = useAnimatedStyle(() => ({opacity: context?.progress.value ?? 1}));
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, {backgroundColor: color}, fade]}/>;
}

/** An ancestor guide gates native admission until landing; it chooses no targets.
 * Keeps `autoFocus` (same rule as `CoveredLayer` §4.4.1): on tvOS a guide without `autoFocus` or
 * `destinations` leaves `isTVSelectable=false` when `focusable` flips `false -> true` without a layout
 * pass, keeping its mount-time `focusGuide` alive with `isUserInteractionEnabled=NO` and freezing D-pad
 * navigation inside the panel. On Android TV `autoFocus` keeps the wrapper a focus guide so
 * the container itself cannot steal focus when the chrome unmounts. */
export function TVPanelSlide({width, children, style}: {width: number; children: ReactNode; style?: StyleProp<ViewStyle>}) {
  const context = useContext(Context), interactive = context?.interactive ?? true;
  const parentPaint = useOverlayPaintMode(), parentReturnCurrent = useOverlayPaintReturnCurrent();
  const paintMode = useMemo<OverlayPaintMode>(() => Object.freeze({
    visible: parentPaint.visible,
    interactive: parentPaint.interactive && interactive,
    root: parentPaint.root,
  }), [parentPaint.visible, parentPaint.interactive, parentPaint.root, interactive]);
  const slide = useAnimatedStyle(() => ({opacity: context?.reduced ? context.progress.value : 1,
    transform: [{translateX: context && !context.reduced ? (1 - context.progress.value) * width : 0}]}));
  return <Animated.View pointerEvents={interactive ? 'box-none' : 'none'} accessibilityElementsHidden={!interactive}
    importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'} style={[{flex: 1}, style, slide]}>
    <TVFocusGuideView autoFocus focusable={interactive} style={{flex: 1}}>
      <OverlayPaintProvider mode={paintMode} returnCurrent={parentReturnCurrent}>{children}</OverlayPaintProvider>
    </TVFocusGuideView>
  </Animated.View>;
}
