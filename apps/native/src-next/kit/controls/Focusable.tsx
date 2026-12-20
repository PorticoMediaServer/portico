import React, {forwardRef, useEffect, useRef, useState} from 'react';
import {Platform, Pressable, StyleSheet, View, type PressableProps, type PressableStateCallbackType, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {fieldSpec, focusSpec} from '@portico/design';
import {useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {colorAlpha, focusScale, type FocusKind} from './control-model';
import {useFocusedMenu} from './useFocusedMenu';
import {useOverlayPaintMode} from '../overlays/OverlayPaintContext';
import {useInTopLayer} from '../overlays/OverlayHost';
import {useCovered, useFocusTarget, useLayerCovered} from '../focus';
import {useNativeObservation} from '../dev-observation';
import {focusFromTouch, noteTouch} from './touch-focus';

export type ControlState = PressableStateCallbackType & {focused: boolean; hovered: boolean};
export type FocusableProps = Omit<PressableProps, 'children' | 'hasTVPreferredFocus'> & {
  /** TV: take focus once when this becomes true (TV-FOCUS-REVIEW step 4). Never while the control is covered. */
  preferredFocus?: boolean;
  children?: React.ReactNode | ((state: ControlState) => React.ReactNode);
  focusId?: string;
  /** TV read-only/pending choices remain focus stops while commands are disabled. */
  focusableWhenDisabled?: boolean;
  focusKind?: FocusKind;
  focusRadius?: number;
  focusInset?: boolean;
  /** Custom face/art layers may draw the focus look from the real render-prop state. */
  focusTreatment?: 'default' | 'none';
  /** A card family may have its own authored TV focus scale. */
  focusScale?: number;
  /** A specifically drawn press may override the ordinary quick press. */
  pressDurationMs?: number;
  pressScale?: number;
  /** Same context action for touch/Apple long press and Android TV Menu-up. */
  onLongPressAction?: () => void;
  /** The name and localized label of that same action for assistive technology. */
  longPressAccessibilityAction?: {name: string; label: string};
};

type PressableStyleAdapterProps = Omit<PressableProps, 'style'> & {
  style?: StyleProp<ViewStyle>;
  pressableStyleInput?: PressableProps['style'];
  observeResolvedStyle?: (style: ViewStyle | undefined) => void;
  /** Forwarded to Vega Kepler's Pressable shim without using native hasTVPreferredFocus. */
  preferredFocus?: boolean;
};

// Reanimated 4.6 turns its style prop into an array, including functions.
// Resolve caller styles inside the real Pressable so its native render state
// still drives them, while Reanimated animates that same forwarded host ref.
// Static styles stay on Reanimated's style prop for animated-handle discovery.
const PressableStyleAdapter = forwardRef<View, PressableStyleAdapterProps>(function PressableStyleAdapter({
  style, pressableStyleInput, observeResolvedStyle, preferredFocus, ...props
}, ref) {
  const extraProps = preferredFocus ? ({preferredFocus: true} as Record<string, unknown>) : undefined;
  return <Pressable {...props} {...extraProps} ref={ref}
    style={state => {
      const resolved = [typeof pressableStyleInput === 'function' ? pressableStyleInput(state) : pressableStyleInput, style];
      observeResolvedStyle?.(StyleSheet.flatten(resolved));
      return resolved;
    }} />;
});
const AnimatedPressable = Animated.createAnimatedComponent(PressableStyleAdapter);

// The Android line (round 8): no ring for focus that a touch handed over. The rule is `./touch-focus`; it is
// re-exported here so a part with its own Pressable calls it from the kit `Focusable`'s module.
export {focusFromTouch, noteTouch};

/** Lite-tier Focusable (1 GiB Vega sticks): zero Reanimated shared values, mappers, or AnimatedViews. */
export const LiteFocusable = forwardRef<View, FocusableProps>(function LiteFocusable({
  children, style, disabled, focusable, focusableWhenDisabled, preferredFocus = false, onPress, onAccessibilityAction, onAccessibilityTap, onMagicTap, focusId, testID, focusKind = 'button', focusRadius = 10,
  focusInset = false, focusTreatment = 'default', focusScale: focusedScale, pressDurationMs: _pressDurationMs, pressScale, onFocus, onBlur, onHoverIn, onHoverOut, onPressIn, onPressOut, onLongPress,
  onLongPressAction, longPressAccessibilityAction, accessibilityActions, accessibilityState, ...props
}, ref) {
  const {isTV, colors, layers, column: platform} = useTheme();
  const motion = useMotion(), paint = useOverlayPaintMode();
  const retainDisabledFocus = isTV && focusableWhenDisabled === true && paint.interactive;
  const nativeDisabled = !paint.interactive || disabled && !retainDisabledFocus;
  const covered = useCovered(), layerCovered = useLayerCovered(), inert = !paint.interactive || covered;
  const {waiting, preferred: preferredTarget, ...binding} = useFocusTarget({focusId, testID, disabled: nativeDisabled || focusable === false, ref, preferred: isTV && preferredFocus, preferredBlocked: inert});
  const accessibilityRole = props.accessibilityRole ?? (onPress ? 'button' : undefined);
  const observation = useNativeObservation<View>({kind: 'view', semanticId: binding.testID, role: accessibilityRole,
    flattenedStyle: typeof __DEV__ !== 'undefined' && __DEV__ && typeof style !== 'function' ? StyleSheet.flatten(style) : undefined,
    declaredStyleComplete: typeof style !== 'function'}, binding.ref);
  const [nativeFocused, setNativeFocused] = useState(false);
  const setFocused = (next: boolean) => setNativeFocused(next && !focusFromTouch(isTV));
  const focusBlocked = nativeDisabled || focusable === false || inert;
  useEffect(() => {if (focusBlocked) setNativeFocused(false);}, [focusBlocked]);
  const topLayer = useInTopLayer(isTV), focused = nativeFocused && !focusBlocked && (!isTV || topLayer);
  const [hovered, setHovered] = useState(false);
  const [pressedState, setPressedState] = useState(false);

  const inner = isTV && focusKind === 'row' && !focusInset && focusTreatment === 'default';
  const activeFocus = focused && (!disabled || retainDisabledFocus);
  const allowGlow = isTV && motion.effects?.glow !== false;
  useFocusedMenu(isTV, focused, disabled || inert, waiting || inert ? undefined : onLongPressAction);

  const canTransform = motion.transforms && focusTreatment === 'default';
  const targetScale = canTransform && !inner && activeFocus ? focusedScale ?? focusScale(focusKind, isTV) : 1;
  const pressFactor = isTV && pressScale === undefined ? 0 : 1 - (pressScale ?? .97);
  const currentScale = canTransform ? targetScale * (1 - (pressedState ? pressFactor : 0)) : 1;
  const offset = focusInset ? 0 : focusSpec.offsetOuter[platform] + focusSpec.ringWidth[platform];

  const declaredEdges = Object.fromEntries((['nextFocusUp', 'nextFocusDown', 'nextFocusLeft', 'nextFocusRight'] as const)
    .flatMap(key => props[key] == null && binding[key] != null ? [[key, binding[key]]] : []));
  return <PressableStyleAdapter {...binding} {...props} {...declaredEdges} preferredFocus={preferredTarget} testID={binding.testID} ref={observation.ref} disabled={nativeDisabled} focusable={nativeDisabled || layerCovered ? false : focusable}
    accessibilityRole={accessibilityRole}
    accessibilityActions={longPressAccessibilityAction && onLongPressAction
      ? [...(accessibilityActions ?? []).filter(action => action.name !== longPressAccessibilityAction.name), ...(waiting ? [] : [longPressAccessibilityAction])] : accessibilityActions}
    onPress={disabled || inert ? undefined : onPress} onAccessibilityAction={disabled || inert ? undefined : event => {
      if (longPressAccessibilityAction && onLongPressAction && event.nativeEvent.actionName === longPressAccessibilityAction.name) {if (!waiting) onLongPressAction();}
      else onAccessibilityAction?.(event);
    }}
    onAccessibilityTap={disabled || inert ? undefined : onAccessibilityTap} onMagicTap={disabled || inert ? undefined : onMagicTap}
    accessibilityState={{...accessibilityState, disabled: !!disabled || accessibilityState?.disabled}}
    tvParallaxProperties={{...props.tvParallaxProperties, enabled: false}}
    onFocus={event => {setFocused(true); if (inert) return; binding.onFocus(); onFocus?.(event); observation.recordFocus(event, true);}}
    onBlur={event => {setFocused(false); setPressedState(false); if (!paint.interactive) return; binding.onBlur(); onBlur?.(event); observation.recordFocus(event, false);}}
    onHoverIn={event => {if (inert) return; setHovered(true); onHoverIn?.(event);}}
    onHoverOut={event => {if (!paint.interactive) return; setHovered(false); onHoverOut?.(event);}}
    onPressIn={disabled || inert ? undefined : event => {noteTouch(); setPressedState(true); onPressIn?.(event);}}
    onPressOut={disabled || inert ? undefined : event => {setPressedState(false); onPressOut?.(event);}}
    onLongPress={disabled || waiting || inert || (!onLongPressAction && !onLongPress) ? undefined : event => {onLongPressAction?.(); onLongPress?.(event);}}
    pressableStyleInput={typeof style === 'function' ? style : undefined}
    observeResolvedStyle={typeof __DEV__ !== 'undefined' && __DEV__ ? observation.recordDeclaredStyle : undefined}
    style={[typeof style === 'function' ? undefined : style, {zIndex: focused ? layers.tvFocus : undefined}, currentScale !== 1 ? {transform: [{scale: currentScale}]} : undefined]}>
    {(state: PressableStateCallbackType) => <>
      {activeFocus && inner ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.ring, ringEdges(0), {borderRadius: focusRadius}]}>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, backgroundColor: colorAlpha(colors.text, focusSpec.rowFillAlpha)}]}/>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv + focusSpec.offsetOuter.tv, borderColor: colors.ink}]}/>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv, borderColor: colors.focus, ...(allowGlow ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {})}]}/>
      </View> : null}
      {activeFocus && focusTreatment === 'default' && isTV && !focusInset && !inner ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-focusSpec.offsetOuter.tv), {borderRadius: focusRadius + focusSpec.offsetOuter.tv,
          borderWidth: focusSpec.offsetOuter.tv, borderColor: colors.ink}]} /> : null}
      {activeFocus && focusTreatment === 'default' && !inner ? <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-offset), {borderRadius: focusRadius + offset,
          borderWidth: focusSpec.ringWidth[platform], borderColor: colors.focus,
          ...(allowGlow && (focusKind !== 'field' || fieldSpec.focusGlow) ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {})}]} /> : null}
      {typeof children === 'function' ? children({...state, pressed: disabled || inert ? false : state.pressed, focused, hovered}) : children}
    </>}
  </PressableStyleAdapter>;
});

