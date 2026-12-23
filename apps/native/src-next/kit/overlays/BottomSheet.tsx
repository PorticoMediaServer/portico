import {OverlayPaintDescendants, useOverlayPaintMode} from './OverlayPaintContext';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Modal, ScrollView, StyleSheet, TextInput, View, useWindowDimensions} from 'react-native';
import {Gesture, GestureDetector} from 'react-native-gesture-handler';
import Animated, {cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming} from 'react-native-reanimated';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {focusSpec, menuSpec, spacing, tvFocusRoom} from '@portico/design';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {Button} from '../controls/Button';
import {FocusWithin} from '../focus/FocusRegion';
import {ListEdgeFade, useListEdges} from '../layout/ListEdgeFade';
import {useTheme} from '../theme';
import {useMotion} from '../useMotion';
import {useKeyboardHeight} from '../../platform/keyboard';
import {TVDesignCanvas} from './TVDesignCanvas';
import {useOverlayLifecycle} from './OverlayHost';
import {useNativeModalPresence} from './native-dismissal';
import {releaseSheet, resistSheet, sheetHeights} from './geometry';
import {alpha, FocusBoundary, OverlayFootRow, PanelBackground, SurfaceHeader, useOverlayRegion, usePresence} from './surface';
import type {BottomSheetProps, OverlayReason} from './types';

