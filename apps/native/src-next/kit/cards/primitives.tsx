import React, {useEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject} from 'react';
import {Pressable, StyleSheet, Text, View, type PressableProps, type StyleProp, type TextStyle, type ViewStyle} from 'react-native';
import Animated, {useAnimatedStyle, useSharedValue, withTiming} from 'react-native-reanimated';
import type {FactPart} from '../../../../../packages/client-core/src/presentation/kit-model/index';
import {defaultI18n} from '../../../../../packages/i18n/src/index';
import {useTouchHold} from '../browse/useTouchHold';
import {touchMenuHaptic} from '../../platform/haptics';
import {registerFocusedMenu} from '../../platform/menu-key';
import {Icon, type IconName} from '../Icon';
import {SelectionHoldFeedback} from '../selection/index';
import {nativeType, useTheme, type Theme} from '../theme';
import {useMotion} from '../useMotion';
import {useCovered, useFocusTarget, useFocusWaiting, useLayerCovered} from '../focus';
import {focusFromTouch, noteTouch} from '../controls/touch-focus';
import {GuideProgrammeTitle} from '../live/GuideProgrammeTitle';
import {formatHumanIsoDatesInText} from '../layout/cinematic';
import {useInTopLayer} from '../overlays/OverlayHost';
import {activateCard, cardAccessibilityLabel, cardProgress, holdCard, type CardActions} from './model';

export const alpha = (color: string, opacity: number) => `${color.slice(0, 7)}${Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0')}`;

export type CardNativeProps = Omit<PressableProps, 'children' | 'style' | 'onPress' | 'onLongPress' | 'onFocus' | 'onBlur' | 'onPressIn' | 'onPressOut' | 'onHoverIn' | 'onHoverOut' | 'hasTVPreferredFocus'> & {
  /** TV: take focus once when this becomes true (TV-FOCUS-REVIEW step 4). */
  preferredFocus?: boolean;
  focusId?: string;
  title: string;
  /** The caller's authored title allowance, shared by square, circle and mosaic cards. */
  titleLines?: 0 | 1 | 2;
  /** Shelves that reserve room for the complete title receive the caption’s laid-out height. */
  onCaptionLayout?: (height: number) => void;
  /** The line under the title may take two lines: a cast member's role is a name, never cut (detail-tv-4, phone-detail d1). */
  captionLines?: 1 | 2;
  caption?: readonly FactPart[];
  detail?: readonly FactPart[];
  /** Other already-localized facts drawn by a specialized card (episode or session). */
  accessibilityDetails?: readonly (string | undefined)[];
  watched?: boolean;
  isNew?: boolean;
  progress?: number;
  width?: number;
  style?: StyleProp<ViewStyle>;
  onFocus?: () => void;
  onBlur?: () => void;
  density?: 'shelf' | 'grid';
  titleTextStyle?: StyleProp<TextStyle>;
  titleMargin?: number;
  captionTextStyle?: StyleProp<TextStyle>;
  menuVisibility?: 'hover' | 'always';
  /** Visibility is independent from selection/focus and cancels offscreen artwork slots. */
  moreExpanded?: boolean;
  menuAnchorRef?: RefObject<View | null>;
  pressableStyle?: StyleProp<ViewStyle>;
  visible?: boolean;
  priority?: boolean;
  /** Draws the still "Playing" badge on a squared card (tv-player 9). */
  playing?: boolean;
  /** TV sparse-slot composition may retain the one outer native host while replacing paint. */
  frame?: ComponentType<CardFrameProps>;
};
export type CardProps = CardNativeProps & CardActions;
export type Interaction = {focused: boolean; hovered: boolean; pressed: boolean; holding: boolean};

type ReadOnlyCardActions = Readonly<{primaryAction?: undefined; onNavigate?: undefined; onPlay?: undefined; onMore?: undefined; selection?: undefined}>;
export type CardFrameSurfaceProps = CardNativeProps & (CardActions | ReadOnlyCardActions);
export type CardFrameProps = CardFrameSurfaceProps & {children: (state: Interaction) => ReactNode; overlay?: (state: Interaction) => ReactNode;
  /** TV: how much the card grows with focus, when not a card's (a page-wide banner grows like a row, R1). */
  focusScale?: number};

