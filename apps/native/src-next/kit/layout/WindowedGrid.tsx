import React, {forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {Platform, View, type RefreshControlProps, type StyleProp, type ViewStyle} from 'react-native';
import Animated, {runOnJS, useAnimatedScrollHandler, useSharedValue} from 'react-native-reanimated';
import {tvFocusRoom} from '@portico/design';
import type {WindowedCollection} from '../../../../../packages/client-core/src/collections/windowed';
import {useTheme} from '../theme';
import {useLiteEffects} from '../useMotion';
import {useFocusAnchor} from './FocusAnchor';
import {anchoredOffset, captionItemHeight, captureGridAnchor, gridAnchorOffset, gridWindow, tvScrollerProps, type GridAnchor} from './model';
import {itemSelection, type LayoutItemContext, type LayoutSelection} from './types';
import {nativeSlotOwnerKey, projectNativeSlots, type NativeSlotProjection} from '../focus/windowed-slots';

/** How long a restored place is held against the scroll positions the platform sends while a page opens. */
const restoreHoldMs = 800;
/** The same while a window changes shape. A fold redraws the app over one to three seconds, and the platform clamps or resets
 * the scroll at any point in it; a touch, a jump or focus moving away ends the hold at once. */
const reshapeHoldMs = 3000;

export type WindowedGridHandle = {scrollToIndex: (index: number, options?: {restore?: boolean}) => void; scrollToLetter: (key: string) => void; scrollToOffset: (offset: number, options?: {restore?: boolean}) => void};
export type NativeGridSlotContext = LayoutItemContext & Readonly<{focusId: string; entityId?: string; waiting: boolean; source: string}>;
export type WindowedGridProps<T> = {
  collection: WindowedCollection<T>;
  getKey: (item: T) => string;
  renderItem: (item: T, context: LayoutItemContext) => ReactNode;
  renderPlaceholder: (index: number) => ReactNode;
  /** TV-only stable native host composition; defaults/touch retain the original render paths. */
  renderNativeSlot?: (item: T | undefined, context: NativeGridSlotContext) => ReactNode;
  itemWidth: number;
  itemHeight: number;
  /** Use the row height as a minimum while its contents report their natural size. */
  measureItemHeight?: boolean;
  /** Caption allowance at OS fontScale 1, already including any app text-size preference. */
  captionHeight?: number;
  gap?: number;
  rowGap?: number;
  gutter?: number;
  rightGutter?: number;
  paddingTop?: number;
  paddingBottom?: number;
  stickyOffset?: number;
  /** Scrolls before the grid; the toolbar remains pinned beneath the shell. */
  header?: ReactNode;
  stickyHeader?: ReactNode;
  overscanRows?: number;
  initialIndex?: number;
  /** Exact initial vertical scroll offset (px) to restore ahead of row-granularity `initialIndex`. */
  initialOffset?: number;
  selection?: LayoutSelection;
  onVisibleRange?: (first: number, last: number) => void;
  /** Actual native contentOffset.y, including a final position within a row. */
  onScrollOffset?: (offset: number) => void;
  onItemFocus?: (item: T, index: number) => void;
  /** Touch pull-to-refresh; never passed on TV. */
  refreshControl?: React.ReactElement<RefreshControlProps>;
  /** Existing measured layout, for declarative native focus-cell boundaries. */
  onGeometry?: (columns: number, stride: number) => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
};

function Grid<T>({collection, getKey, renderItem, renderPlaceholder, renderNativeSlot, itemWidth, itemHeight: authoredItemHeight, measureItemHeight, captionHeight = 0, gap, rowGap, gutter, rightGutter, paddingTop: authoredPaddingTop = 0, paddingBottom = 0, stickyOffset: contentStickyOffset = 0, header, stickyHeader, overscanRows, initialIndex = 0, initialOffset, selection, onVisibleRange, onScrollOffset, onItemFocus, onGeometry, refreshControl, style, testID}: WindowedGridProps<T>, ref: React.ForwardedRef<WindowedGridHandle>) {
  const theme = useTheme();
  const lite = useLiteEffects();
  const effectiveOverscanRows = overscanRows ?? (lite ? 1 : 2);
  const itemHeight = captionItemHeight(authoredItemHeight, captionHeight, theme.fontScale);
  const committedSlots = useRef<NativeSlotProjection | undefined>(undefined);
  const pendingOpening = useRef({});
  // The scroller clips its content. On TV reserve the focused card's scale, outer ring, and glow above the first row
  // with padding, and pull the scroller up by the same amount so the drawn cards do not move (as WindowedRow does).
  const ringRoom = theme.isTV ? tvFocusRoom(itemWidth, itemHeight, 'card').top : 0;
  const contentPaddingTop = authoredPaddingTop + ringRoom;
  const columnGap = gap ?? (theme.isTV ? 28 : 12), verticalGap = rowGap ?? (theme.isTV ? 36 : 22);
  const leading = gutter ?? theme.gutter, trailing = rightGutter ?? (theme.isTV ? theme.layout.gutter.tvRight : theme.gutter);
  const [viewport, setViewport] = useState({width: 0, height: 0});
  const [headerHeight, setHeaderHeight] = useState(0), [toolbarHeight, setToolbarHeight] = useState(0);
  const leadingHeight = (header ? headerHeight : 0) + (stickyHeader ? toolbarHeight : 0);
  const paddingTop = contentPaddingTop + leadingHeight;
  const stickyOffset = contentStickyOffset + (stickyHeader ? toolbarHeight : 0);
  const initialScrollOffset = useRef(typeof initialOffset === 'number' && Number.isFinite(initialOffset) && initialOffset > 0 ? initialOffset : 0);
  const initialContentOffset = useRef(initialScrollOffset.current > 0 ? {x: 0, y: initialScrollOffset.current} : undefined).current;
  const [scroll, setScroll] = useState(initialScrollOffset.current), [focused, setFocused] = useState<number>();
  const anchor = useFocusAnchor(false, focused !== undefined);
  const reported = useSharedValue('');
  const restoreTargetShared = useSharedValue(0);
  const restoreGuard = useRef<{target: number; desired: number; until: number; slot?: GridAnchor; raf?: number; timers: ReturnType<typeof setTimeout>[]}>({target: 0, desired: 0, until: 0, timers: []});
  const clearRestoreGuard = useCallback(() => {
    const guard = restoreGuard.current;
    if (guard.raf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(guard.raf);
    for (const timer of guard.timers) clearTimeout(timer);
    guard.target = 0;
    guard.desired = 0;
    guard.until = 0;
    guard.slot = undefined;
    guard.raf = undefined;
    guard.timers = [];
    restoreTargetShared.value = 0;
  }, [restoreTargetShared]);
  useEffect(() => clearRestoreGuard, [clearRestoreGuard]);
  /** The slot the last change of shape kept in place, and where that put the scroller. While the scroller is still there,
   * the next change keeps the same slot. Reading the first slot in view again would round to a row's start each time, and
   * the grid would creep back a little with every fold. */
  const placed = useRef<{collection: WindowedCollection<T>; generation: number; slot: GridAnchor; y: number} | undefined>(undefined);
  // The last focused card keeps its page in memory until another card takes focus, so
  // a covered page, an interrupted scroll, Back or Undo always finds it (never on blur:
  // opening a title blurs the card it came from).
  useEffect(() => {if (focused !== undefined) collection.pin(focused);}, [collection, focused]);
  useEffect(() => () => collection.pin(undefined), [collection]);
  const snapshot = useSyncExternalStore(collection.subscribe, collection.getSnapshot, collection.getSnapshot);
  const columns = Math.max(1, Math.floor((viewport.width - leading - trailing + columnGap) / (itemWidth + columnGap)));
  const stride = itemHeight + verticalGap;
  useLayoutEffect(() => {if (viewport.width > 0) onGeometry?.(columns, stride);}, [columns, onGeometry, stride, viewport.width]);
  const total = snapshot.total ?? collection.pageSize;
  const totalSettled = snapshot.total !== undefined && !snapshot.totalIsLowerBound;
  // The scroller's top is raised by the ring room, so what is in view starts that much further down the content.
  const window = gridWindow(total, columns, stride, Math.max(0, scroll + ringRoom + stickyOffset - paddingTop), Math.max(0, viewport.height - ringRoom - stickyOffset), effectiveOverscanRows);
  const firstMounted = window.startRow * columns, lastMounted = Math.min(total - 1, (window.endRow + 1) * columns - 1);
  const firstPage = collection.pageOf(firstMounted), lastPage = collection.pageOf(Math.max(firstMounted, lastMounted));
  const subscribePages = useCallback((listener: () => void) => {
    const cleanup: (() => void)[] = [];
    for (let page = firstPage; page <= lastPage; page++) cleanup.push(collection.subscribePage(page, listener));
    return () => cleanup.forEach(run => run());
  }, [collection, firstPage, lastPage]);
  const pageVersion = useCallback(() => {
    const values = [];
    for (let page = firstPage; page <= lastPage; page++) values.push(collection.getPageVersion(page));
    return values.join('|');
  }, [collection, firstPage, lastPage]);
  useSyncExternalStore(subscribePages, pageVersion, pageVersion);
  useEffect(() => {
    if (!viewport.height || window.last < window.first) return;
    collection.ensureRange(window.first, window.last);
    onVisibleRange?.(window.first, window.last);
  }, [collection, onVisibleRange, viewport.height, window.first, window.last]);
  const height = paddingTop + Math.max(0, window.height - verticalGap) + paddingBottom;
  const applyScrollOffset = useCallback((next: number) => {
    anchor.offset.value = next;
    reported.value = '';
    anchor.move(next, true);
    const node = anchor.scrollRef.current as unknown as {scrollTo?: (o: {x: number; y: number; animated: boolean}) => void} | null;
    node?.scrollTo?.({x: 0, y: next, animated: false});
  }, [anchor, reported]);
  const latestRestore = useRef({applyScrollOffset, height, viewportHeight: viewport.height, totalSettled});
  latestRestore.current = {applyScrollOffset, height, viewportHeight: viewport.height, totalSettled};
  /** `slot`: the restore follows this slot, so a further change of columns or size places it again. */
  const startRestore = useCallback((rawOffset: number, slot?: GridAnchor) => {
    const clean = Math.max(0, rawOffset);
    clearRestoreGuard();
    const hasMeasuredExtent = viewport.height > 0 && height > viewport.height;
    const reachable = hasMeasuredExtent ? Math.max(0, height - viewport.height) : Infinity;
    const next = hasMeasuredExtent ? Math.max(0, Math.min(reachable, clean)) : clean;
    if (clean > 0) {
      const guard = restoreGuard.current;
      guard.target = next;
      // Preserve the unclamped target whenever total/content height is still growing
      // (e.g. deep A-Z letters beyond Page 0) so we re-apply once the full extent arrives.
      guard.desired = (!hasMeasuredExtent || !totalSettled || reachable < clean) ? clean : 0;
      const hold = slot ? reshapeHoldMs : restoreHoldMs;
      guard.until = Date.now() + hold;
      guard.slot = slot;
      restoreTargetShared.value = next;
      const reassert = () => {
        const active = restoreGuard.current;
        if ((active.target <= 0 && active.desired <= 0) || Date.now() >= active.until) return;
        const latest = latestRestore.current;
        const measured = latest.viewportHeight > 0 && latest.height > latest.viewportHeight;
        const maxReach = measured ? Math.max(0, latest.height - latest.viewportHeight) : Infinity;
        const want = active.desired > 0 ? active.desired : active.target;
        const applied = measured ? Math.max(0, Math.min(maxReach, want)) : want;
        active.target = applied;
        restoreTargetShared.value = applied;
        if (active.desired > 0 && measured && latest.totalSettled && maxReach >= active.desired) active.desired = 0;
        if (active.slot && placed.current) placed.current.y = applied;
        latest.applyScrollOffset(applied);
        setScroll(applied);
      };
      if (typeof requestAnimationFrame === 'function') guard.raf = requestAnimationFrame(reassert);
      for (const delay of slot ? [60, 180, 420, 1000, 2000] : [60, 180, 420]) {
        const timer = setTimeout(reassert, delay);
        (timer as unknown as {unref?: () => void}).unref?.();
        guard.timers.push(timer);
      }
      const scheduleExpire = () => {
        const active = restoreGuard.current;
        const remaining = active.until - Date.now();
        if (active.until > 0 && remaining > 0) {
          const nextTimer = setTimeout(scheduleExpire, remaining + 20);
          (nextTimer as unknown as {unref?: () => void}).unref?.();
          active.timers.push(nextTimer);
          return;
        }
        active.desired = 0;
        active.target = 0;
        active.until = 0;
        active.slot = undefined;
        restoreTargetShared.value = 0;
      };
      const expire = setTimeout(scheduleExpire, hold + 20);
      (expire as unknown as {unref?: () => void}).unref?.();
      guard.timers.push(expire);
    }
    applyScrollOffset(next);
    setScroll(next);
    return next;
  }, [applyScrollOffset, clearRestoreGuard, height, restoreTargetShared, totalSettled, viewport.height]);
  const moveToIndex = useCallback((index: number, options?: {restore?: boolean}) => {
    const bounded = Math.max(0, Math.min(total - 1, Math.floor(index)));
    // An index/rail jump lands directly; traversing every intervening viewport
    // would ask the sparse collection for pages that the user never sees.
    // The first row is the page's top, where it opens. Any other row lands where the first row sits at the top: the ring room
    // above the first row is drawn under the scroller's raised top, so it is not scrolled past.
    const row = Math.floor(bounded / columns);
    const maxOffset = Math.max(0, height - viewport.height);
    const raw = row === 0 ? 0 : Math.max(0, paddingTop - ringRoom + row * stride - stickyOffset);
    if (options?.restore && raw > 0) {
      startRestore(raw);
      return;
    }
    clearRestoreGuard();
    const next = row === 0 ? 0 : Math.max(0, Math.min(maxOffset, raw));
    applyScrollOffset(next);
    setScroll(next);
    onScrollOffset?.(next);
  }, [applyScrollOffset, clearRestoreGuard, columns, height, onScrollOffset, paddingTop, ringRoom, startRestore, stickyOffset, stride, total, viewport.height]);
  const moveToOffset = useCallback((offset: number, options?: {restore?: boolean}) => {
    if (!Number.isFinite(offset)) return;
    if (options?.restore) {
      startRestore(offset);
      return;
    }
    clearRestoreGuard();
    const maxOffset = viewport.height > 0 && height > viewport.height ? Math.max(0, height - viewport.height) : Infinity;
    const next = Math.max(0, Math.min(maxOffset, offset));
    applyScrollOffset(next);
    setScroll(next);
  }, [applyScrollOffset, clearRestoreGuard, height, startRestore, viewport.height]);
  useImperativeHandle(ref, () => ({scrollToIndex: moveToIndex, scrollToOffset: moveToOffset, scrollToLetter(key) {
    const index = collection.indexOfLetter(key);
    if (index !== undefined) moveToIndex(index);
  }}), [collection, moveToIndex, moveToOffset]);
  const geometry = useRef<{collection: WindowedCollection<T>; generation: number; columns: number; itemWidth: number; stride: number; paddingTop: number; stickyOffset: number} | undefined>(undefined);
  const retained = useRef<{collection: WindowedCollection<T>; generation: number; anchor: GridAnchor; id?: string} | undefined>(undefined);
  const measuredOffset = anchor.offset;
  const captureBeforeLayout = () => {
    const previous = geometry.current;
    if (!previous) return;
    const captured = captureGridAnchor(measuredOffset.value, previous.columns, previous.stride, previous.paddingTop, previous.stickyOffset, total);
    if (!captured) return;
    const slot = previous.collection.slotAt(captured.index);
    retained.current = {collection: previous.collection, generation: previous.generation, anchor: captured, id: slot.kind === 'item' ? getKey(slot.item) : undefined};
  };
  useLayoutEffect(() => {
    if (!viewport.width || !viewport.height) return;
    const previous = geometry.current;
    const witness = retained.current;
    retained.current = undefined;
    geometry.current = {collection, generation: snapshot.generation, columns, itemWidth, stride, paddingTop, stickyOffset};
    if (!previous) {
      const opening = initialScrollOffset.current > 0
        ? initialScrollOffset.current
        : initialIndex === 0 ? 0 : Math.max(0, paddingTop + Math.floor(initialIndex / columns) * stride - stickyOffset);
      if (opening > 0) startRestore(opening);
      return;
    }
    const guard = restoreGuard.current;
    const sameResult = previous.collection === collection && previous.generation === snapshot.generation;
    const reshaped = previous.columns !== columns || previous.stride !== stride || previous.paddingTop !== paddingTop || previous.stickyOffset !== stickyOffset;
    // A fold, a rotation or a resized window reaches the grid as several changes: the new card size first, then the new
    // width. Every one places the slot that was at the top before the first of them.
    if (sameResult && reshaped && guard.slot && Date.now() < guard.until) {
      const slot = guard.slot, y = startRestore(gridAnchorOffset(slot, columns, stride, paddingTop, stickyOffset, Infinity, viewport.height), slot);
      placed.current = {collection, generation: snapshot.generation, slot, y};
      return;
    }
    if (guard.desired > 0) {
      const hasMeasuredExtent = height > viewport.height;
      const reachable = hasMeasuredExtent ? Math.max(0, height - viewport.height) : Infinity;
      const next = hasMeasuredExtent ? Math.max(0, Math.min(reachable, guard.desired)) : guard.desired;
      if (next !== guard.target || (totalSettled && hasMeasuredExtent && reachable >= guard.desired)) {
        guard.target = next;
        restoreTargetShared.value = next;
        guard.until = Math.max(guard.until, Date.now() + 800);
        if (totalSettled && hasMeasuredExtent && reachable >= guard.desired) guard.desired = 0;
        applyScrollOffset(next);
        setScroll(next);
      }
      return;
    }
    // A new result generation owns its own restoration. Never carry an old
    // library/filter anchor into it, and never scan the collection to find one.
    if (!sameResult || !reshaped) return;
    if (guard.target > 0 && Date.now() < guard.until) {
      const maxOffset = height > viewport.height ? Math.max(0, height - viewport.height) : Infinity;
      const next = Math.max(0, Math.min(maxOffset, guard.target));
      guard.target = next;
      restoreTargetShared.value = next;
      applyScrollOffset(next); setScroll(next);
      return;
    }
    const kept = placed.current;
    const captured = kept?.collection === collection && kept.generation === snapshot.generation && Math.abs(measuredOffset.value - kept.y) < 2 ? kept.slot
      : witness?.collection === collection && witness.generation === snapshot.generation ? witness.anchor
      : captureGridAnchor(measuredOffset.value, previous.columns, previous.stride, previous.paddingTop, previous.stickyOffset, total);
    if (!captured) return; // The viewport is still in the header, not the grid.
    if (witness?.id && captured === witness.anchor) {
      const current = collection.slotAt(captured.index);
      if (current.kind === 'item' && getKey(current.item) !== witness.id) return;
    }
    const next = gridAnchorOffset(captured, columns, stride, paddingTop, stickyOffset, height, viewport.height);
    // Android runs a scroll command before the layout it was sent with, so an offset past the old content's end is clamped
    // to it. The restore repeats the offset once the new content is laid out, and ignores the clamped position meanwhile.
    // Only for a new width: captions that grow during a fling move the content once and leave the fling running.
    let y = next;
    if (previous.columns !== columns || previous.itemWidth !== itemWidth) y = startRestore(next, captured);
    else {applyScrollOffset(next); setScroll(next);}
    placed.current = {collection, generation: snapshot.generation, slot: captured, y};
    onScrollOffset?.(next);
  }, [applyScrollOffset, collection, columns, getKey, height, initialIndex, itemWidth, measuredOffset, onScrollOffset, paddingTop, restoreTargetShared, snapshot.generation, startRestore, stickyOffset, stride, total, totalSettled, viewport.height, viewport.width]);
  const scrollOffset = anchor.offset;
  const ignoreSpuriousRestoreDrift = useCallback((y: number) => {
    const guard = restoreGuard.current;
    const active = (guard.target > 20 || guard.desired > 20) && Date.now() < guard.until;
    if (!active) {
      if (restoreTargetShared.value !== 0) restoreTargetShared.value = 0;
      return false;
    }
    const target = guard.target > 20 ? guard.target : guard.desired;
    const driftThreshold = Math.max(stride, 64);
    if (y <= 2 || Math.abs(y - target) > driftThreshold) {
      applyScrollOffset(target);
      setScroll(target);
      return true;
    }
    return false;
  }, [applyScrollOffset, restoreTargetShared, stride]);
  const reportScroll = useCallback((y: number) => {
    if (ignoreSpuriousRestoreDrift(y)) return;
    setScroll(y);
    onScrollOffset?.(y);
  }, [ignoreSpuriousRestoreDrift, onScrollOffset]);
  const reportOffsetEnd = useCallback((event: {nativeEvent: {contentOffset: {y: number}}}) => {
    const y = event.nativeEvent.contentOffset.y;
    if (ignoreSpuriousRestoreDrift(y)) return;
    scrollOffset.value = y;
    onScrollOffset?.(y);
  }, [ignoreSpuriousRestoreDrift, onScrollOffset, scrollOffset]);
  const onContentSizeChange = useCallback((_width: number, contentHeight: number) => {
    const guard = restoreGuard.current;
    const active = (guard.target > 0 && Date.now() < guard.until) || guard.desired > 0;
    if (!active || contentHeight <= 0) return;
    const want = guard.desired > 0 ? guard.desired : guard.target;
    const measured = viewport.height > 0 && contentHeight > viewport.height;
    const applied = measured ? Math.max(0, Math.min(contentHeight - viewport.height, want)) : want;
    if (applied <= 0) return;
    guard.target = applied;
    if (guard.slot && placed.current) placed.current.y = applied;
    restoreTargetShared.value = applied;
    if (guard.desired > 0 && measured && totalSettled && contentHeight - viewport.height >= guard.desired) {
      guard.desired = 0;
    }
    applyScrollOffset(applied);
    setScroll(applied);
  }, [applyScrollOffset, restoreTargetShared, totalSettled, viewport.height]);
  const stopForInteraction = useCallback(() => {
    clearRestoreGuard();
    anchor.stop();
  }, [anchor, clearRestoreGuard]);
  const onScroll = useAnimatedScrollHandler(event => {
    const y = event.contentOffset.y;
    const guarded = restoreTargetShared.value;
    if (guarded > 20 && (y <= 2 || Math.abs(y - guarded) > Math.max(stride, 64))) {
      scrollOffset.value = guarded;
      reported.value = '';
      runOnJS(reportScroll)(y);
      return;
    }
    scrollOffset.value = y;
    const next = `${Math.floor((y + stickyOffset - paddingTop) / stride)}:${Math.ceil((y + viewport.height - paddingTop) / stride)}`;
    if (reported.value !== next) {reported.value = next; runOnJS(reportScroll)(y);}
  });
  const indices: number[] = [];
  for (let index = firstMounted; index <= lastMounted; index++) indices.push(index);
  // Keep only the actually focused cell alive during an interrupted row scroll.
  if (theme.isTV && focused !== undefined && focused < total && !indices.includes(focused)) indices.push(focused);
  const nativeRows = theme.isTV && renderNativeSlot ? indices.map(index => {
    const slot = collection.slotAt(index);
    return {slot, entityId: slot.kind === 'item' ? getKey(slot.item) : undefined};
  }) : undefined;
  const projectedSlots = nativeRows ? projectNativeSlots(committedSlots.current, collection, nativeSlotOwnerKey(collection), snapshot.generation,
    nativeRows.map(({slot, entityId}) => ({index: slot.index, entityId, waiting: slot.kind !== 'item'})), nativeSlotOwnerKey(pendingOpening.current)) : undefined;
  useLayoutEffect(() => {committedSlots.current = projectedSlots;}, [projectedSlots]);
  // A focus move or scroll step renders the grid again; keep each unchanged cell's rendered element
  // (mirroring Row.tsx) so moving focus across a 40-card grid never re-renders unaffected cards.
  // The restore puts the saved offset back several times while the page settles. Once focus is on a row that offset does not
  // show, the viewer has moved on: putting it back would scroll the focused card off the screen.
  const releaseRestore = (itemStart: number) => {
    const guard = restoreGuard.current, restored = guard.desired > 0 ? guard.desired : guard.target;
    if (restored <= 0) return;
    const room = theme.isTV ? 24 : 0;
    if (Math.abs(anchoredOffset(itemStart, itemHeight, viewport.height, restored, Math.max(height, restored + viewport.height), stickyOffset + room, room) - restored) >= 1) clearRestoreGuard();
  };
  const focusInputs = {anchor: anchor.anchor, columns, height, itemHeight, onItemFocus, paddingTop, releaseRestore, stickyOffset, stride, isTV: theme.isTV, viewportHeight: viewport.height};
  const latestFocus = useRef(focusInputs);
  latestFocus.current = focusInputs;
  const onCellFocus = useCallback((index: number, item: T | undefined) => {
    const f = latestFocus.current;
    setFocused(index);
    f.releaseRestore(f.paddingTop + Math.floor(index / f.columns) * f.stride);
    f.anchor(f.paddingTop + Math.floor(index / f.columns) * f.stride, f.itemHeight, f.viewportHeight, f.height, f.stickyOffset + (f.isTV ? 24 : 0), f.isTV ? 24 : 0);
    if (item !== undefined) f.onItemFocus?.(item, index);
  }, []);
  const onCellBlur = useCallback((index: number) => setFocused(current => current === index ? undefined : current), []);
  const cells = useRef(new Map<string, {inputs: readonly unknown[]; element: ReactNode}>());
  const activeCellKeys: string[] = [];
  const renderedCells = indices.map((index, position) => {
    const slot = nativeRows?.[position]?.slot ?? collection.slotAt(index), nativeSlot = projectedSlots?.slots[position], id = slot.kind === 'item' ? getKey(slot.item) : slot.key;
    const cellKey = nativeSlot?.key ?? id;
    activeCellKeys.push(cellKey);
    const item = slot.kind === 'item' ? slot.item : undefined;
    const itemSelected = item !== undefined ? itemSelection(selection, id) : undefined;
    const inputs = nativeSlot && renderNativeSlot
      ? [0, renderNativeSlot, item, index, id, nativeSlot.focusId, nativeSlot.entityId, nativeSlot.source, nativeSlot.waiting, selection, itemSelected?.active, itemSelected?.selected] as const
      : item !== undefined
        ? [1, renderItem, item, index, id, selection, itemSelected?.active, itemSelected?.selected] as const
        : [2, renderPlaceholder, index] as const;
    const kept = cells.current.get(cellKey);
    let child: ReactNode;
    if (kept && kept.inputs.length === inputs.length && kept.inputs.every((value, at) => Object.is(value, inputs[at]))) {
      child = kept.element;
    } else {
      const focus = () => onCellFocus(index, item);
      const blur = () => onCellBlur(index);
      child = nativeSlot && renderNativeSlot
        ? renderNativeSlot(item, {index, id, focusId: nativeSlot.focusId, entityId: nativeSlot.entityId, source: nativeSlot.source, waiting: nativeSlot.waiting, selection: itemSelected, onFocus: focus, onBlur: blur})
        : item !== undefined
          ? renderItem(item, {index, id, selection: itemSelected, onFocus: focus, onBlur: blur})
          : renderPlaceholder(index);
      cells.current.set(cellKey, {inputs, element: child});
    }
    return <View key={cellKey} testID={testID ? `${testID}-cell-${id}` : undefined} style={{position: 'absolute', top: contentPaddingTop + Math.floor(index / columns) * stride, left: leading + index % columns * (itemWidth + columnGap), width: itemWidth, ...(measureItemHeight ? {minHeight: itemHeight} : {height: itemHeight})}}>
      {child}
    </View>;
  });
  useEffect(() => {
    const shown = new Set(activeCellKeys);
    for (const key of [...cells.current.keys()]) if (!shown.has(key)) cells.current.delete(key);
  });
  return <Animated.ScrollView ref={anchor.scrollRef} testID={testID} style={[style, ringRoom ? {marginTop: -ringRoom} : undefined, anchor.scrollStyle]} refreshControl={theme.isTV ? undefined : refreshControl}
    {...tvScrollerProps(theme.isTV, Platform?.OS)}
    contentOffset={initialContentOffset}
    contentInsetAdjustmentBehavior="never" automaticallyAdjustContentInsets={false}
    stickyHeaderIndices={stickyHeader ? [header ? 1 : 0] : undefined}
    onLayout={event => {captureBeforeLayout(); setViewport(event.nativeEvent.layout);}} onContentSizeChange={onContentSizeChange} onScroll={onScroll} scrollEventThrottle={16}
    onScrollEndDrag={onScrollOffset ? reportOffsetEnd : undefined}
    onMomentumScrollEnd={onScrollOffset ? reportOffsetEnd : undefined}
    onScrollBeginDrag={stopForInteraction} onTouchStart={stopForInteraction} scrollAnimationEnabled={false} removeClippedSubviews={false}>
    {header && <View onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}>{header}</View>}
    {stickyHeader && <View onLayout={event => setToolbarHeight(event.nativeEvent.layout.height)}>{stickyHeader}</View>}
    <View style={{height: Math.max(0, height - leadingHeight), position: 'relative'}}>
      {renderedCells}
    </View>
  </Animated.ScrollView>;
}

export const WindowedGrid = forwardRef(Grid) as <T>(props: WindowedGridProps<T> & {ref?: React.Ref<WindowedGridHandle>}) => React.ReactElement;