/** A TV side sheet's own inset (detail-tv 5c): its rows start 56 in and stop 96 short of the screen's edge. */
const tvPadding = {left: 56, right: 96} as const;
export function BottomSheet({open, onOpenChange, title, description, children, footer, headerAction, headerContext, headerContent, initialFocusRef, returnFocusRef, restoreFocus = true, accessibilityLabel, testID, style, contentStyle, titleType, titleTextStyle, descriptionTextStyle, detents, width, detent, defaultDetent = 0, onDetentChange, dismissOnOutsidePress = true, dismissOnBack = true, dismissOnGesture = true, scrollable = true, contentClearsBottom = false, contentInset = false, showClose = true, showGrabber = true, fitContent = false, contentFooterGap = 16, keyboardAvoiding = false, footerPadding, showFooterSeparator = true, backdropOpacity = 0.64, host = 'modal', presentation = 'sheet', onExited}: BottomSheetProps) {
  const theme = useTheme(), paint = useOverlayPaintMode();
  const page = host === 'inline' && presentation === 'page';
  const side = !page && theme.platform !== 'phone';
  const sideWidth = width ?? (theme.isTV ? 640 : 440);
  const motion = useMotion();
  const viewport = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [windowHeight, setWindowHeight] = useState(viewport.height);
  const avoidKeyboard = keyboardAvoiding && !side && !page;
  // The sheet rises as the keyboard starts, on its own duration (iOS and Android alike).
  const keyboardHeight = useKeyboardHeight(avoidKeyboard && open);
  // A window that already shrank for the keyboard (an Android resize) isn't covered twice.
  const keyboardInset = Math.max(0, keyboardHeight - Math.max(0, viewport.height - windowHeight));
  const keyboardTop = keyboardHeight > 0 ? windowHeight - keyboardInset : undefined;
  const availableHeight = Math.min(viewport.height, windowHeight - keyboardInset);
  const [bodyHeight, setBodyHeight] = useState(0);
  const [headerHeight, setHeaderHeight] = useState(64);
  const [footerHeight, setFooterHeight] = useState(0);
  const scrollRef = useRef<ScrollView>(null);
  const scrollOffset = useRef(0);
  const scrollContent = useRef<View>(null), scrollViewport = useRef(0), focusedNode = useRef<View | null>(null), revealTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(revealTimer.current), []);
  const revealFocusedInput = () => {
    if (!avoidKeyboard || keyboardTop === undefined || !open) return;
    const input = TextInput.State?.currentlyFocusedInput();
    const scroll = scrollRef.current;
    if (!input || !scroll) return;
    // Both measurements use window coordinates. The generic ScrollView keyboard
    // helper mixes content-relative input Y with screen Y inside an inset sheet.
    scroll.getNativeScrollRef()?.measureInWindow((_x, top, _width, height) => {
      input.measureInWindow((_inputX, inputTop, _inputWidth, inputHeight) => {
        if (TextInput.State.currentlyFocusedInput() !== input) return;
        const visibleBottom = Math.min(top + height, keyboardTop) - footerHeight - contentFooterGap;
        const obscured = inputTop + inputHeight - visibleBottom;
        if (obscured > 0) scroll.scrollTo({y: scrollOffset.current + obscured, animated: true});
      });
    });
  };
  const contentPadding = footer == null ? insets.bottom + (fitContent ? 0 : 20) : footerHeight + contentFooterGap;
  // A fitted phone must include the same clearance its ScrollView reserves.
  // Include the sheet border too, so the last content pixel clears the footer.
  const footerSpace = footer == null ? insets.bottom : side ? footerHeight : contentPadding + styles.sheet.borderTopWidth;
  const naturalHeight = bodyHeight + headerHeight + footerSpace + 8;
  const heights = useMemo(() => sheetHeights(fitContent ? [naturalHeight] : detents, availableHeight, insets.top), [fitContent, naturalHeight, detents, availableHeight, insets.top]);
  const [internal, setInternal] = useState(defaultDetent);
  const index = Math.max(0, Math.min(heights.length - 1, detent ?? internal));
  // Expand uncontrolled multi-detent text-entry sheets above the IME so the body and footer fit and scroll cleanly.
  const effectiveIndex = avoidKeyboard && keyboardHeight > 0 && detent === undefined ? heights.length - 1 : index;
  const [settled, setSettled] = useState(effectiveIndex);
  const baseHeight = heights[0];
  const max = heights[heights.length - 1];
  const shown = useSharedValue(0);
  const opacity = useSharedValue(0);
  const start = useSharedValue(0);
  const closeRef = useRef<View>(null);
  const done = useRef(false);
  const releaseVelocity = useRef<{index: number; velocity: number} | undefined>(undefined);
  const closeVelocity = useRef(0);
  const sideProgress = useSharedValue(0);
  // A modal sheet's Modal is gone (focus back, onExited) only once the platform says so (useNativeModalPresence); an
  // inline sheet has no Modal.
  const exiting = usePresence(open, motion.reduce ? 160 : theme.isTV ? 240 : 500), native = useNativeModalPresence(host !== 'inline' && exiting, host !== 'inline' && exiting, undefined, host !== 'inline' && exiting && !open);
  const present = host === 'inline' ? exiting : native.mounted;
  const exitedRef = useRef(onExited); exitedRef.current = onExited;
  const wasPresent = useRef(present);
  useEffect(() => {if (wasPresent.current && !present) exitedRef.current?.(); wasPresent.current = present;}, [present]);
  const dismiss = useCallback((reason: OverlayReason) => {
    if ((reason === 'back' || reason === 'escape') && !dismissOnBack) return;
    done.current = reason === 'close-button' || reason === 'action';
    onOpenChange(false, reason);
  }, [onOpenChange, dismissOnBack]);
  const region = useOverlayRegion(testID);
  const layer = useOverlayLifecycle(present && !page, true, dismiss, initialFocusRef ?? closeRef, returnFocusRef, motion.reduce ? 160 : theme.isTV ? 320 : 500, region, restoreFocus && !page);
  useEffect(() => {
    // tv-more 4.7: a TV side sheet slides at full opacity; reduced motion keeps the fade.
    opacity.value = motion.reduce ? withTiming(open ? 1 : 0, motion.timing()) : side && theme.isTV ? 1 : open ? withTiming(1, motion.timing('standard')) : 1;
    const target = open ? heights[effectiveIndex] : 0;
    const spring = motion.spring('settle', !open ? -closeVelocity.current : releaseVelocity.current?.index === effectiveIndex ? -releaseVelocity.current.velocity : 0);
    releaseVelocity.current = undefined;
    closeVelocity.current = 0;
    sideProgress.value = withTiming(open ? 1 : 0, {...motion.timing(open ? 'slow' : 'quick', open ? 'out' : 'in'), duration: motion.reduce ? 160 : open ? 320 : 240});
    shown.value = motion.reduce ? target : !open && done.current ? withTiming(0, motion.timing('slow', 'in')) : withSpring(target, spring);
    if (open) {setSettled(effectiveIndex); done.current = false;}
  }, [open, heights, effectiveIndex, motion, shown, opacity, sideProgress, side, theme.isTV]);
  const choose = useCallback((next: number, velocityY = 0) => {
    const targetIndex = Math.max(0, Math.min(heights.length - 1, next));
    releaseVelocity.current = targetIndex === index ? undefined : {index: targetIndex, velocity: velocityY};
    if (detent === undefined) setInternal(targetIndex);
    onDetentChange?.(targetIndex);
    const spring = motion.spring('settle', -velocityY);
    const actualIndex = detent === undefined ? targetIndex : index;
    shown.value = motion.reduce ? heights[actualIndex] : withSpring(heights[actualIndex], spring);
    if (motion.reduce) {opacity.value = 0; opacity.value = withTiming(1, motion.timing());}
    setSettled(actualIndex);
  }, [heights, index, detent, onDetentChange, motion, shown, opacity]);
  const released = useCallback((height: number, velocityY: number) => {
    const result = releaseSheet(height, velocityY, heights);
    if (result.closed && dismissOnGesture) {closeVelocity.current = velocityY; dismiss('gesture');} else choose(result.index, velocityY);
  }, [heights, dismissOnGesture, dismiss, choose]);
  const pan = Gesture.Pan().enabled(!page && !side && open && paint.interactive).onBegin(() => {cancelAnimation(shown); start.value = shown.value;}).onUpdate(event => {
    shown.value = resistSheet(start.value - event.translationY, max);
  }).onEnd((event, success) => {if (success) runOnJS(released)(shown.value, event.velocityY);}).onFinalize((_event, success) => {
    if (!success) runOnJS(choose)(index);
  });
  const sheetStyle = useAnimatedStyle(() => ({opacity: opacity.value, transform: [{translateY: max - shown.value}]}));
  const scrimStyle = useAnimatedStyle(() => ({opacity: motion.reduce ? opacity.value : side ? sideProgress.value : Math.max(0, Math.min(1, shown.value / max))}));
  // Always counter-translate a phone sheet's footer against the max-height sheet shift (including under reduced motion),
  // so the footer stays pinned to the visible bottom edge at partial detents instead of sitting off-screen.
  const footerStyle = useAnimatedStyle(() => ({opacity: opacity.value, transform: side ? [] : [{translateY: shown.value - max + Math.max(0, (1 - shown.value / baseHeight) * footerHeight)}]}));
  const tvStyle = useAnimatedStyle(() => ({opacity: opacity.value, transform: motion.reduce ? [] : [{translateX: (1 - sideProgress.value) * sideWidth}]}));
  // A sheet's footer holds its own way out (a confirm sheet's Cancel under its verb): the header Done
  // is only for a sheet with no footer, so a sheet never offers both Done and Cancel.
  const close = <Button testID={testID ? `${testID}-close` : undefined} focusId="close" ref={closeRef} variant="text" size="small" style={theme.isTV ? undefined : {height: 24, paddingHorizontal: 0}} textStyle={{color: theme.colors.textSecondary}} hitSlop={theme.isTV ? undefined : 10} onPress={() => dismiss('close-button')}>{defaultI18n.t('action.done')}</Button>;
  const edges = useListEdges();
  // TV: tvOS scrolls a focused control only just into the sheet's window, where the edge fade (and the ring's room) cover it
  // (the Live TV programme sheet opened on Watch live hidden under its foot). Once it settles, the sheet moves the control
  // clear of the fade at either end.
  // Content that arrives later (the programme's "Later on" list) moves the focused control again, so a size change re-checks.
  const revealFocused = (focused: boolean, host: unknown) => {
    if (focused) focusedNode.current = host as View | null;
    const node = focusedNode.current, content = scrollContent.current;
    if (!focused || !node?.measureLayout || !content) return;
    clearTimeout(revealTimer.current);
    revealTimer.current = setTimeout(() => node.measureLayout(content, (_x, inner, _w, h) => {
      const y = inner + room.top; // the content sits under the list's ring room at its top
      const clear = spacing.xl + ringGap, at = scrollOffset.current, view = scrollViewport.current;
      let next = at;
      if (y + h + clear > at + view) next = y + h + clear - view;
      if (y - clear < next) next = Math.max(0, y - clear);
      if (view > 0 && Math.abs(next - at) > 1) scrollRef.current?.scrollTo({y: next, animated: !motion.reduce});
    }, () => undefined), 150);
  };
  if (!present || !paint.visible) return null;
  // A TV side sheet's rows grow on focus and draw the ring and its glow outside them; the scroll box
  // gives a focused row that room (`tvFocusRoom`), as far as the sheet's own inset allows, and takes it back.
  const focusRoom = theme.isTV && side ? tvFocusRoom(sideWidth - tvPadding.left - tvPadding.right, menuSpec.row.minHeight.tv, 'button') : undefined;
  const tvRing = focusRoom ? focusRoom.side : 0;
  // The first row keeps its place: the ring's gap it always had under the header stays; the rest is taken back.
  const room = {left: Math.min(tvRing, tvPadding.left), right: Math.min(tvRing, tvPadding.right), top: focusRoom?.top ?? 0}, ringGap = focusSpec.offsetOuter.tv + focusSpec.ringWidth.tv;
  // The room at the top lies under the header, so a list scrolled away from its start would draw its lines over the title.
  // The header covers them then; at the start it stays clear, for the first row's ring.
  const headerCovers = tvRing > 0 && edges.edges.top;
  // A TV side sheet's list that runs past the sheet fades into it at that edge, as the player panel's does (tv-focus 36).
  const body = <View style={[styles.body, !tvRing ? styles.bodyClip : undefined, contentInset && !side && !page ? styles.bodyInset : undefined, contentStyle]}>{scrollable ? <ScrollView ref={scrollRef} onLayout={event => {revealFocusedInput(); if (tvRing) {scrollViewport.current = event.nativeEvent.layout.height; edges.scroll.onLayout?.(event);}}} onScroll={event => {scrollOffset.current = event.nativeEvent.contentOffset.y; if (tvRing) edges.scroll.onScroll?.(event);}} scrollEventThrottle={16} onContentSizeChange={(width, height) => {setBodyHeight(Math.max(0, height - contentPadding)); if (tvRing) {edges.scroll.onContentSizeChange?.(width, height); revealFocused(true, focusedNode.current);}}} scrollEnabled={page || side || settled === heights.length - 1 || effectiveIndex === heights.length - 1} keyboardShouldPersistTaps="handled" style={tvRing ? {marginLeft: -room.left, marginRight: -room.right, marginTop: ringGap - room.top} : undefined} contentContainerStyle={{paddingBottom: page ? 0 : contentPadding, ...(tvRing ? {paddingLeft: room.left, paddingRight: room.right, paddingTop: room.top} : {})}}>{tvRing ? <FocusWithin onChange={revealFocused}><View ref={scrollContent} collapsable={false}>{children}</View></FocusWithin> : children}</ScrollView> : <View style={fitContent ? undefined : [styles.body, {paddingBottom: page || side || contentClearsBottom ? 0 : contentPadding}]} onLayout={event => setBodyHeight(event.nativeEvent.layout.height)}>{children}</View>}
    {tvRing > 0 && edges.edges.top && <ListEdgeFade edge="top" length={spacing.xl} opacity={1} color={theme.colors.raised}/>}
    {tvRing > 0 && edges.edges.bottom && <ListEdgeFade edge="bottom" length={spacing.xl} opacity={1} color={theme.colors.raised}/>}</View>;
  const surface = <TVDesignCanvas><View pointerEvents={paint.interactive ? 'auto' : 'none'} accessibilityElementsHidden={!paint.interactive} importantForAccessibility={paint.interactive ? 'auto' : 'no-hide-descendants'} style={styles.root} onLayout={event => setWindowHeight(event.nativeEvent.layout.height)}><View testID={testID ? `${testID}-keyboard-boundary` : undefined} style={[styles.root, {marginBottom: keyboardInset}]} accessibilityViewIsModal={!page} onAccessibilityEscape={() => {if (!page) dismiss('escape');}}>
      <Animated.View style={[StyleSheet.absoluteFill, {backgroundColor: alpha(theme.isTV ? theme.colors.ink : '#03080c', backdropOpacity)}, scrimStyle, page ? {display: 'none'} : undefined]} pointerEvents="none"/>
      <View style={[StyleSheet.absoluteFill, page ? {display: 'none'} : undefined]} pointerEvents={page ? 'none' : 'auto'} onStartShouldSetResponder={() => !page} onResponderRelease={() => {if (!page && dismissOnOutsidePress) dismiss('outside');}} accessible={false}/>
      {/* One native content ancestry across compact/medium. Changing geometry
          cannot recreate the ScrollView or a focused TextInput/IME session. */}
      <Animated.View testID={testID} accessibilityLabel={accessibilityLabel} style={[page ? styles.root : side ? styles.tv : styles.sheet,
        page ? undefined : side ? {width: sideWidth, paddingTop: theme.isTV ? 64 : 24, paddingRight: theme.isTV ? tvPadding.right : 20, paddingBottom: theme.isTV ? 56 : 20, paddingLeft: theme.isTV ? tvPadding.left : 20}
          : {height: max, borderColor: alpha(theme.colors.text, 0.08)},
        {backgroundColor: theme.colors.raised}, page ? undefined : side ? tvStyle : sheetStyle, style]}>
        {theme.isTV && <PanelBackground/>}
        <FocusBoundary modal={!page} testID={region} layer={layer} style={styles.root}>
          <GestureDetector gesture={pan}><Animated.View style={page ? {display: 'none'} : headerCovers ? {zIndex: 1, backgroundColor: theme.colors.raised} : undefined} onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}>
            <View style={side ? {display: 'none'} : undefined} accessible={!side} accessibilityRole="adjustable" accessibilityLabel={accessibilityLabel ?? (typeof title === 'string' ? title : undefined)} accessibilityValue={{min: 1, max: heights.length, now: index + 1, text: defaultI18n.t('next.overlays.native.sheetPosition', {position: index + 1, count: heights.length})}}
              accessibilityActions={[{name: 'increment', label: defaultI18n.t('next.overlays.native.expandSheet')}, {name: 'decrement', label: defaultI18n.t('next.overlays.native.collapseSheet')}, ...(dismissOnGesture ? [{name: 'dismiss' as const, label: defaultI18n.t('action.close')}] : [])]}
              onAccessibilityAction={event => {if (event.nativeEvent.actionName === 'dismiss') {if (dismissOnGesture) dismiss('gesture');} else choose(index + (event.nativeEvent.actionName === 'increment' ? 1 : -1));}}>
              {showGrabber && <View style={[styles.grabber, {backgroundColor: theme.colors.lineStrong}]}/>}
            </View>
            {headerContext}{headerContent !== undefined ? headerContent : <SurfaceHeader side={side} inset={!side} title={title} description={description} titleType={titleType} titleTextStyle={titleTextStyle} descriptionTextStyle={descriptionTextStyle} action={headerAction ?? (!side && showClose && footer == null ? close : undefined)}/>}
          </Animated.View></GestureDetector>
          {body}
          {!page && (footer != null || side && showClose) && <Animated.View onLayout={event => setFooterHeight(event.nativeEvent.layout.height)}
            style={[side ? {paddingTop: 20} : styles.footer,
              side ? undefined : {backgroundColor: theme.colors.raised, paddingTop: footerPadding?.top ?? 14, paddingBottom: footerPadding ? keyboardTop !== undefined ? footerPadding.keyboardBottom : Math.max(insets.bottom, footerPadding.bottom) : (keyboardTop !== undefined ? 0 : insets.bottom) + 16,
                borderTopWidth: showFooterSeparator ? 1 : 0, borderTopColor: alpha(theme.colors.text, 0.08)}, footerStyle]}>
              {/* A touch sheet's foot buttons take equal halves or the full width, never hugging the left. */}
              {side || theme.isTV ? footer ?? close : <OverlayFootRow layout="halves">{footer}</OverlayFootRow>}</Animated.View>}
        </FocusBoundary>
      </Animated.View>
    </View></View></TVDesignCanvas>;
  return <OverlayPaintDescendants>{host === 'inline' ? surface : <Modal key={native.key} transparent visible={native.visible} onDismiss={native.onDismiss} onShow={native.onShow} animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => dismiss('back')} supportedOrientations={['portrait', 'landscape']}>{surface}</Modal>}</OverlayPaintDescendants>;
}
const styles = StyleSheet.create({
  root: {flex: 1}, body: {flex: 1, minHeight: 0}, bodyClip: {overflow: 'hidden'}, bodyInset: {paddingHorizontal: 20},
  sheet: {position: 'absolute', bottom: 0, left: 0, right: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 8, overflow: 'hidden', borderTopWidth: 1, shadowColor: '#000', shadowOpacity: 0.8, shadowRadius: 30, shadowOffset: {width: 0, height: -12}},
  grabber: {width: 38, height: 5, borderRadius: 3, alignSelf: 'center', marginBottom: 10},
  footer: {position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 14, paddingHorizontal: 16, borderTopWidth: 1},
  tv: {position: 'absolute', right: 0, top: 0, bottom: 0, width: 640, paddingTop: 64, paddingRight: 96, paddingBottom: 56, paddingLeft: 56},
});