/** Full-tier Focusable: Reanimated focus scale & halo transitions with primitive worklet captures. */
const FullFocusable = forwardRef<View, FocusableProps>(function FullFocusable({
  children, style, disabled, focusable, focusableWhenDisabled, preferredFocus = false, onPress, onAccessibilityAction, onAccessibilityTap, onMagicTap, focusId, testID, focusKind = 'button', focusRadius = 10,
  focusInset = false, focusTreatment = 'default', focusScale: focusedScale, pressDurationMs, pressScale, onFocus, onBlur, onHoverIn, onHoverOut, onPressIn, onPressOut, onLongPress,
  onLongPressAction, longPressAccessibilityAction, accessibilityActions, accessibilityState, ...props
}, ref) {
  const {isTV, colors, layers, column: platform} = useTheme();
  const motion = useMotion(), paint = useOverlayPaintMode();
  const retainDisabledFocus = isTV && focusableWhenDisabled === true && paint.interactive;
  const nativeDisabled = !paint.interactive || disabled && !retainDisabledFocus;
  const covered = useCovered(), layerCovered = useLayerCovered(), inert = !paint.interactive || covered;
  const {waiting, preferred: _preferredTarget, ...binding} = useFocusTarget({focusId, testID, disabled: nativeDisabled || focusable === false, ref, preferred: isTV && preferredFocus, preferredBlocked: inert});
  const accessibilityRole = props.accessibilityRole ?? (onPress ? 'button' : undefined);
  const observation = useNativeObservation<View>({kind: 'view', semanticId: binding.testID, role: accessibilityRole,
    flattenedStyle: typeof __DEV__ !== 'undefined' && __DEV__ && typeof style !== 'function' ? StyleSheet.flatten(style) : undefined,
    declaredStyleComplete: typeof style !== 'function'}, binding.ref);
  const [nativeFocused, setNativeFocused] = useState(false);
  const setFocused = (next: boolean) => setNativeFocused(next && !focusFromTouch(isTV));
  // W-9 (2eec0520): under a covered layer a control is inert. Under a layer a route or the player covers it is also natively
  // not focusable: that layer can never hold or take focus. Before that, the covered Music library kept native
  // focus under a music page on Android TV and the remote's keys went nowhere. Under a page `Modal` (`CoveredSignal`) it stays
  // focusable: blocking there would move tvOS focus (D7). A control still focused as it is covered draws no ring. Blur is
  // still recorded so no stale ring returns.
  // The ring is derived from native focus alone: every native focus and blur is recorded, and the ring shows only
  // while native focus is here, on a live (interactive, uncovered) control. It can never show where focus is not.
  // R1, TV: only the top layer draws a ring (`useInTopLayer`); a control left focused under an open sheet draws none.
  const topLayer = useInTopLayer(isTV), focused = nativeFocused && !inert && (!isTV || topLayer);
  const [hovered, setHovered] = useState(false);
  const scale = useSharedValue(1);
  const pressed = useSharedValue(0);
  const halo = useSharedValue(0);

  // R1: ONE TV focus look, the ring with its gap and glow. A row (settings, panel, menu and queue rows, a nav entry) sits
  // inside a card or a column that clips, so it draws that same ring inside its own edges, over the focus fill, and does
  // not grow: a ring drawn outside it, or a row grown past its card, was cut to a line along one edge (r7 S1).
  const inner = isTV && focusKind === 'row' && !focusInset && focusTreatment === 'default';
  const activeFocus = focused && (!disabled || retainDisabledFocus);
  // Native focus draws with quick/out tokens. Skip no-op animations on mount.
  const prevTargets = useRef({scale: 1, halo: 0});
  useEffect(() => {
    const nextScale = motion.transforms && focusTreatment === 'default' && !inner && activeFocus ? focusedScale ?? focusScale(focusKind, isTV) : 1;
    const nextHalo = activeFocus ? 1 : 0;
    if (nextScale !== prevTargets.current.scale) {
      prevTargets.current.scale = nextScale;
      scale.value = motion.transforms && focusTreatment === 'default' && !inner ? withTiming(nextScale, motion.timing('quick')) : 1;
    }
    if (nextHalo !== prevTargets.current.halo) {
      prevTargets.current.halo = nextHalo;
      halo.value = withTiming(nextHalo, motion.timing('quick'));
    }
  }, [activeFocus, isTV, focusKind, focusTreatment, focusedScale, motion, scale, halo, inner]);
  // Lazy-mount focus rings on first focus so touch controls and never-focused TV controls avoid
  // mounting hidden Animated.View ring and boxShadow glow layers.
  const everFocused = useRef(focused);
  if (focused) everFocused.current = true;
  const allowGlow = isTV && motion.effects?.glow !== false;
  useFocusedMenu(isTV, focused, disabled || inert, waiting || inert ? undefined : onLongPressAction);

  // Extract primitive flags so the worklet closure never captures/serializes the `motion` object.
  const canTransform = motion.transforms && focusTreatment === 'default';
  const pressFactor = isTV && pressScale === undefined ? 0 : 1 - (pressScale ?? .97);
  const animated = useAnimatedStyle(() => ({transform: [{scale: canTransform ? scale.value * (1 - pressed.value * pressFactor) : 1}]}));
  const ring = useAnimatedStyle(() => ({opacity: halo.value}));
  const offset = focusInset ? 0 : focusSpec.offsetOuter[platform] + focusSpec.ringWidth[platform];

  // A caller's explicit next-focus wins, but an absent one (`nextFocusLeft={undefined}` passed through a wrapper such as
  // SettingsRow) must not erase the region's declared edge: it did, and Left from a TV Settings row fell to geometry
  // and landed on the search field (small fault 22).
  const declaredEdges = Object.fromEntries((['nextFocusUp', 'nextFocusDown', 'nextFocusLeft', 'nextFocusRight'] as const)
    .flatMap(key => props[key] == null && binding[key] != null ? [[key, binding[key]]] : []));
  return <AnimatedPressable {...binding} {...props} {...declaredEdges} testID={binding.testID} ref={observation.ref} disabled={nativeDisabled} focusable={nativeDisabled || layerCovered ? false : focusable}
    accessibilityRole={accessibilityRole}
    accessibilityActions={longPressAccessibilityAction && onLongPressAction
      ? [...(accessibilityActions ?? []).filter(action => action.name !== longPressAccessibilityAction.name), ...(waiting ? [] : [longPressAccessibilityAction])] : accessibilityActions}
    onPress={disabled || inert ? undefined : onPress} onAccessibilityAction={disabled || inert ? undefined : event => {
      if (longPressAccessibilityAction && onLongPressAction && event.nativeEvent.actionName === longPressAccessibilityAction.name) {if (!waiting) onLongPressAction();}
      else onAccessibilityAction?.(event);
    }}
    onAccessibilityTap={disabled || inert ? undefined : onAccessibilityTap} onMagicTap={disabled || inert ? undefined : onMagicTap}
    accessibilityState={{...accessibilityState, disabled: !!disabled || accessibilityState?.disabled}}
    tvParallaxProperties={{...props.tvParallaxProperties, enabled: false}}
    onFocus={event => {setFocused(true); if (inert) return; binding.onFocus(); onFocus?.(event); observation.recordFocus(event, true);}}
    // W-9 (2eec0520): a blur always clears this control's own ring, even while its paint is not interactive (a
    // page arriving or leaving), or the ring stayed drawn on a control native focus had already left. Only the
    // registry and the caller's callback stay gated, as they were.
    onBlur={event => {setFocused(false); pressed.value = 0; if (!paint.interactive) return; binding.onBlur(); onBlur?.(event); observation.recordFocus(event, false);}}
    onHoverIn={event => {if (inert) return; setHovered(true); onHoverIn?.(event);}}
    onHoverOut={event => {if (!paint.interactive) return; setHovered(false); onHoverOut?.(event);}}
    onPressIn={disabled || inert ? undefined : event => {noteTouch(); pressed.value = withTiming(1, {...motion.timing('quick'), ...(pressDurationMs !== undefined && !motion.reduce ? {duration: pressDurationMs} : {})}); onPressIn?.(event);}}
    onPressOut={disabled || inert ? undefined : event => {pressed.value = withTiming(0, {...motion.timing('quick'), ...(pressDurationMs !== undefined && !motion.reduce ? {duration: pressDurationMs} : {})}); onPressOut?.(event);}}
    onLongPress={disabled || waiting || inert || (!onLongPressAction && !onLongPress) ? undefined : event => {onLongPressAction?.(); onLongPress?.(event);}}
    pressableStyleInput={typeof style === 'function' ? style : undefined}
    observeResolvedStyle={typeof __DEV__ !== 'undefined' && __DEV__ ? observation.recordDeclaredStyle : undefined}
    style={[typeof style === 'function' ? undefined : style, {zIndex: focused ? layers.tvFocus : undefined}, animated]}>
    {(state: PressableStateCallbackType) => <>
      {everFocused.current && inner ? <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.ring, ringEdges(0), {borderRadius: focusRadius}, ring]}>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, backgroundColor: colorAlpha(colors.text, focusSpec.rowFillAlpha)}]}/>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv + focusSpec.offsetOuter.tv, borderColor: colors.ink}]}/>
        <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv, borderColor: colors.focus, ...(allowGlow ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {})}]}/>
      </Animated.View> : null}
      {everFocused.current && focusTreatment === 'default' && isTV && !focusInset && !inner ? <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-focusSpec.offsetOuter.tv), {borderRadius: focusRadius + focusSpec.offsetOuter.tv,
          borderWidth: focusSpec.offsetOuter.tv, borderColor: colors.ink}, ring]} /> : null}
      {everFocused.current && focusTreatment === 'default' && !inner ? <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-offset), {borderRadius: focusRadius + offset,
          borderWidth: focusSpec.ringWidth[platform], borderColor: colors.focus,
          ...(allowGlow && (focusKind !== 'field' || fieldSpec.focusGlow) ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {})}, ring]} /> : null}
      {typeof children === 'function' ? children({...state, pressed: disabled || inert ? false : state.pressed, focused, hovered}) : children}
    </>}
  </AnimatedPressable>;
});

