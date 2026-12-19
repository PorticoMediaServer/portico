import {OverlayPaintDescendants, useOverlayPaintMode} from './OverlayPaintContext';
import React, {Children, Fragment, cloneElement, isValidElement, useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import Svg, {Defs, LinearGradient, RadialGradient, Rect, Stop} from 'react-native-svg';
import {tvCanvasFrame} from '../../platform/layout/tv-canvas';
import {TVDesignCanvas} from './TVDesignCanvas';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {Button} from '../controls/Button';
import {Focusable} from '../controls/Focusable';
import {FocusRegion} from '../focus';
import {Icon} from '../Icon';
import {nativeType, useTheme, titleLine} from '../theme';
import {useMotion} from '../useMotion';
import {BottomSheet} from './BottomSheet';
import {OverlayLayer, OverlayPortal, useOverlayFrame, useOverlayLifecycle} from './OverlayHost';
import {useNativeModalPresence} from './native-dismissal';
import type {DialogProps, OverlayReason, SidePanelProps, SurfaceProps} from './types';
import type {OverlayFoot} from '@portico/design';

export function alpha(color: string, opacity: number): string {
  return `${color}${Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0')}`;
}
export function usePresence(open: boolean, exitMs: number) {
  const [present, setPresent] = useState(open);
  useEffect(() => {
    if (open) {setPresent(true); return;}
    const timer = setTimeout(() => setPresent(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);
  return present || open;
}
export function useSurfaceMotion(open: boolean, kind: 'dialog' | 'menu' | 'side' | 'banner' | 'toast', width = 0) {
  const motion = useMotion();
  const {isTV} = useTheme();
  const exit = motion.reduce ? 160 : kind === 'side' && isTV ? 240 : 120;
  const duration = motion.reduce ? 160 : kind === 'side' ? 320 : 180;
  const progress = useSharedValue(0), opening = useSharedValue(open);
  // motion.html 3.7–3.9: leaving is a fade with no movement; only TV side sheets slide out (4.7).
  const exitMoves = kind === 'side' && isTV;
  useEffect(() => {opening.value = open; progress.value = withTiming(open ? 1 : 0, {...motion.timing(open ? kind === 'side' ? 'slow' : 'standard' : 'quick', open ? 'out' : 'in'), duration: open ? duration : exit});}, [open, motion, progress, opening, duration, exit, kind]);
  const style = useAnimatedStyle(() => {
    const p = opening.value || exitMoves ? progress.value : 1;
    return {
      opacity: exitMoves && !motion.reduce ? 1 : progress.value,
      transform: motion.reduce ? [] : kind === 'side' ? [{translateX: (1 - p) * (isTV ? width : 24)}] : kind === 'banner' ? [{translateY: (1 - p) * -8}] : kind === 'toast' ? [{translateY: (1 - p) * 24}] : [{translateY: (1 - p) * (kind === 'menu' ? 4 : 0)}, {scale: (kind === 'menu' ? 0.96 : 0.98) + p * (kind === 'menu' ? 0.04 : 0.02)}],
    };
  });
  return {motion, progress, style, present: usePresence(open, exit), enterMs: duration};
}

export function PanelBackground() {
  const {colors} = useTheme();
  return <View pointerEvents="none" accessible={false} style={StyleSheet.absoluteFill}><Svg width="100%" height="100%" accessible={false}>
    <Defs><LinearGradient id="panel-base" x1="0" y1="0" x2="0" y2="1"><Stop offset="0" stopColor="#132836"/><Stop offset="1" stopColor="#0b1822"/></LinearGradient>
      <RadialGradient id="panel-blue" cx="100%" cy="0%" rx="120%" ry="50%"><Stop offset="0" stopColor={colors.accent} stopOpacity={0.34}/><Stop offset="0.7" stopColor={colors.accent} stopOpacity={0}/></RadialGradient></Defs>
    <Rect width="100%" height="100%" fill="url(#panel-base)"/><Rect width="100%" height="100%" fill="url(#panel-blue)"/>
  </Svg></View>;
}
function DialogBackground({radius}: {radius: number}) {
  const {isTV} = useTheme();
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, {borderRadius: radius, overflow: 'hidden'}]}><Svg width="100%" height="100%" accessible={false}>
    <Defs><LinearGradient id="dialog-base" x1="0" y1="0" x2="0" y2="1"><Stop offset="0" stopColor={isTV ? '#162c3a' : '#172d3b'}/><Stop offset="1" stopColor={isTV ? '#0f2230' : '#10212d'}/></LinearGradient></Defs>
    <Rect width="100%" height="100%" fill="url(#dialog-base)"/>
  </Svg></View>;
}
/** TV: an overlay's focus region id. One opened without a testID still gets a stable id, and its boundary and its
 * lifecycle share it, so the lifecycle can enter the overlay when nothing names its start (a TV side sheet opened over a
 * page otherwise left focus on the card behind it on Android TV). */
export function useOverlayRegion(testID?: string): string {
  const id = useId();
  return testID ?? `overlay:${id}`;
}
export function FocusBoundary({modal, children, style, testID, layer, entry, entryPolicy}: {modal: boolean; children: React.ReactNode; style?: StyleProp<ViewStyle>; testID: string;
  /** The open overlay's layer (`useOverlayLifecycle`): its controls draw their ring only while it is the top one. */
  layer?: object; entry?: string; entryPolicy?: 'memory' | 'entry'}) {
  const {isTV} = useTheme();
  if (!isTV) return <View style={style}>{children}</View>;
  // A modal overlay runs in its own native window/layer and must never inherit a calling FocusRegion
  // (such as SettingsControlRows) as its parent, which would pollute the caller's focus graph.
  return <FocusRegion id={testID} parent={modal ? '' : undefined} hold={modal} entry={entry} entryPolicy={entryPolicy} style={style}>{layer ? <OverlayLayer.Provider value={layer}>{children}</OverlayLayer.Provider> : children}</FocusRegion>;
}
export function SurfaceHeader({title, description, action, side = false, inset = true, dialog = false, titleType: suppliedType, titleTextStyle, descriptionTextStyle, style}: Pick<SurfaceProps, 'title' | 'description' | 'titleType' | 'titleTextStyle' | 'descriptionTextStyle'> & {action?: React.ReactNode; side?: boolean; inset?: boolean; dialog?: boolean; style?: StyleProp<ViewStyle>}) {
  const theme = useTheme();
  const titleSize = theme.isTV && side ? 46 : theme.isTV ? 42 : theme.platform === 'tablet' && !side ? 23 : 21;
  const titleType = nativeType(suppliedType ?? {size: titleSize, weight: 800, tracking: theme.isTV ? side ? -0.035 : -0.03 : dialog ? -0.025 : -0.02, lineHeight: theme.isTV ? side ? 47.84 : 47.04 : dialog ? 27.6 : titleLine(titleSize)}, theme.textScale);
  return <View style={StyleSheet.flatten([{paddingHorizontal: theme.isTV || !inset ? 0 : 20, paddingTop: dialog ? 0 : side && theme.isTV ? 18 : 2, paddingBottom: dialog ? 0 : 12}, style])}>
    <View style={{flexDirection: 'row', alignItems: 'center', gap: 10}}><Text accessibilityRole="header" style={[titleType, {color: theme.colors.text, flex: 1, paddingRight: dialog && !theme.isTV ? 40 : 0}, titleTextStyle]}>{title}</Text>{action}</View>
    {description != null && <Text style={[theme.isTV ? nativeType({size: side ? 22 : 26, lineHeight: side ? 33 : 39, weight: 400, tracking: 0}, theme.textScale) : nativeType({size: theme.platform === 'tablet' && !side ? 15 : 14, lineHeight: theme.platform === 'tablet' && !side ? 23.25 : 21, weight: 400, tracking: 0}, theme.textScale), {color: theme.colors.textSecondary, marginTop: dialog ? theme.isTV ? 14 : 8 : 6}, descriptionTextStyle]}>{description}</Text>}
  </View>;
}

function CenteredDialog({open, onOpenChange, title, headerContext, description, children, footer, initialFocusRef, returnFocusRef, restoreFocus = true, accessibilityLabel, testID, style, contentStyle, titleType, titleTextStyle, descriptionTextStyle, width: suppliedWidth, size = 'md', dismissOnOutsidePress = true, dismissOnBack = true, showClose = true, faceColor, scrimColor, footerMarginTop, scrollable = true}: DialogProps) {
  const theme = useTheme(), paint = useOverlayPaintMode();
  const animation = useSurfaceMotion(open, 'dialog');
  const closeRef = useRef<View>(null);
  const scrimStyle = useScrimStyle(animation.progress);
  const dismiss = (reason: OverlayReason) => {if ((reason !== 'back' && reason !== 'escape') || dismissOnBack) onOpenChange(false, reason);};
  // Its Modal is gone (and focus goes back) only once the platform says so (useNativeModalPresence).
  const native = useNativeModalPresence(animation.present, animation.present, undefined, animation.present && !open);
  const region = useOverlayRegion(testID);
  const layer = useOverlayLifecycle(native.mounted, true, dismiss, initialFocusRef ?? closeRef, returnFocusRef, animation.enterMs, region, restoreFocus);
  if (!native.mounted || !paint.visible) return null;
  const width = suppliedWidth ?? (size === 'md' ? theme.isTV ? 900 : 480 : theme.spec.overlay.width[size][theme.column]);
  return <OverlayPaintDescendants><Modal key={native.key} transparent visible={native.visible} onDismiss={native.onDismiss} onShow={native.onShow} animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => dismiss('back')} supportedOrientations={['portrait', 'landscape']}>
    <TVDesignCanvas><View pointerEvents={paint.interactive ? 'auto' : 'none'} accessibilityElementsHidden={!paint.interactive} style={styles.modalRoot} accessibilityViewIsModal importantForAccessibility={paint.interactive ? 'yes' : 'no-hide-descendants'} onAccessibilityEscape={() => dismiss('escape')}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, {backgroundColor: scrimColor ?? alpha(theme.isTV ? '#04090d' : '#03080c', theme.isTV ? 0.62 : 0.64)}, scrimStyle]}/>
      <Pressable accessible={false} focusable={false} style={StyleSheet.absoluteFill} onPress={() => {if (dismissOnOutsidePress) dismiss('outside');}}/>
      <Animated.View testID={testID} accessibilityLabel={accessibilityLabel} style={[{width: width || '100%', maxWidth: '92%', maxHeight: `${theme.spec.overlay.maxHeight[theme.column] * 100}%`, borderRadius: theme.isTV ? 26 : 20, paddingTop: theme.isTV ? 48 : 26, paddingHorizontal: theme.isTV ? 52 : 26, paddingBottom: theme.isTV ? 44 : 22, backgroundColor: faceColor ?? theme.colors.raised, borderWidth: 1, borderColor: alpha(theme.colors.text, 0.09)}, animation.style, style]}>
        {faceColor ? null : <DialogBackground radius={theme.isTV ? 26 : 20}/>}
        <FocusBoundary modal testID={region} layer={layer} style={{flexShrink: 1, minHeight: 0}}>
          {headerContext}
          <SurfaceHeader dialog inset={false} title={title} description={description} titleType={titleType} titleTextStyle={titleTextStyle} descriptionTextStyle={descriptionTextStyle}/>
          {scrollable ? <ScrollView style={{flexGrow: 0, flexShrink: 1, minHeight: 0}} contentContainerStyle={contentStyle} keyboardShouldPersistTaps="handled">{children}</ScrollView>
            : <View style={[{flexShrink: 1, minHeight: 0}, contentStyle]}>{children}</View>}
          {footer != null && <View style={{marginTop: footerMarginTop ?? (theme.isTV ? 40 : 22), gap: theme.isTV ? 18 : 10}}>{theme.isTV ? footer : <OverlayFootRow layout="end">{footer}</OverlayFootRow>}</View>}
        </FocusBoundary>
        {showClose && !theme.isTV && <Focusable testID={testID ? `${testID}-close` : undefined} focusId="close" ref={closeRef} focusRadius={18} accessibilityRole="button" accessibilityLabel={defaultI18n.t('action.close')} hitSlop={4} onPress={() => dismiss('close-button')} style={{position: 'absolute', top: 16, right: 16, width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center'}}><Icon name="i-close" size={20} color={theme.colors.textTertiary}/></Focusable>}
      </Animated.View>
    </View></TVDesignCanvas>
  </Modal></OverlayPaintDescendants>;
}
/** A phone dialog is a bottom sheet. It keeps the side gutter its title has (and that CenteredDialog gives its content),
 * so a dialog's header line and body never run to the screen edge (W3 F17). Content that draws its own full-width rows
 * sets `contentStyle.paddingHorizontal` itself. */
export const dialogSheetGutter = 20;
export function Dialog(props: DialogProps) {
  const theme = useTheme();
  if (props.placement === 'side') return <BottomSheet {...props} fitContent scrollable={props.scrollable ?? true} />;
  if (theme.platform !== 'phone') return <CenteredDialog {...props}/>;
  const headerContext = props.headerContext == null ? props.headerContext : <View style={{paddingHorizontal: dialogSheetGutter}}>{props.headerContext}</View>;
  // R9 `confirm` on a phone: the bottom sheet lays the foot out in equal halves itself.
  return <BottomSheet {...props} headerContext={headerContext} contentStyle={[{paddingHorizontal: dialogSheetGutter}, props.contentStyle]} fitContent scrollable={props.scrollable ?? true} />;
}
function useScrimStyle(progress: {value: number}) {
  return useAnimatedStyle(() => ({opacity: progress.value}));
}
export function SidePanel({open, onOpenChange, title, headerContext, description, children, footer, initialFocusRef, returnFocusRef, restoreFocus = true, accessibilityLabel, testID, style, contentStyle, titleType, titleTextStyle, descriptionTextStyle, width, topInset = 76, closeOnOutsidePress = false, dismissOnBack = true, showClose = true, headerStyle, logicalCanvas}: SidePanelProps) {
  const theme = useTheme(), paint = useOverlayPaintMode();
  const frame = useOverlayFrame();
  const viewport = useWindowDimensions();
  const hostWidth = frame.width || viewport.width;
  const hostHeight = frame.height || viewport.height;
  const canvas = theme.isTV && logicalCanvas && Number.isFinite(logicalCanvas.width) && logicalCanvas.width > 0 && Number.isFinite(logicalCanvas.height) && logicalCanvas.height > 0 ? logicalCanvas : undefined;
  const actualWidth = canvas?.width ?? width ?? (theme.isTV ? 640 : 440);
  // Portal hit testing uses window coordinates, including Vega's outer scale.
  // The rendered panel itself uses the same logical canvas as the page.
  const physical = tvCanvasFrame(hostWidth, hostHeight);
  const animation = useSurfaceMotion(open, 'side', actualWidth);
  const scrimStyle = useScrimStyle(animation.progress);
  const closeRef = useRef<View>(null);
  const dismiss = (reason: OverlayReason) => {if ((reason !== 'back' && reason !== 'escape') || dismissOnBack) onOpenChange(false, reason);};
  const region = useOverlayRegion(testID);
  const layer = useOverlayLifecycle(animation.present, false, dismiss, initialFocusRef ?? closeRef, returnFocusRef, animation.enterMs, region, restoreFocus);
  const panelWidth = Math.min(actualWidth, hostWidth);
  const rect = theme.isTV
    ? {x: frame.x + physical.left + (physical.width - actualWidth) * physical.scale, y: frame.y + physical.top + topInset * physical.scale, width: actualWidth * physical.scale, height: Math.max(0, physical.height - topInset) * physical.scale}
    : {x: frame.x + hostWidth - panelWidth, y: frame.y + topInset, width: panelWidth, height: Math.max(0, hostHeight - topInset)};
  if (!animation.present || !paint.visible) return null;
  const padding = {paddingTop: theme.isTV ? 64 : 24, paddingBottom: theme.isTV ? 56 : 20, paddingLeft: theme.isTV ? 56 : 0, paddingRight: theme.isTV ? 96 : 0};
  const content = <>{theme.isTV && <PanelBackground/>}
      <FocusBoundary modal testID={region} layer={layer} style={styles.root}>
        {headerContext}
        <SurfaceHeader side title={title} description={description} titleType={titleType} titleTextStyle={titleTextStyle} descriptionTextStyle={descriptionTextStyle} style={headerStyle} action={showClose ? <Button testID={testID ? `${testID}-close` : undefined} focusId="close" ref={closeRef} variant="text" size="small" onPress={() => dismiss('close-button')}>{defaultI18n.t('action.close')}</Button> : undefined}/>
        <View style={[styles.root, contentStyle]}>{children}</View>
        {footer != null && <View style={{paddingHorizontal: theme.isTV ? 0 : 20, paddingTop: 16, gap: theme.isTV ? 0 : 10}}>{footer}</View>}
      </FocusBoundary></>;
  return <OverlayPaintDescendants><OverlayPortal rect={rect} onOutsidePress={closeOnOutsidePress ? () => dismiss('outside') : undefined}>
    <TVDesignCanvas>{theme.isTV && <Animated.View testID={testID ? `${testID}-scrim` : undefined} pointerEvents="none" accessible={false}
      style={[StyleSheet.absoluteFill, {backgroundColor: alpha(theme.colors.ink, .62)}, scrimStyle]}/>}
    <Animated.View pointerEvents={paint.interactive ? 'auto' : 'none'} accessibilityElementsHidden={!paint.interactive} importantForAccessibility={paint.interactive ? 'auto' : 'no-hide-descendants'} testID={testID} accessibilityLabel={accessibilityLabel} onAccessibilityEscape={() => dismiss('escape')} style={[styles.side, animation.motion.effects?.shadows === false ? {shadowOpacity: 0} : undefined, {top: topInset, width: actualWidth, maxWidth: '100%', backgroundColor: theme.colors.raised, zIndex: theme.layers.menu}, canvas ? undefined : padding, animation.style, canvas ? undefined : style]}>
      {canvas ? <View style={[padding, style, {position: 'absolute', top: 0, left: 0, width: canvas.width, height: canvas.height}]}>{content}</View> : content}
    </Animated.View></TVDesignCanvas>
  </OverlayPortal></OverlayPaintDescendants>;
}
const styles = StyleSheet.create({root: {flex: 1}, modalRoot: {flex: 1, justifyContent: 'center', alignItems: 'center'}, side: {position: 'absolute', right: 0, bottom: 0, shadowColor: '#000', shadowOffset: {width: -20, height: 0}, shadowOpacity: 0.6, shadowRadius: 40}});

/** The buttons themselves, through any fragment a caller wraps them in (`foot={<>Cancel Delete</>}`). */
const flatten = (children: ReactNode): ReactNode[] => Children.toArray(children).flatMap(child => isValidElement<{children?: ReactNode}>(child) && child.type === Fragment ? flatten(child.props.children) : child ? [child] : []);
/** R9: a foot's buttons as the table lays them out. `halves` and `full` give each button an equal share of the width
 * (one button is the full width); `end` keeps them at their own width at the end, primary last. Never hugging the left. */
export function OverlayFootRow({layout, children}: {layout: OverlayFoot; children: ReactNode}) {
  const theme = useTheme(), items = flatten(children);
  if (layout === 'end') return <View style={{flexDirection: 'row', justifyContent: 'flex-end', gap: theme.space.controlGap}}>{items}</View>;
  // Each button fills its share (the kit Button keeps its own width unless told to stretch); a label too long for a
  // half takes a second line rather than being cut.
  return <View style={{flexDirection: 'row', gap: theme.space.controlGap}}>{items.map((item, index) => <View key={index} style={{flex: 1, minWidth: 0}}>{isValidElement<{align?: string; labelLines?: number}>(item) && item.type === Button ? cloneElement(item, {align: 'stretch', labelLines: 2}) : item}</View>)}</View>;
}