function AnimatedCardScale({target, style, children}: {target: number; style?: StyleProp<ViewStyle>; children: ReactNode}) {
  const motion = useMotion(), scale = useSharedValue(target), scaleTarget = useRef(target);
  useEffect(() => {
    if (target === scaleTarget.current) return;
    scaleTarget.current = target;
    scale.value = withTiming(target, motion.timing('quick'));
  }, [target, motion, scale]);
  const animated = useAnimatedStyle(() => ({transform: [{scale: scale.value}]}));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}

/** One root TV focus target. Images and secondary affordances never register Menu. */
export function CardFrame({children, overlay, frame: _frame, title, titleMargin: _titleMargin, onCaptionLayout: _onCaptionLayout, caption, detail, accessibilityDetails = [], watched, isNew, playing, progress, primaryAction, onNavigate, onPlay, onMore, selection, width, style, onFocus, onBlur, disabled, accessibilityLabel, testID, focusId, focusable, moreExpanded, pressableStyle, menuAnchorRef, preferredFocus = false, focusScale, ...native}: CardFrameProps) {
  const theme = useTheme(), motion = useMotion(), covered = useCovered(), layerCovered = useLayerCovered();
  const eligible = !disabled && focusable !== false;
  const {waiting, ...binding} = useFocusTarget({focusId, testID, disabled: !eligible, ref: menuAnchorRef, preferred: theme.isTV && preferredFocus, preferredBlocked: covered});
  const [nativeFocused, setFocused] = useState(false), [hovered, setHovered] = useState(false), [pressed, setPressed] = useState(false);
  // Clear stale native focus state if the card becomes ineligible or covered without delivering onBlur.
  useEffect(() => {
    if ((!eligible || layerCovered) && nativeFocused) setFocused(false);
  }, [eligible, layerCovered, nativeFocused]);
  // R1, TV: only the top layer draws focus (`useInTopLayer`); a card left focused under an open sheet draws none.
  const topLayer = useInTopLayer(theme.isTV), focused = nativeFocused && (!theme.isTV || topLayer);
  const owner = useRef({}), menuRegistration = useRef<(() => void) | undefined>(undefined), tvHeld = useRef(false);
  const actions = {primaryAction, onNavigate, onPlay, onMore, selection} as CardActions;
  const commandDisabled = !!disabled || waiting || !(primaryAction === 'play' ? onPlay : onNavigate);
  const touch = useTouchHold(() => {
    if (!selection?.active && onMore) void touchMenuHaptic();
    holdCard(actions, false);
  }, !disabled && !waiting && !theme.isTV && (!!onMore || !!selection?.active));
  const holding = touch.phase === 'pending';
  useEffect(() => {
    menuRegistration.current?.();
    menuRegistration.current = focused && !disabled && !waiting && onMore && theme.isTV ? registerFocusedMenu(owner.current, onMore) : undefined;
    return () => {menuRegistration.current?.(); menuRegistration.current = undefined;};
  }, [focused, disabled, waiting, onMore, theme.isTV]);
  const nextScale = !motion.transforms || disabled ? 1 : theme.isTV && focused ? focusScale ?? theme.spec.focus.scale.card.tv : pressed ? 0.97 : 1;
  const label = waiting ? defaultI18n.t('next.selection.native.loading') : accessibilityLabel ?? cardAccessibilityLabel(title, caption, detail,
    [...accessibilityDetails, watched ? defaultI18n.t('card.watched') : undefined, isNew ? defaultI18n.t('next.kit.new') : undefined, playing ? defaultI18n.t('next.kit.session.playing') : undefined]);
  const fraction = cardProgress(progress);
  const frameStyle = [{width, flex: pressableStyle ? 1 : undefined}, theme.isTV && style];
  const body = <>
    <Pressable {...binding} {...nativePressableProps(native)} ref={binding.ref} style={pressableStyle} testID={binding.testID} disabled={commandDisabled} focusable={eligible && !layerCovered} accessibilityRole="button" accessibilityLabel={label}
      accessibilityValue={waiting ? undefined : native.accessibilityValue ?? (fraction === undefined ? undefined : {min: 0, max: 100, now: Math.round(fraction * 100)})}
      onAccessibilityTap={commandDisabled ? undefined : native.onAccessibilityTap} onMagicTap={commandDisabled ? undefined : native.onMagicTap}
      accessibilityState={{...native.accessibilityState, busy: waiting || native.accessibilityState?.busy, disabled: disabled ?? native.accessibilityState?.disabled, ...(selection?.active ? {selected: selection.selected} : {})}}
      accessibilityActions={waiting ? [] : [
        ...(native.accessibilityActions ?? []),
        ...(onPlay && primaryAction !== 'play' ? [{name: 'play', label: defaultI18n.t('card.play', {title})}] : []),
        ...(onMore ? [{name: 'more', label: defaultI18n.t('card.more', {title})}] : []),
        ...(selection ? [{name: 'select', label: defaultI18n.t('card.select', {title})}] : []),
      ]}
      onAccessibilityAction={event => {
        if (commandDisabled) return;
        const name = event.nativeEvent.actionName;
        if (name === 'play') onPlay?.();
        else if (name === 'more') onMore?.();
        else if (name === 'select') selection?.active ? selection.onToggle() : selection?.onEnter();
        else native.onAccessibilityAction?.(event);
      }}
      {...touch.handlers}
      onTouchStart={event => {touch.handlers.onTouchStart(event); native.onTouchStart?.(event);}}
      onTouchMove={event => {touch.handlers.onTouchMove(event); native.onTouchMove?.(event);}}
      onTouchEnd={event => {touch.handlers.onTouchEnd(); native.onTouchEnd?.(event);}}
      onTouchCancel={event => {touch.handlers.onTouchCancel(); native.onTouchCancel?.(event);}}
      onPress={() => {if (!commandDisabled && !tvHeld.current && !touch.consumePress()) activateCard(actions);}}
      delayLongPress={native.delayLongPress}
      onLongPress={theme.isTV ? () => {if (!commandDisabled) {tvHeld.current = true; holdCard(actions, true);}} : undefined}
      onPressIn={() => {noteTouch(); tvHeld.current = false; setPressed(true);}}
      onPressOut={() => {setPressed(false); touch.end();}}
      onFocus={() => {
        binding.onFocus();
        menuRegistration.current?.();
        menuRegistration.current = !disabled && !waiting && onMore && theme.isTV ? registerFocusedMenu(owner.current, onMore) : undefined;
        setFocused(!focusFromTouch(theme.isTV)); onFocus?.();
      }}
      onBlur={() => {binding.onBlur(); menuRegistration.current?.(); menuRegistration.current = undefined; setFocused(false); touch.cancel(); onBlur?.();}}
      onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}>
      {children({focused: focused && !disabled, hovered: hovered && !disabled, pressed: pressed && !disabled, holding})}
    </Pressable>
    {!waiting && overlay?.({focused: focused && !disabled, hovered: hovered && !disabled, pressed: pressed && !disabled, holding})}
  </>;
  // On lite devices (1 GiB Vega sticks / low-RAM Fire TV), apply card focus scale directly on a
  // plain View so mounting 50+ Home cards avoids 50 Reanimated worklet/mapper registrations.
  const frame = motion.lite
    ? <View style={[frameStyle, nextScale !== 1 ? {transform: [{scale: nextScale}]} : undefined]}>{body}</View>
    : <AnimatedCardScale target={nextScale} style={frameStyle}>{body}</AnimatedCardScale>;
  return theme.isTV ? frame : <SelectionHoldFeedback active={holding || !selection?.active && (touch.phase === 'fired' || !!moreExpanded)} progress={touch.phase === 'fired' || moreExpanded ? 1 : 0} style={[{width, zIndex: holding || moreExpanded ? 4 : undefined}, style]}>{frame}</SelectionHoldFeedback>;
}