const isKepler = (Platform as {OS?: string} | undefined)?.OS === 'kepler';

/** The platform moves focus; this primitive only draws it and owns its Menu registration.
 * Lite-tier devices (Vega OS and low-RAM/low-core Android devices with `motion.lite`) render
 * `LiteFocusable` directly to avoid Reanimated shared values and worklet overhead per control. */
export const Focusable = isKepler
  ? LiteFocusable
  : forwardRef<View, FocusableProps>(function Focusable(props, ref) {
      const motion = useMotion();
      return motion.lite ? <LiteFocusable {...props} ref={ref}/> : <FullFocusable {...props} ref={ref}/>;
    });

const styles = StyleSheet.create({ring: {position: 'absolute'}});
/** Explicit top/right/bottom/left edges (never CSS `inset:` shorthand) so Vega Kepler (RN 0.72) renders rings identically to tvOS and Android TV. */
function ringEdges(value: number): ViewStyle {
  const edge = value === 0 ? 0 : value;
  return {top: edge, right: edge, bottom: edge, left: edge};
}
/** The TV focus glow from the token. `boxShadow` draws on tvOS, Android TV and Vega alike;
 * the iOS-only `shadow*` props left every Android-based TV without it. It sits on the ring
 * layer, so the ring's opacity fades ring and glow together. */
export function tvFocusGlow(accentStrong: string): ViewStyle['boxShadow'] {
  return [{offsetX: focusSpec.glow.x, offsetY: focusSpec.glow.y, blurRadius: focusSpec.glow.blur, spreadDistance: focusSpec.glow.spread, color: colorAlpha(accentStrong, focusSpec.glow.alpha)}];
}
