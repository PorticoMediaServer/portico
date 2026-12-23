import React, {forwardRef, useEffect, useRef, useState} from 'react';
import {Platform, Pressable, StyleSheet, View, type PressableProps, type PressableStateCallbackType, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import {fieldSpec, focusSpec} from '@portico/design';
import {useTheme} from '../theme';
import {useMotion, getLiteEffects} from '../useMotion';
import {colorAlpha, focusScale, type FocusKind} from './control-model';
import {useFocusedMenu} from './useFocusedMenu';
import {useOverlayPaintMode} from '../overlays/OverlayPaintContext';
import {useInTopLayer} from '../overlays/OverlayHost';
import {useCovered, useFocusTarget, useLayerCovered} from '../focus';
import {useNativeObservation} from '../dev-observation';
import {focusFromTouch, noteTouch} from './touch-focus';

export type ControlState = PressableStateCallbackType & {focused: boolean; hovered: boolean};
export type FocusableProps = Omit<PressableProps, 'children' | 'hasTVPreferredFocus'> & {
  /** TV: take focus once when this becomes true. Never while the control is covered. */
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

/** Android holds back the focus event of a view that takes focus as it is mounted, and can deliver it after the blur that
 * followed. A blur with no focus before it means that event is still to come, about focus the control no longer has. */
const lateFocusMs = 250;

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

// On Android: no ring for focus that a touch handed over. The rule is `./touch-focus`; it is
// re-exported here so a part with its own Pressable calls it from the kit `Focusable`'s module.
export {focusFromTouch, noteTouch};

/** Everything a control is and does, for both tiers; the renderers below only draw it.
 * `press` hears the finger or OK going down and up (`now`: with no transition, as a blur ends it). */
function useFocusableState({
  children, style, disabled, focusable, focusableWhenDisabled, preferredFocus = false, onPress, onAccessibilityAction, onAccessibilityTap, onMagicTap, focusId, testID, focusKind = 'button', focusRadius = 10,
  focusInset = false, focusTreatment = 'default', focusScale: focusedScale, pressDurationMs: _pressDurationMs, pressScale, onFocus, onBlur, onHoverIn, onHoverOut, onPressIn, onPressOut, onLongPress,
  onLongPressAction, longPressAccessibilityAction, accessibilityActions, accessibilityState, ...props
}: FocusableProps, ref: React.ForwardedRef<View>, press: (down: boolean, now?: boolean) => void) {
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
  const heard = useRef<{focused: boolean; lateUntil: number}>({focused: false, lateUntil: 0});
  // Under a covered layer a control is inert. Under a layer a route or the player covers it is also natively not
  // focusable: that layer can never hold or take focus. Before that, the covered Music library kept native focus under a
  // music page on Android TV and the remote's keys went nowhere. Under a page `Modal` (`CoveredSignal`) it stays
  // focusable, because blocking there would move tvOS focus.
  // Only native focus and blur change `nativeFocused`; being covered hides the ring without forgetting the focus. Android
  // keeps a window's focused view while a dialog window is over it and sends no focus event when the dialog goes, so a
  // control that forgot would be left focused with no ring and no Menu action until the next key. A control that becomes
  // disabled gets a real blur, as native focus leaves it.
  // On TV only the top layer draws a ring (`useInTopLayer`); a control left focused under an open sheet draws none.
  const topLayer = useInTopLayer(isTV), focused = nativeFocused && !inert && (!isTV || topLayer);
  const [hovered, setHovered] = useState(false);
  // One TV focus look, the ring with its gap and glow. A row (settings, panel, menu and queue rows, a nav entry) sits
  // inside a card or a column that clips, so it draws that same ring inside its own edges, over the focus fill, and does
  // not grow: a ring drawn outside it, or a row grown past its card, was cut to a line along one edge.
  const inner = isTV && focusKind === 'row' && !focusInset && focusTreatment === 'default';
  const activeFocus = focused && (!disabled || retainDisabledFocus);
  const allowGlow = isTV && motion.effects?.glow !== false;
  useFocusedMenu(isTV, focused, disabled || inert, waiting || inert ? undefined : onLongPressAction);

  const canTransform = motion.transforms && focusTreatment === 'default';
  const targetScale = canTransform && !inner && activeFocus ? focusedScale ?? focusScale(focusKind, isTV) : 1;
  const pressFactor = isTV && pressScale === undefined ? 0 : 1 - (pressScale ?? .97);

  // A caller's explicit next-focus wins, but an absent one (`nextFocusLeft={undefined}` passed through a wrapper such as
  // SettingsRow) must not erase the region's declared edge: it did, and Left from a TV Settings row fell to geometry
  // and landed on the search field.
  const declaredEdges = Object.fromEntries((['nextFocusUp', 'nextFocusDown', 'nextFocusLeft', 'nextFocusRight'] as const)
    .flatMap(key => props[key] == null && binding[key] != null ? [[key, binding[key]]] : []));
  const hostProps: PressableStyleAdapterProps & React.RefAttributes<View> = {
    ...binding, ...props, ...declaredEdges, testID: binding.testID, ref: observation.ref, disabled: nativeDisabled, focusable: nativeDisabled || layerCovered ? false : focusable,
    accessibilityRole,
    accessibilityActions: longPressAccessibilityAction && onLongPressAction
      ? [...(accessibilityActions ?? []).filter(action => action.name !== longPressAccessibilityAction.name), ...(waiting ? [] : [longPressAccessibilityAction])] : accessibilityActions,
    onPress: disabled || inert ? undefined : onPress, onAccessibilityAction: disabled || inert ? undefined : event => {
      if (longPressAccessibilityAction && onLongPressAction && event.nativeEvent.actionName === longPressAccessibilityAction.name) {if (!waiting) onLongPressAction();}
      else onAccessibilityAction?.(event);
    },
    onAccessibilityTap: disabled || inert ? undefined : onAccessibilityTap, onMagicTap: disabled || inert ? undefined : onMagicTap,
    accessibilityState: {...accessibilityState, disabled: !!disabled || accessibilityState?.disabled},
    tvParallaxProperties: {...props.tvParallaxProperties, enabled: false},
    onFocus: event => {
      const late = Date.now() < heard.current.lateUntil;
      heard.current = {focused: !late, lateUntil: 0};
      if (late) return;
      setFocused(true); if (inert) return; binding.onFocus(); onFocus?.(event); observation.recordFocus(event, true);
    },
    // A blur always clears this control's own ring, even while its paint is not interactive (a page arriving or leaving),
    // or the ring stayed drawn on a control native focus had already left. Only the registry and the caller's callback
    // stay gated.
    onBlur: event => {
      heard.current = {focused: false, lateUntil: isTV && isAndroid && !heard.current.focused ? Date.now() + lateFocusMs : 0};
      setFocused(false); press(false, true); if (!paint.interactive) return; binding.onBlur(); onBlur?.(event); observation.recordFocus(event, false);
    },
    onHoverIn: event => {if (inert) return; setHovered(true); onHoverIn?.(event);},
    onHoverOut: event => {if (!paint.interactive) return; setHovered(false); onHoverOut?.(event);},
    onPressIn: disabled || inert ? undefined : event => {noteTouch(); press(true); onPressIn?.(event);},
    onPressOut: disabled || inert ? undefined : event => {press(false); onPressOut?.(event);},
    onLongPress: disabled || waiting || inert || (!onLongPressAction && !onLongPress) ? undefined : event => {onLongPressAction?.(); onLongPress?.(event);},
    pressableStyleInput: typeof style === 'function' ? style : undefined,
    observeResolvedStyle: typeof __DEV__ !== 'undefined' && __DEV__ ? observation.recordDeclaredStyle : undefined,
  };
  const content = (state: PressableStateCallbackType) => typeof children === 'function'
    ? children({...state, pressed: disabled || inert ? false : state.pressed, focused, hovered}) : children;
  /** The ring's layers, in the renderer's own kind of view: the focus fill for a row, else the ink gap and the ring. */
  const rings = (Layer: typeof View, layerStyle?: ViewStyle) => {
    const glow = allowGlow ? {boxShadow: tvFocusGlow(colors.accentStrong)} : {};
    const offset = focusInset ? 0 : focusSpec.offsetOuter[platform] + focusSpec.ringWidth[platform];
    if (focusTreatment !== 'default') return null;
    if (inner) return <Layer pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.ring, ringEdges(0), {borderRadius: focusRadius}, layerStyle]}>
      <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, backgroundColor: colorAlpha(colors.text, focusSpec.rowFillAlpha)}]}/>
      <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv + focusSpec.offsetOuter.tv, borderColor: colors.ink}]}/>
      <View style={[styles.ring, ringEdges(0), {borderRadius: focusRadius, borderWidth: focusSpec.ringWidth.tv, borderColor: colors.focus, ...glow}]}/>
    </Layer>;
    return <>
      {isTV && !focusInset ? <Layer pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-focusSpec.offsetOuter.tv), {borderRadius: focusRadius + focusSpec.offsetOuter.tv,
          borderWidth: focusSpec.offsetOuter.tv, borderColor: colors.ink}, layerStyle]}/> : null}
      <Layer pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
        style={[styles.ring, ringEdges(-offset), {borderRadius: focusRadius + offset,
          borderWidth: focusSpec.ringWidth[platform], borderColor: colors.focus,
          ...(focusKind !== 'field' || fieldSpec.focusGlow ? glow : {})}, layerStyle]}/>
    </>;
  };
  // A ring drawn inside the control needs no raising: nothing of it reaches a neighbour.
  const baseStyle = [typeof style === 'function' ? undefined : style, raised(focused && !inner, layers.tvFocus)] as const;
  return {motion, focused, activeFocus, canTransform, targetScale, pressFactor, preferredTarget, hostProps, baseStyle, content, rings};
}