function ArtHoverBox({target, style, children}: {target: number; style?: StyleProp<ViewStyle>; children: ReactNode}) {
  const motion = useMotion(), scale = useSharedValue(target), prev = useRef(target);
  useEffect(() => {
    if (target === prev.current) return;
    prev.current = target;
    scale.value = withTiming(target, motion.timing('hover'));
  }, [target, motion, scale]);
  const artStyle = useAnimatedStyle(() => ({transform: [{scale: scale.value}]}));
  return <Animated.View style={[style, artStyle]}>{children}</Animated.View>;
}

function ArtFadeRing({visible, lite, style}: {visible: boolean; lite: boolean; style: StyleProp<ViewStyle>}) {
  if (lite) return <View pointerEvents="none" style={[style, {opacity: visible ? 1 : 0}]} />;
  return <AnimatedArtFadeRing visible={visible} style={style} />;
}

function AnimatedArtFadeRing({visible, style}: {visible: boolean; style: StyleProp<ViewStyle>}) {
  const motion = useMotion(), opacity = useSharedValue(visible ? 1 : 0), prev = useRef(visible);
  useEffect(() => {
    if (visible === prev.current) return;
    prev.current = visible;
    opacity.value = withTiming(visible ? 1 : 0, motion.timing('quick'));
  }, [visible, motion, opacity]);
  const fadeStyle = useAnimatedStyle(() => ({opacity: opacity.value}));
  return <Animated.View pointerEvents="none" style={[style, fadeStyle]} />;
}

