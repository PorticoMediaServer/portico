import React, {useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {Platform, Pressable, Text, View, type StyleProp, type TextStyle, type ViewProps, type ViewStyle} from 'react-native';
import Animated, {runOnJS, useAnimatedScrollHandler, useSharedValue} from 'react-native-reanimated';
import {defaultI18n} from '../../../../../packages/i18n/src';
import {Icon} from '../Icon';
import {textLines, useTheme} from '../theme';
import {useLiteEffects} from '../useMotion';
import {FocusItem, FocusProvider, FocusRegion, focusTestID, useCovered, useOptionalFocusRegistry, type FocusRegionProps} from '../focus';
import {reconcileRowSlots, indexRowSlots, visibleRowSlots, rowNeedsPage, type RowPage} from './row-state';
import {useRowPageBoundary} from '../focus/page-boundary';
import {useReplacementRefocus} from '../focus/replacement-refocus';
import {useFocusAnchor} from './FocusAnchor';
import {frameSpec, tvFocusRoom} from '@portico/design';
import {FrameRhythm} from '../frames/metrics';
import {captionItemHeight, tvRowRailClip} from './model';
import {MotionItem} from './MotionItem';
import {formatShelfHeading} from './cinematic';
import {itemSelection, type LayoutItemContext, type LayoutSelection} from './types';
import {TVRow} from './TVRow';

export type RowProps<T> = {
  title: string;
  /** Existing TV compositions may already draw their authored heading. */
  showHeading?: boolean;
  /** The drawn heading column for this composition; absent keeps the role's own rowHeading. */
  headingStyle?: StyleProp<TextStyle>;
  subtitle?: ReactNode;
  items: readonly T[];
  getKey: (item: T) => string;
  /** Focus identity may include kind/source/library while selection retains its existing data key. */
  getFocusId?: (item: T) => string;
  /** Which painted slots the native region may land on. Absent means every slot; identities, order,
   * context and positions are untouched - only the declared region order/entry is filtered, and a
   * waiting page host always stays because it is a cursor, not an item. */
  isFocusable?: (item: T) => boolean;
  renderItem: (item: T, context: LayoutItemContext) => ReactNode;
  itemWidth: number;
  itemHeight: number;
  /** Keep space for the tallest measured card in a shelf whose contents wrap. */
  growItems?: boolean;
  /** Caption allowance at OS fontScale 1; artwork remains unscaled. */
  captionHeight?: number;
  gap?: number;
  gutter?: number;
  rightGutter?: number;
  onSeeAll?: () => void;
  selection: LayoutSelection;
  onVisibleRange?: (first: number, last: number) => void;
  /** Raw data keys for intersecting real slots only; excludes overscan, waiting and separately pinned focus. */
  onVisibleKeys?: (keys: readonly string[]) => void;
  onItemFocus?: (item: T, index: number) => void;
  onRepeatingChange?: (repeating: boolean) => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  /** Actual measured width may be supplied before native onLayout (Home uses its measured viewport). */
  initialViewportWidth?: number;
  /** The vertical window may unmount a shelf; this screen-owned memory keeps its place. */
  scrollMemory?: {offset: number};
  focus?: Omit<FocusRegionProps, 'children' | 'order' | 'orientation'>;
  paging?: RowPage<T>;
  /** As `paging.refocus`, for a row with no page model of its own (an index-keyed window whose slots stay and go inert). */
  refocus?: RowPage<T>['refocus'];
};

export type SeeAllLinkProps = Readonly<{label: string; onPress: () => void; accessibilityHint?: string; testID?: string;
  onFocus?: () => void; onBlur?: () => void; style?: StyleProp<ViewStyle>}>;
/** A section's "See all ›" at the end of its heading (phone-detail `.dh .a`, desktop-browse rows): the `seeAll` role in the
 * tertiary colour with its chevron, flush with the heading's end (no padding; the hit area is a slop). A row's own wide
 * heading and a title page's Cast and crew draw it. */
export function SeeAllLink({label, onPress, accessibilityHint, testID, onFocus, onBlur, style}: SeeAllLinkProps) {
  const theme = useTheme();
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={accessibilityHint} onPress={onPress} onFocus={onFocus} onBlur={onBlur} hitSlop={10}
    style={[{marginLeft: 'auto', minHeight: theme.scale.icon.tertiary.size, flexDirection: 'row', alignItems: 'center', gap: theme.space.hairline * 2}, style]}>
    <Text style={[theme.type.seeAll, {color: theme.colors.textTertiary, includeFontPadding: false}]}>{label}</Text>
    <Icon name="i-right" size={theme.scale.icon.tertiary.size} color={theme.colors.textTertiary}/>
  </Pressable>;
}

function ArrowBackdrop({back}: {back: boolean}) {
  const {colors} = useTheme();
  const base = colors.ink.slice(0, 7);
  const backgroundImage = `linear-gradient(${back ? 'to right' : 'to left'}, ${base}e6 0%, ${base}00 100%)`;
  return <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={{position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, experimental_backgroundImage: backgroundImage}}/>;
}

export function Row<T>(props: RowProps<T>) {
  return <FocusProvider><RowContent {...props} /></FocusProvider>;
}

function RowContent<T>({title, showHeading = true, headingStyle, subtitle, items, getKey, getFocusId = getKey, isFocusable, renderItem, itemWidth, itemHeight: authoredItemHeight, growItems, captionHeight = 0, gap, gutter, rightGutter, onSeeAll, selection, onVisibleRange, onVisibleKeys, onItemFocus, onRepeatingChange, style, testID, focus, paging, refocus: ownRefocus, initialViewportWidth = 0, scrollMemory}: RowProps<T>) {
  const theme = useTheme();
  const [measured, setMeasured] = useState<{layout: string; height: number}>();
  const layout = `${itemWidth}:${theme.fontScale}:${theme.textScale}`;
  const itemHeight = Math.max(captionItemHeight(authoredItemHeight, captionHeight, theme.fontScale), growItems && measured?.layout === layout ? measured.height : 0);
  const measureCard: ViewProps['onLayout'] = ({nativeEvent}) => {
    const height = nativeEvent.layout.height;
    setMeasured(previous => previous?.layout === layout && previous.height >= height ? previous : {layout, height});
  };
  const initialOffset = useRef(scrollMemory?.offset ?? 0);
  const leading = gutter ?? theme.gutter, trailing = rightGutter ?? (theme.isTV ? theme.layout.gutter.tvRight : theme.gutter);
  const {clipLeft, trackLeading} = tvRowRailClip(theme.isTV, leading, theme.layout?.gutter?.tv ?? theme.gutter);
  const [width, setWidth] = useState(Math.max(0, initialViewportWidth - clipLeft)), [offset, setOffset] = useState(initialOffset.current), [hovered, setHovered] = useState(false), [focused, setFocused] = useState<string>();
  const publishOffset = useCallback((value: number) => {if (scrollMemory) scrollMemory.offset = value; setOffset(value);}, [scrollMemory]);
  const registry = useOptionalFocusRegistry();
  const regionId = focus?.id;
  const trackFocusRegion = theme.isTV && !!regionId && !!registry;
  const subscribe = useCallback((listener: () => void) => trackFocusRegion ? registry.subscribeRegion(regionId, listener) : noop, [regionId, registry, trackFocusRegion]);
  const getSnapshot = useCallback(() => trackFocusRegion ? registry.regionSnapshot(regionId) : 0, [regionId, registry, trackFocusRegion]);
  useSyncExternalStore(trackFocusRegion ? subscribe : noSubscription, trackFocusRegion ? getSnapshot : zeroSnapshot, trackFocusRegion ? getSnapshot : zeroSnapshot);
  const owned = theme.isTV && focus ? !!registry?.isRegionActive(focus.id) : focused !== undefined;
  const previous = useRef<{regionId?: string; index: ReturnType<typeof indexRowSlots<T>>} | undefined>(undefined);
  const fulfilledId = paging?.fulfilled?.waitingId, fulfilledItem = paging?.fulfilled?.firstItemId;
  const waitingId = paging?.waitingId, waitingItem = paging?.waitingItem, hasMore = paging?.hasMore, failed = paging?.failed;
  const rowIndex = useMemo(() => {
    const before = previous.current?.regionId === regionId ? previous.current?.index.slots ?? [] : [];
    return indexRowSlots(reconcileRowSlots(before, items, getKey, theme.isTV && owned,
      waitingId && waitingItem !== undefined ? {waitingId, waitingItem, hasMore: !!hasMore, failed, loading: false, requestNext: noop,
        fulfilled: fulfilledId ? {waitingId: fulfilledId, firstItemId: fulfilledItem} : undefined} : undefined, getFocusId));
  }, [failed, fulfilledId, fulfilledItem, getFocusId, getKey, hasMore, items, owned, regionId, theme.isTV, waitingId, waitingItem]);
  useLayoutEffect(() => {previous.current = {regionId, index: rowIndex};}, [regionId, rowIndex]);
  // paging.refocus (or refocus): a replacement that took away the slot holding TV focus names where focus stays in the
  // row (kit/focus/replacement-refocus). A slot that stays but is no longer actionable has lost focus just the same.
  const refocus = theme.isTV ? ownRefocus ?? paging?.refocus : undefined, refocusId = refocus?.focusId;
  const lostFocus = useReplacementRefocus(registry, regionId, refocus, useCovered(), childId => {
    const slot = rowIndex.byFocus.get(childId);
    return !slot || !!isFocusable && !slot.waiting && !isFocusable(slot.item);
  });
  // The native boundary is the actionable part of the same painted order: every slot keeps its
  // identity, and an inert one simply is not a destination the region hands the platform.
  const activeOrder = useMemo(() => {
    if (!isFocusable) return rowIndex.order;
    const inert = new Set(rowIndex.slots.filter(slot => !slot.waiting && !isFocusable(slot.item)).map(slot => slot.focusId));
    return rowIndex.order.filter(focusId => !inert.has(focusId));
  }, [isFocusable, rowIndex]);
  // Only an opted-in predicate filters the declared entry. Without one, the entry is passed on
  // exactly as before, including an entry that the order does not contain.
  const activeEntry = !isFocusable || (focus?.entry && activeOrder.includes(focus.entry)) ? focus?.entry : undefined;
  const focusedSlot = focused ? rowIndex.byFocus.get(focused) : undefined;
  const remembered = focus ? registry?.remembered(focus.id) : focused;
  const [arrowFocus, setArrowFocus] = useState<'back' | 'forward' | 'all'>();
  const anchor = useFocusAnchor(true, focused !== undefined, theme.isTV ? 'start' : 'visible');
  const offsetRestored = useRef(false);
  useLayoutEffect(() => {
    if (offsetRestored.current) return;
    offsetRestored.current = true;
    if (scrollMemory) anchor.offset.value = initialOffset.current;
  }, [anchor.offset, scrollMemory]);
  const anchorItem = anchor.anchor;
  const stride = itemWidth + (gap ?? theme.spec.shelf.gap[theme.column]);
  // The TV track starts directly below the heading margin. Reserve room above
  // its viewport for the scaled outer ring without moving the drawn card edge.
  // R5: on a frame, the frame owns the space between rows. The room the track keeps round its cards (a TV card's focus
  // growth and ring, a pressed card's shadow) is taken back by the scroller's negative margins, so the Row adds nothing
  // of its own: its box is its heading, `rowHeadingGap`, and its cards with their captions. A screen not yet on a frame
  // keeps the padding its own spacing was written against, until Stage 2 moves it.
  const framed = useContext(FrameRhythm), bleed = framed ? frameSpec.rhythm.rowBleed[theme.form] : undefined;
  // R1, TV: the track gives a focused card its growth, ring and glow (`tvFocusRoom`), so the scroller never cuts them.
  // An unframed TV screen keeps the bottom its spacing was written against (the growth and ring room, at least 14) and
  // the scroller takes back the rest.
  const room = theme.isTV ? tvFocusRoom(itemWidth, itemHeight, 'card') : undefined;
  const kept = room ? Math.max(bleed ?? 14, Math.ceil(itemHeight * (theme.spec.focus.scale.card.tv - 1) / 2 + (theme.spec.focus.offsetOuter.tv + theme.spec.focus.ringWidth.tv) * theme.spec.focus.scale.card.tv)) : 0;
  const top = room ? room.top : bleed ?? theme.spec.shelf.phonePaddingTop;
  const bottom = room ? room.bottom : bleed ?? theme.spec.shelf.phonePaddingBottom;
  const naturalExtent = trackLeading + Math.max(0, rowIndex.length * stride - (stride - itemWidth)) + trailing;
  // Clamp TV horizontal rows at their natural content extent so the final card stops at the right
  // gutter and focus walks rightward across the last visible cards instead of pulling blank space into view.
  const extent = naturalExtent;
  const first = Math.max(0, Math.floor((offset - trackLeading) / stride));
  const last = Math.min(rowIndex.length - 1, Math.max(first, Math.ceil((offset + width - trackLeading) / stride) - 1));
  const recovery = focus ? registry?.recovery(focus.id) ?? [] : focused ? [{childId: focused, order: previous.current?.index.order ?? []}] : [];
  const visible = visibleRowSlots(rowIndex, first, last, focused, remembered, refocusId && lostFocus !== undefined ? [...recovery, {childId: refocusId, order: []}] : recovery);
  // Only an item added after this row's first paint fades in; scrolling into the window never does.
  const seen = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {const ids = seen.current ?? new Set<string>(); for (const slot of rowIndex.slots) ids.add(slot.focusId); seen.current = ids;}, [rowIndex]);
  useEffect(() => {if (width && last >= first) onVisibleRange?.(first, Math.min(items.length - 1, last));}, [first, items.length, last, onVisibleRange, width]);
  const visibleKeys = useMemo(() => {
    const keys: string[] = [];
    if (width) for (let position = first; position <= last; position++) {
      const slot = rowIndex.byPosition.get(position);
      if (slot && !slot.waiting && trackLeading + position * stride < offset + width && trackLeading + position * stride + itemWidth > offset) keys.push(slot.id);
    }
    return keys;
  }, [first, itemWidth, last, offset, rowIndex, stride, trackLeading, width]);
  useEffect(() => {onVisibleKeys?.(visibleKeys);}, [onVisibleKeys, visibleKeys]);
  const anchorIntent = useRef('');
  useEffect(() => {
    if (!focusedSlot || !width) {anchorIntent.current = ''; return;}
    const intent = `${focused}:${focusedSlot?.position}:${width}:${itemWidth}:${trackLeading}:${trailing}:${stride}`;
    if (intent === anchorIntent.current) return;
    anchorIntent.current = intent;
    // Content arrivals alone never retarget a focused slot.
    anchorItem(trackLeading + focusedSlot.position * stride, itemWidth, width, extent, trackLeading, trailing);
  }, [anchorItem, extent, focused, focusedSlot, itemWidth, stride, trackLeading, trailing, width]);
  const requestedPage = useRef<string | undefined>(undefined);
  useEffect(() => {
    const requestId = paging?.waitingId;
    if (!requestId || requestedPage.current === requestId || !rowNeedsPage(focusedSlot?.position ?? last, items.length, paging)) return;
    requestedPage.current = requestId;
    paging?.requestNext();
  }, [focusedSlot?.position, items.length, last, paging]);
  useEffect(() => {onRepeatingChange?.(anchor.repeating);}, [anchor.repeating, onRepeatingChange]);
  // Native boundary notifications request data only; the native guide still chooses every target.
  // The tail boundary belongs to the last slot the viewer can actually land on; when the predicate
  // is absent this is exactly the old last painted slot, and a waiting host is still a real host.
  const boundaryId = useMemo(() => {
    const painted = rowIndex.slots.filter(slot => !slot.waiting);
    // Opted in: only a slot the viewer can land on may own the tail, so an all-inert row installs no
    // boundary at all rather than an inert painted one. Absent the predicate the old tail stands.
    if (isFocusable) return painted.filter(slot => isFocusable(slot.item)).at(-1)?.focusId;
    return painted.at(-1)?.focusId;
  }, [isFocusable, rowIndex]);
  useRowPageBoundary(theme.isTV && !!focus, registry, focus?.id, boundaryId, paging);
  const reported = useSharedValue('');
  const scrollOffset = anchor.offset;
  const onScroll = useAnimatedScrollHandler(event => {
    const x = event.contentOffset.x;
    scrollOffset.value = x;
    const next = `${Math.floor((x - trackLeading) / stride)}:${Math.ceil((x + width - trackLeading) / stride)}`;
    if (reported.value !== next) {reported.value = next; runOnJS(publishOffset)(x);}
  });
  // A focus move or a scroll renders the row again; a card whose own values did not change keeps the
  // element it had, so React leaves it as it was and the move draws only the cards it changes. Its
  // focus and blur call into the row with the card's own values (the latest onItemFocus is used).
  const latestItemFocus = useRef(onItemFocus);
  latestItemFocus.current = onItemFocus;
  const onCellFocus = useCallback((focusId: string, item: T, position: number, waiting: boolean) => {
    setFocused(focusId); if (!waiting) latestItemFocus.current?.(item, position);
  }, []);
  const onCellBlur = useCallback((focusId: string) => setFocused(current => current === focusId ? undefined : current), []);
  const cards = useRef(new Map<string, {inputs: readonly unknown[]; element: ReactNode}>());
  const card = (slot: (typeof visible)[number], itemTestID: string | undefined): ReactNode => {
    const {item, id, focusId, waiting, position} = slot;
    const itemSelected = itemSelection(selection, id);
    const menuOpen = (selection as {isMenuOpen?: (key: string) => boolean} | undefined)?.isMenuOpen?.(id);
    const inputs = [renderItem, item, id, itemTestID, waiting, position, selection, itemSelected?.active, itemSelected?.selected, menuOpen] as const;
    const kept = cards.current.get(focusId);
    if (kept && kept.inputs.every((value, index) => Object.is(value, inputs[index]))) return kept.element;
    // Cache FocusItem together with the card element so row re-renders preserve React bailout
    // instead of publishing a fresh ItemContext object to every unchanged CardFrame.
    const element = <FocusItem focusId={focusId} testID={itemTestID} waiting={waiting}>
      {renderItem(item, {id, focusId, testID: itemTestID, waiting, index: position, selection: itemSelected,
        onFocus: () => onCellFocus(focusId, item, position, waiting), onBlur: () => onCellBlur(focusId)})}
    </FocusItem>;
    cards.current.set(focusId, {inputs, element});
    return element;
  };
  // Cards that left the row are forgotten once the row has drawn without them.
  useEffect(() => {
    const shown = new Set(visible.map(slot => slot.focusId));
    for (const focusId of [...cards.current.keys()]) if (!shown.has(focusId)) cards.current.delete(focusId);
  });
  const lite = useLiteEffects();
  const controlStyle = (selected: boolean) => ({borderWidth: selected ? theme.spec.focus.ringWidth[theme.column] : 0, borderColor: theme.colors.focus, borderRadius: theme.baseRadii.control});
  const displayTitle = formatShelfHeading(title);
  const headingTracking = {letterSpacing: (theme.type.rowHeading.fontSize ?? 18) * -0.025};
  const tvHeadingHeight = theme.isTV ? (theme.type.rowHeading.lineHeight ?? Math.ceil((theme.type.rowHeading.fontSize ?? 24) * 1.4)) : undefined;
  const tvSingleLine = theme.isTV ? textLines?.(1) : undefined;
  return <View testID={testID} onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)} style={style}>
    {/* Touch headings wrap freely; TV headings lock to a fixed single-line height so every anchored row shares one uniform baseline under the pinned hero. */}
    {showHeading && <View style={{flexDirection: 'row', flexWrap: theme.isTV ? 'nowrap' : 'wrap', alignItems: 'baseline', ...(tvHeadingHeight !== undefined ? {height: tvHeadingHeight, overflow: 'hidden'} : {}), columnGap: theme.spec.shelf.headingGap[theme.column], rowGap: 2, paddingLeft: leading, paddingRight: trailing, marginBottom: framed ? frameSpec.rhythm.rowHeadingGap[theme.form] : theme.spec.shelf.headingMargin[theme.column]}}>
      {/* Clickable shelf headings carry a subtle › browse chevron cue; wider forms also retain SeeAllLink at the trailing edge. TV has no See all control. */}
      {onSeeAll && !theme.isTV ? <Pressable testID={testID && theme.form === 'phone' ? `${testID}-see-all` : undefined} accessibilityRole="button" accessibilityLabel={displayTitle} accessibilityHint={defaultI18n.t('shelf.seeAll')} onPress={onSeeAll}
        onFocus={() => setArrowFocus('all')} onBlur={() => setArrowFocus(undefined)} style={[{minHeight: 24, flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1}, controlStyle(arrowFocus === 'all')]}>
        <Text accessibilityRole="header" style={[theme.type.rowHeading, headingTracking, headingStyle, {color: theme.colors.text, flexShrink: 1, includeFontPadding: false}]}>{displayTitle}</Text>
        <View style={{opacity: 0.72}}><Icon name="i-right" size={18} color={theme.colors.textTertiary} /></View>
      </Pressable> : <Text accessibilityRole="header" {...tvSingleLine} style={[theme.type.rowHeading, headingTracking, headingStyle, {color: theme.colors.text, flexShrink: 1, includeFontPadding: false}]}>{displayTitle}</Text>}
      {subtitle && <View style={{flexShrink: 1}}>{typeof subtitle === 'string' ? <Text style={[theme.layoutMode === 'phone' ? theme.type.caption : theme.type.rowSubtitle, {color: theme.colors.textTertiary, includeFontPadding: false}]} {...tvSingleLine}>{subtitle}</Text> : subtitle}</View>}
      {onSeeAll && !theme.isTV && theme.form !== 'phone' && <SeeAllLink testID={testID ? `${testID}-see-all` : undefined} label={defaultI18n.t('next.layout.seeAll')} accessibilityHint={displayTitle} onPress={onSeeAll}
        onFocus={() => setArrowFocus('all')} onBlur={() => setArrowFocus(undefined)} style={controlStyle(arrowFocus === 'all')}/>}

    </View>}
    <RowRegion focus={theme.isTV ? focus : undefined} order={activeOrder} entry={activeEntry}
      enabled={isFocusable && activeOrder.length === 0 ? false : undefined}>
    <TVRow><Animated.ScrollView horizontal ref={anchor.scrollRef}
      scrollEnabled={theme.isTV && (Platform?.OS === 'android' || (Platform?.OS as string | undefined) === 'kepler') ? false : undefined}
      focusable={theme.isTV && (Platform?.OS === 'android' || (Platform?.OS as string | undefined) === 'kepler') ? false : undefined}
      style={[framed ? {marginTop: -top, marginBottom: -bottom} : theme.isTV ? {marginTop: -top, marginBottom: kept - bottom} : undefined, clipLeft ? {marginLeft: clipLeft, overflow: 'hidden'} : undefined, anchor.scrollStyle]} onLayout={event => setWidth(event.nativeEvent.layout.width)}
      onScroll={onScroll} scrollEventThrottle={16} showsHorizontalScrollIndicator={false} onScrollBeginDrag={anchor.stop}
      contentOffset={scrollMemory ? {x: initialOffset.current, y: 0} : undefined}
      onScrollEndDrag={scrollMemory ? event => publishOffset(event.nativeEvent.contentOffset.x) : undefined}
      onMomentumScrollEnd={scrollMemory ? event => publishOffset(event.nativeEvent.contentOffset.x) : undefined}
      snapToInterval={theme.isTV ? undefined : stride} decelerationRate="fast" disableIntervalMomentum={!theme.isTV}
      scrollAnimationEnabled={false} onTouchStart={anchor.stop} removeClippedSubviews={false}>
      <View style={{width: extent, height: itemHeight + top + bottom}}>
        {visible.map(slot => {
          const {item, id, focusId, waiting, position} = slot;
          const itemTestID = focus ? focusTestID(focus.id, focusId) : testID ? `${testID}-item-${encodeURIComponent(focusId)}` : undefined;
          const slotStyle = {position: 'absolute' as const, left: trackLeading + position * stride, top, width: itemWidth, height: growItems ? undefined : itemHeight};
          const slotBody = card(slot, itemTestID);
          // On lite-tier devices and Android TV, bypass the MotionItem wrapper completely to avoid
          // per-slot Reanimated layout/enter worklets and extra wrapper fibers during shelf scrolling.
          const androidTV = theme.isTV && Platform?.OS === 'android';
          if (lite || androidTV) {
            return <View key={focusId} onLayout={growItems ? measureCard : undefined} style={slotStyle}>{slotBody}</View>;
          }
          return <MotionItem key={focusId} enter={!!seen.current && !seen.current.has(focusId)} exit={false} staticLayout={false}
            onLayout={growItems ? measureCard : undefined} style={slotStyle}>{slotBody}</MotionItem>;
        })}
      </View>
    </Animated.ScrollView></TVRow>
    </RowRegion>
    {!theme.isTV && hovered && width > 0 && extent > width && (['back', 'forward'] as const).map(direction => {
      const back = direction === 'back', available = back ? offset > 0 : offset + width < extent - 1;
      return available && <Pressable testID={testID ? `${testID}-scroll-${direction}` : undefined} key={direction} accessibilityRole="button" accessibilityLabel={defaultI18n.t(back ? 'shelf.scrollBack' : 'shelf.scrollForward')}
        onPress={() => anchor.move(Math.max(0, Math.min(extent - width, anchor.offset.value + (back ? -1 : 1) * Math.max(stride, Math.floor((width - leading - trailing) / stride) * stride))))}
        onFocus={() => setArrowFocus(direction)} onBlur={() => setArrowFocus(undefined)}
        style={[{position: 'absolute', top: theme.spec.shelf.arrowTop, bottom: theme.spec.shelf.arrowBottom, width: theme.spec.shelf.arrowWidth, left: back ? 0 : undefined, right: back ? undefined : 0, alignItems: 'center', justifyContent: 'center', zIndex: theme.layers.rowArrow}, controlStyle(arrowFocus === direction)]}>
        <ArrowBackdrop back={back} /><Icon name={back ? 'i-left' : 'i-right'} size={24} />
      </Pressable>;
    })}
  </View>;
}

function RowRegion({focus, order, entry, enabled, children}: {focus?: RowProps<unknown>['focus']; order: readonly string[]; entry?: string; enabled?: boolean; children: ReactNode}) {
  // `enabled` only ever arrives for an opted-in, all-inert row: nothing can be a destination, so the
  // native guide is off while the painted content, its context and its keys stay as they are.
  return focus ? <FocusRegion {...focus} orientation="horizontal" order={order} entry={entry ?? order[0]} {...(enabled === false ? {enabled: false} : {})}>{children}</FocusRegion> : <>{children}</>;
}
const noop = () => {};
const noSubscription = () => noop;
const zeroSnapshot = () => 0;
export type {RowPage} from './row-state';
export {Row as Shelf};