/** Lite-tier Focusable (1 GiB Vega sticks): zero Reanimated shared values, mappers, or AnimatedViews. */
export const LiteFocusable = forwardRef<View, FocusableProps>(function LiteFocusable(props, ref) {
  const [pressed, setPressed] = useState(false);
  const {activeFocus, canTransform, targetScale, pressFactor, preferredTarget, hostProps, baseStyle, content, rings} = useFocusableState(props, ref, setPressed);
  const scale = canTransform ? targetScale * (1 - (pressed ? pressFactor : 0)) : 1;
  return <PressableStyleAdapter {...hostProps} preferredFocus={preferredTarget}
    style={[...baseStyle, scale !== 1 ? {transform: [{scale}]} : undefined]}>
    {(state: PressableStateCallbackType) => <>
      {activeFocus ? rings(View) : null}
      {content(state)}
    </>}
  </PressableStyleAdapter>;
});

/** Full-tier Focusable: Reanimated focus scale & halo transitions with primitive worklet captures. */
const FullFocusable = forwardRef<View, FocusableProps>(function FullFocusable(props, ref) {
  const scale = useSharedValue(1);
  const pressed = useSharedValue(0);
  const halo = useSharedValue(0);
  const {pressDurationMs} = props;
  const {motion, focused, activeFocus, canTransform, targetScale, pressFactor, hostProps, baseStyle, content, rings} = useFocusableState(props, ref, (down, now) => {
    pressed.value = now ? 0 : withTiming(down ? 1 : 0, {...motion.timing('quick'), ...(pressDurationMs !== undefined && !motion.reduce ? {duration: pressDurationMs} : {})});
  });
  // Native focus draws with quick/out tokens. Skip no-op animations on mount.
  const prevTargets = useRef({scale: 1, halo: 0});
  useEffect(() => {
    const nextHalo = activeFocus ? 1 : 0;
    if (targetScale !== prevTargets.current.scale) {
      prevTargets.current.scale = targetScale;
      scale.value = canTransform ? withTiming(targetScale, motion.timing('quick')) : 1;
    }
    if (nextHalo !== prevTargets.current.halo) {
      prevTargets.current.halo = nextHalo;
      halo.value = withTiming(nextHalo, motion.timing('quick'));
    }
  }, [activeFocus, canTransform, motion, scale, halo, targetScale]);
  // Lazy-mount focus rings on first focus so touch controls and never-focused TV controls avoid
  // mounting hidden Animated.View ring and boxShadow glow layers.
  const everFocused = useRef(focused);
  if (focused) everFocused.current = true;
  // Primitive flags, so the worklet closure never captures/serializes the `motion` object.
  const animated = useAnimatedStyle(() => ({transform: [{scale: canTransform ? scale.value * (1 - pressed.value * pressFactor) : 1}]}));
  const ring = useAnimatedStyle(() => ({opacity: halo.value}));
  return <AnimatedPressable {...hostProps} style={[...baseStyle, animated]}>
    {(state: PressableStateCallbackType) => <>
      {everFocused.current ? rings(Animated.View as unknown as typeof View, ring as ViewStyle) : null}
      {content(state)}
    </>}
  </AnimatedPressable>;
});