/** Geometry belongs to the art, so focusing a poster never outlines its caption. */
export function ArtFrame({children, width, height, radius, focused, selected, hovered = false, holding = false, hoverScale, circle = false, style}: {
  children: ReactNode; width?: number; height?: number; radius?: number; focused: boolean; selected?: boolean; hovered?: boolean; holding?: boolean; hoverScale?: number; circle?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const waiting = useFocusWaiting();
  const t = useTheme(), motion = useMotion();
  const lite = motion.lite === true;
  const hoverTarget = !t.isTV && motion.transforms && !holding && hovered && !selected ? hoverScale ?? t.spec.card.hover.artScale : 1;
  // Lazy-mount focus and selection ring layers (along with their Reanimated shared values and
  // mappers) on first activation so resting TV/touch cards allocate zero Reanimated worklets.
  const everFocused = useRef(focused);
  if (focused) everFocused.current = true;
  const everSelected = useRef(!!selected || holding);
  if (selected || holding) everSelected.current = true;
  const r = circle && height !== undefined ? height / 2 : radius ?? t.spec.card.radius[t.column];
  const offset = t.spec.focus.offsetOuter[t.column], ring = t.spec.focus.ringWidth[t.column];
  const allowGlow = t.isTV && motion.effects?.glow !== false;
  const allowShadow = holding && motion.effects?.shadows !== false;
  const baseStyle = [{width, height, borderRadius: r, borderWidth: 0, backgroundColor: t.colors.raised}, style];
  const content = <>
    <View style={[height === undefined ? undefined : StyleSheet.absoluteFill, {overflow: 'hidden', borderRadius: r}]}>{waiting ? <View style={[StyleSheet.absoluteFill, {backgroundColor: t.colors.raisedHigh}]} /> : children}</View>
    {everSelected.current ? <ArtFadeRing visible={!!selected} lite={lite} style={[{position: 'absolute', top: -3, left: -3, right: -3, bottom: -3, borderRadius: r + 3, borderWidth: 3, borderColor: holding ? t.colors.text : t.colors.accentStrong,
      ...(allowShadow ? {shadowColor: t.colors.ink, shadowOpacity: 0.9, shadowOffset: {width: 0, height: 24}, shadowRadius: 20, elevation: 8} : {})}]} /> : null}
    {everFocused.current ? <ArtFadeRing visible={focused} lite={lite} style={[{position: 'absolute', top: -offset - ring, left: -offset - ring, right: -offset - ring, bottom: -offset - ring, borderRadius: r + offset + ring, borderWidth: ring, borderColor: t.colors.focus,
      ...(allowGlow ? {boxShadow: [{offsetX: t.spec.focus.glow.x, offsetY: t.spec.focus.glow.y, blurRadius: t.spec.focus.glow.blur, spreadDistance: t.spec.focus.glow.spread, color: alpha(t.colors.accentStrong, t.spec.focus.glow.alpha)}]} : {})}]} /> : null}
  </>;
  if (t.isTV || lite) return <View style={baseStyle}>{content}</View>;
  return <ArtHoverBox target={hoverTarget} style={baseStyle}>{content}</ArtHoverBox>;
}

/**
 * A card's fact line. `fit` says what happens when the facts do not fit on one line:
 * - `cut` (TV and fixed slots): each fact ellipsizes;
 * - `wrap` (rows with room: episode and search rows): a fact that does not fit moves to the next line whole;
 * - `drop` (under a poster or square, where a grid gives the caption a fixed height): one line, always whole. Every fact
 *   takes the same fixed line height and the box is exactly that line, so no fact is taller than the box; facts that do
 *   not fit wrap out of it and are left out whole from the end (owner's rule: a secondary fact gives way first). Only the
 *   first fact may shrink, when it stands alone, and then it ends in "…". The hidden facts stay in the card's spoken name.
 */
export function Parts({parts = [], style, gap = 8, strong = false, fit = 'cut', lines = 1}: {parts?: readonly FactPart[]; style?: StyleProp<TextStyle>; gap?: number; strong?: boolean; fit?: 'cut' | 'wrap' | 'drop'; lines?: number}) {
  const t = useTheme();
  if (!parts.length) return null;
  const formatted = parts.map(part => {
    const next = formatHumanIsoDatesInText(part.text, defaultI18n.locale);
    return next === part.text ? part : {...part, text: next};
  });
  // On one line the longest fact gives way: a year or an episode number ("S1 E1") is never cut for an episode's name.
  const longest = formatted.reduce((a, b) => b.text.length > a.text.length ? b : a);
  const textStyle = (part: FactPart): StyleProp<TextStyle> => [
    t.type.cardSubtitle, {color: t.colors.textTertiary, flexShrink: part === longest ? 1 : 0},
    (strong || part.role === 'identity' || part.role === 'status') && {fontFamily: t.type.captionStrong.fontFamily, color: part.role === 'status' ? t.colors.accentStrong : t.colors.textSecondary}, style,
  ];
  if (fit === 'drop') {
    // The caption token's size sets one line for every fact; the system text size scales a Text's line height and this box alike.
    const line = Math.ceil((StyleSheet.flatten([t.type.cardSubtitle, style]).fontSize ?? 12) * factLineRatio);
    return <View style={{flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: gap, minWidth: 0, overflow: 'hidden', height: line * t.fontScale}}>{formatted.map((part, index) =>
      <Text key={part.id} numberOfLines={1} ellipsizeMode="tail" style={[textStyle(part), {lineHeight: line, flexShrink: index === 0 ? 1 : 0}]}>{part.text}</Text>)}</View>;
  }
  return <View style={{flexDirection: 'row', alignItems: 'baseline', minWidth: 0, overflow: 'hidden', ...(fit === 'wrap' ? {flexWrap: 'wrap', columnGap: gap, rowGap: 2} : {gap})}}>{formatted.map(part =>
    <Text key={part.id} numberOfLines={lines} ellipsizeMode="tail" style={[textStyle(part), lines > 1 && {textAlign: 'center'}]}>{part.text}</Text>)}</View>;
}
/** A fact line's height as a share of its size in `drop` mode: room for a bold, status or fallback-font (CJK, emoji) fact. */
const factLineRatio = 1.4;

export function Caption({title, titleLines, onCaptionLayout, captionLines, caption, detail, density, titleTextStyle, titleMargin, captionTextStyle, selected, centered, focused, tvRestingSecondary, lines = titleLines ?? 1}: Pick<CardProps, 'title' | 'titleLines' | 'onCaptionLayout' | 'captionLines' | 'caption' | 'detail' | 'density' | 'titleTextStyle' | 'titleMargin' | 'captionTextStyle'> & {selected?: boolean; centered?: boolean; focused?: boolean; tvRestingSecondary?: boolean; lines?: number}) {
  const t = useTheme(), waiting = useFocusWaiting();
  const displayTitle = formatHumanIsoDatesInText(title, defaultI18n.locale);
  const compact = density === 'grid' && !t.isTV, slot = t.scale.card.caption, top = titleMargin ?? (compact ? 7 : slot.gap);
  // R5: a reserved slot. The title and the line under it keep their boxes when the card has no second line (and when a
  // title that may take two lines takes one), so the cards of a row line up and the row's height includes its captions.
  const titleTextStyles = [t.type.cardTitle, compact ? titleStyle(t, 12.5, 600) : {lineHeight: slot.titleLine}, {color: selected ? t.colors.accentStrong : t.isTV && tvRestingSecondary && !focused ? t.colors.textSecondary : t.colors.text, textAlign: centered ? 'center' as const : 'left' as const}, titleTextStyle];
  const reserved = compact ? undefined : Math.ceil((slot.titleLine * lines + slot.subtitleLine) * t.fontScale) + slot.subtitleGap;
  return <View accessibilityElementsHidden={waiting} importantForAccessibility={waiting ? 'no-hide-descendants' : 'auto'}
    onLayout={onCaptionLayout && (event => onCaptionLayout(event.nativeEvent.layout.height + top))}
    style={{opacity: waiting ? 0 : 1, marginTop: top, minHeight: reserved, gap: slot.subtitleGap, alignItems: centered ? 'center' : undefined}}>
    {/* A grid or shelf (it measures its captions, `onCaptionLayout`) keeps one row height: the title takes its lines at most
 and ends in "…" on a whole word; the card's own label still reads the whole title. */}
    {/* `titleLines={0}` is no cap (Search's result rows wrap the whole title, as before): the fitter is for a cap only. */}
    {onCaptionLayout && lines > 0 ? <View style={{alignSelf: 'stretch', flexDirection: 'row'}}><GuideProgrammeTitle title={displayTitle} lines={lines} style={titleTextStyles}/></View>
      : <Text numberOfLines={lines} ellipsizeMode="tail" style={titleTextStyles}>{displayTitle}</Text>}
    <Parts parts={caption} fit={captionLines === 2 ? 'wrap' : t.isTV ? 'cut' : 'drop'} lines={captionLines} style={[compact && titleStyle(t, 11.5, 600), captionTextStyle]} /><Parts parts={detail} fit={t.isTV ? 'cut' : 'drop'} style={[compact && titleStyle(t, 11.5, 600), captionTextStyle]} />
  </View>;
}

export function Progress({value, height, radius = 4, paused = false, style}: {value?: number; height?: number; radius?: number; paused?: boolean; style?: StyleProp<ViewStyle>}) {
  const t = useTheme(), p = cardProgress(value);
  if (p === undefined) return null;
  return <View pointerEvents="none" style={[{height: height ?? t.spec.card.progress.height[t.column], overflow: 'hidden', borderRadius: radius, backgroundColor: alpha(t.colors[t.spec.card.progress.track], t.spec.card.progress.trackAlpha)}, style]}>
    <View style={{height: '100%', width: `${p * 100}%`, borderRadius: radius, backgroundColor: paused ? t.colors.textTertiary : t.colors[t.spec.card.progress.fill]}} />
  </View>;
}

/** Native linear-gradient card scrim (replaces per-card react-native-svg subtrees on 20-50 visible cards). */
export function Scrim({horizontal = false, start = 0.45, opacity = 0.85}: {horizontal?: boolean; start?: number; opacity?: number}) {
  const t = useTheme();
  const clampedStart = Math.max(0, Math.min(0.85, start));
  const span = 1 - clampedStart;
  const mid = Number((clampedStart + span * 0.45).toFixed(3));
  const deep = Number((clampedStart + span * 0.78).toFixed(3));
  const pct = (value: number) => `${Math.round(value * 1000) / 10}%`;
  const direction = horizontal ? 'to right' : 'to bottom';
  const startAlpha = clampedStart > 0 ? opacity * 0.08 : 0;
  const backgroundImage = `linear-gradient(${direction}, ${alpha(t.colors.ink, 0)} 0%, ${alpha(t.colors.ink, startAlpha)} ${pct(clampedStart)}, ${alpha(t.colors.ink, opacity * 0.52)} ${pct(mid)}, ${alpha(t.colors.ink, opacity * 0.86)} ${pct(deep)}, ${alpha(t.colors.ink, opacity)} 100%)`;
  return <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFill, {experimental_backgroundImage: backgroundImage}]} />;
}

/** A chip on a picture. `watched` is the check alone, or the check and its words when given them; `playing` is white
 * with the playing bars (desktop-player f6, tablet-play 2a). */
export function Badge({children, kind = 'plain'}: {children?: ReactNode; kind?: 'new' | 'plain' | 'watched' | 'playing'}) {
  const t = useTheme(), playing = kind === 'playing', ink = playing ? t.colors.ink : kind === 'new' ? t.colors[t.spec.card.badge.foreground] : t.colors.text;
  const words = children !== undefined && <Text numberOfLines={1} style={[t.type.badge, {color: ink}]}>{children}</Text>;
  return <View style={{flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: t.spec.card.badge.paddingX[t.column], paddingVertical: t.spec.card.badge.paddingY[t.column], borderRadius: t.spec.card.badge.radius[t.column],
    backgroundColor: kind === 'new' ? t.colors[t.spec.card.badge.background] : playing ? t.colors.text : alpha(t.colors.ink, 0.72)}}>
    {kind === 'watched' && <Icon name="i-check" size={children === undefined ? t.isTV ? 22 : 16 : t.isTV ? 18 : 13} color={t.colors.text} />}
    {playing && <View style={{flexDirection: 'row', alignItems: 'flex-end', gap: 2}}>{[.55, 1, .38].map((factor, index) => <View key={index} style={{width: 3, height: 12 * factor, borderRadius: 1.5, backgroundColor: ink}}/>)}</View>}
    {words}
  </View>;
}