const platformOS = (Platform as {OS?: string} | undefined)?.OS, isKepler = platformOS === 'kepler', isAndroid = platformOS === 'android';
const isStaticLite = isKepler || (typeof getLiteEffects === 'function' && getLiteEffects());

/** The platform moves focus; this primitive only draws it and owns its Menu registration.
 * Lite-tier devices (Vega OS and low-RAM/low-core Android devices resolved synchronously on
 * frame 0) export `LiteFocusable` directly, avoiding per-control Reanimated worklets and
 * preventing mid-boot component-type remounts. */
export const Focusable = isStaticLite ? LiteFocusable : FullFocusable;

/**
 * Draws a focused or lifted view over its siblings. `zIndex` orders the native children themselves: Fabric removes and
 * inserts views again each time it changes. On Android a view that holds focus loses it on being removed, and the TV
 * renderer then sends focus to the first control of the enclosing guide. When native focus is a step ahead of the render
 * that raises the last control, the focused one is among the views moved: a list jumped back to its top row, and there
 * each recovery raised another row and started the next. Elevation changes only the drawing order, so Android uses that,
 * with no shadow of its own.
 */
export function raised(up: boolean, layer: number): ViewStyle | undefined {
  if (!up) return undefined;
  return (Platform as {OS?: string} | undefined)?.OS === 'android' ? {elevation: 1, shadowColor: 'transparent'} : {zIndex: layer};
}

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