/** TV's watched mark on an episode still: the check alone in an ink disc (tv-detail 4 `.ep .wk`). */
export function WatchedDisc() {
  const t = useTheme(), disc = t.spec.episode.watchedTV;
  return <View style={{width: disc.disc, height: disc.disc, borderRadius: disc.disc / 2, alignItems: 'center', justifyContent: 'center', backgroundColor: alpha(t.colors.ink, disc.inkAlpha)}}>
    <Icon name="i-check" size={disc.glyph} color={t.colors.text}/>
  </View>;
}

/** A separate phone/pointer action; TV keeps its one root focus and real hold-OK menu. */
export function CardAction({name, label, onPress, size = 40, style, color, testID, focusId}: {testID?: string; focusId?: string; name: IconName; label: string; onPress: () => void; size?: number; style?: StyleProp<ViewStyle>; color?: string}) {
  const t = useTheme();
  const {waiting, ...binding} = useFocusTarget({focusId, testID});
  return <Pressable {...binding} accessibilityRole="button" accessibilityLabel={label} hitSlop={Math.max(0, (44 - size) / 2)} onPress={event => {event.stopPropagation(); if (!waiting) onPress();}} style={({pressed}) => [{width: size, height: size, borderRadius: size / 2, alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.text, opacity: pressed ? 0.8 : 1}, style]}>
    <Icon name={name} size={20} color={color ?? t.colors.ink} />
  </Pressable>;
}

const NATIVE_PRESSABLE_PROP_NAMES = new Set(['accessible', 'accessibilityHint', 'accessibilityValue', 'accessibilityLiveRegion', 'accessibilityElementsHidden', 'importantForAccessibility', 'accessibilityLanguage', 'accessibilityLabelledBy', 'accessibilityIgnoresInvertColors', 'accessibilityViewIsModal', 'nativeID', 'collapsable', 'hitSlop', 'pressRetentionOffset', 'delayLongPress', 'unstable_pressDelay', 'android_disableSound', 'android_ripple', 'focusable', 'nextFocusDown', 'nextFocusForward', 'nextFocusLeft', 'nextFocusRight', 'nextFocusUp', 'tvParallaxProperties', 'onLayout', 'onAccessibilityEscape', 'onMagicTap', 'onAccessibilityTap', 'onTouchStart', 'onTouchEnd', 'onTouchCancel']);

/** Composite-only inputs never reach a native view (in particular authenticated image sources). */
function nativePressableProps(props: Record<string, unknown>): PressableProps {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(props)) if (NATIVE_PRESSABLE_PROP_NAMES.has(name)) out[name] = props[name];
  return out as PressableProps;
}

export function titleStyle(theme: Pick<Theme, 'textScale'>, size: number, weight: 600 | 700 | 800 = 700, tracking = 0): TextStyle {
  return nativeType({size, weight, tracking, lineHeight: 'normal'}, theme.textScale);
}
