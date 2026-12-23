import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {AppState, Platform, type ViewProps} from 'react-native';
import {runOnJS, useAnimatedScrollHandler, useSharedValue} from 'react-native-reanimated';
import {frameSpec} from '@portico/design';
import {defaultI18n} from '../../../../../../packages/i18n/src';
import type {HomeRow} from '../../../../../../packages/client-core/src/home';
import {homeRowPresentation, homeSpotlightModels} from '../../../../../../packages/client-core/src/presentation/home-spotlight';
import {serverTextLabel} from '../../../../../../packages/client-core/src/presentation/server-text';
import {useFocusRegistry, type FocusRegionProps} from '../../../kit/focus';
import {createInitialRegionEntry} from '../../../kit/focus/initial-entry';
import {homeRowMetrics, tvFocusHeroCandidate, type HomeHeroAction, type TVFocusHeroCandidate} from '../../../kit/home';
import {useFocusAnchor} from '../../../kit/layout/FocusAnchor';
import {tvFocusHeroSpec} from '../../../kit/layout';
import {skeletonTiming} from '../../../kit/states';
import {useTheme} from '../../../kit/theme';
import {useMotion} from '../../../kit/useMotion';
import {noteHomeRead} from '../../../shell/home-read-log';
import {logBootMilestone} from '../../../shell/boot-timing';
import {type ShellAuthority, sameAuthority} from '../../../shell/model';
import {NativeHomePaging} from '../../../shell/home-paging';
import type {NativeShellRuntime} from '../../../shell/runtime';
import {tvFocusIds, tvHomeBackOpensRail, tvHomeRegionMap} from '../../../shell/tv-focus';
import {useTVPageBack} from '../../../screens/destinations/useTVPageBack';
import {homeMixesFocusRow as mixesFocusRow, homeSpotlightFocusActions, homeStartModel, resolveTVHomeStart} from '../../../screens/home/home-start';
import {HOME_LITE_INITIAL_ROWS, HOME_LITE_OVERSCAN, HOME_LITE_REVEAL_DELAY_MS, HOME_LITE_REVEAL_STEP, homeMountedRows, homeVisibleRange, type HomeRowBox} from '../../../screens/home/home-window';
import {liveRereadPlan, type LiveRereadMemory} from '../../../screens/home/live-expiry';
import {authorizedHome, homePlayTarget, homeRowHasContent, pageAtVisibleEnd, platformRows} from '../../../screens/home/model';
import {tvHomeRows} from '../../../screens/home/tv-presentation';
import {useTvHomeRecovery} from '../../../screens/home/useTvHomeRecovery';

export type TVHomeCandidate = TVFocusHeroCandidate & {primaryLabel?: string; primaryAction?: 'play' | 'navigate'};
type HomeCandidate = TVHomeCandidate;
type HomeCardModel = ReturnType<typeof homeRowPresentation>['cards'][number];
const noMixesSubscription = () => () => {};
const noMixesSnapshot = () => undefined;

export type TVHomeProps = {
  runtime: NativeShellRuntime; authority: ShellAuthority;
  active?: boolean; heroObscured?: boolean; railExpanded?: boolean; enteringFromRail?: boolean; bottomInset?: number; onScrolledChange?: (scrolled: boolean) => void;
  holdRailDim?: (lease: Readonly<{retired: boolean}>) => void; releaseRailDim?: (lease: Readonly<{retired: boolean}>) => void;
  /** Incremented by TVShell when returning to a retained Home from another rail destination so initial focus re-enters cleanly. */
  entryEpoch?: number;
};

export function useTVHome({runtime, authority, active = true, heroObscured = false, railExpanded = false, enteringFromRail = false, bottomInset = 0, onScrolledChange, holdRailDim, releaseRailDim, entryEpoch = 0}: TVHomeProps) {
  const registry = useFocusRegistry();
  const ids = useMemo(() => tvFocusIds(authority), [authority]);
  const homeCardFocusId = useCallback((item: HomeCardModel) => ids.entry(item.entry), [ids]);
  const theme = useTheme(), lite = useMotion().lite === true, t = runtime.text.t;
  const labels = useMemo(() => ({t, has: defaultI18n.has}), [t]);
  const spec = theme.spec.hero.tvHome;
  const cardScale = (runtime.appearanceCardSizePercent ?? 100) / 100, showBackdrops = runtime.appearanceShowBackdrops !== false;
  const snapshot = useSyncExternalStore(runtime.home.subscribe, runtime.home.getSnapshot);
  const librariesUnavailable = useSyncExternalStore(runtime.subscribe ?? noMixesSubscription, () => {
    try {return runtime.getSnapshot?.().librariesUnavailable === true;}
    catch {return false;}
  });
  const heroHeight = tvFocusHeroSpec.home.height;
  const topBleed = tvFocusHeroSpec.rowsTopBleed;
  const heroActive = active && !heroObscured && !runtime.getSnapshot().selectionActive;
  const document = authorizedHome(snapshot.document, authority);
  const ownershipIds = useMemo(
    () => [ids.spotlight, ids.customize, ids.row(mixesFocusRow), ids.rail, ...(document?.rows ?? []).map(row => ids.row(row.id))],
    [document, ids],
  );
  const subscribeOwnership = useCallback((listener: () => void) => {
    if (typeof registry.subscribeRegion !== 'function') return registry.subscribe(listener);
    const releases = ownershipIds.map(id => registry.subscribeRegion(id, listener));
    return () => {for (const release of releases) release();};
  }, [ownershipIds, registry]);
  const ownershipSnapshot = useCallback(() => {
    let activeIds = '';
    for (const id of ownershipIds) if (registry.isRegionActive(id)) activeIds += `${id}\u0000`;
    return activeIds;
  }, [ownershipIds, registry]);
  // Home needs ownership transitions for row ordering. A child-to-child move is
  // already delivered by the focused card's preview callback, not every registry revision.
  const ownership = useSyncExternalStore(subscribeOwnership, ownershipSnapshot, ownershipSnapshot);
  const cachedAtMount = useRef(!!document);
  const [foreground, setForeground] = useState(AppState.currentState === 'active'), [loadingElapsed, setLoadingElapsed] = useState(0);
  // The recovery session lives here, at the screen's stable scope, so the service clearing
  // its error for the length of a retry cannot unmount it or restart its schedule.
  const recovery = useTvHomeRecovery({runtime, authority, error: snapshot.error, active: active && foreground, resolved: !!document, enabled: true});
  // Dim the rail while the mounted recovery state is the only content to read. The lease
  // is that recovery's own ticket: it ends with the opening, and a stale release compares
  // against the current lease, so it can never clear a successor's.
  const railLease = recovery.visible ? recovery.session?.ticket : undefined;
  // Committed-layout acquisition and release: the lease is taken only once the recovery is on
  // screen and dropped in the same layout phase as its removal.
  useLayoutEffect(() => {
    if (!railLease) return;
    holdRailDim?.(railLease);
    return () => {releaseRailDim?.(railLease);};
  }, [railLease, holdRailDim, releaseRailDim]);
  const heroVisible = true, [visibleRows, setVisibleRows] = useState<ReadonlySet<string>>(new Set());
  const [visibleRange, setVisibleRange] = useState<readonly [number, number]>([0, 0]);
  const [measuredRows, setMeasuredRows] = useState<Readonly<{layout: string; boxes: ReadonlyMap<string, {y: number; height: number}>}>>({layout: '', boxes: new Map()});
  // Where the frame starts the rows inside the clipped lower rows viewport (paddingTop = topBleed).
  const [rowsTop, publishRowsTop] = useState<number>(), rowsTopRef = useRef<number | undefined>(undefined);
  const [focus, setFocusState] = useState<{rowId: string; entryId: string}>(), [mediaFocus, setMediaFocusState] = useState<{rowId: string; entryId: string}>();
  const [heroFocused, setHeroFocused] = useState(false), [repeating, setRepeating] = useState(false);
  const focusTarget = useRef<typeof focus>(undefined), canAnchor = useRef(false);
  canAnchor.current = active && !railExpanded;
  const setFocus = useCallback((next: typeof focus) => {
    if (focusTarget.current?.rowId === next?.rowId && focusTarget.current?.entryId === next?.entryId) return;
    focusTarget.current = next; setFocusState(next);
  }, []);
  const setMediaFocus = useCallback((next: {rowId: string; entryId: string}) => {
    setMediaFocusState(previous => previous?.rowId === next.rowId && previous?.entryId === next.entryId ? previous : next);
  }, []);
  const [activeIndex, setActiveIndex] = useState(0);
  const scrolled = useRef(false);
  const initialEntry = useMemo(() => {void entryEpoch; return createInitialRegionEntry(registry, ids.spotlight);}, [entryEpoch, registry, ids.spotlight]);
  const rowPositions = useRef(new Map<string, {y: number; height: number}>());
  // TV: the focused row's top anchors cleanly to the top of the clipped lower rows viewport directly beneath the pinned hero.
  const vertical = useFocusAnchor(false, active, 'start');
  const moveToTop = vertical.move;
  const current = useCallback(() => {
    try {return sameAuthority(authority, runtime.getSnapshot().authority);}
    catch (error) {if (error instanceof Error && error.name === 'AbortError') return false; throw error;}
  }, [authority, runtime]);
  const pages = useMemo(() => new NativeHomePaging(runtime.home, () => sameAuthority(authority, runtime.getSnapshot().authority), error => runtime.reportError(error)), [authority, runtime]);
  const pagingRevision = useSyncExternalStore(pages.subscribe, pages.getSnapshot, pages.getSnapshot);
  useEffect(() => pages.activate(), [pages]);
  useEffect(() => {
    const saved = registry.capture();
    const row = document?.rows.find(value => ids.row(value.id) === saved?.regionId);
    const page = row && pages.state(row.id), fulfilled = page?.fulfilled;
    const entryId = fulfilled?.firstItemId;
    if (row && entryId && saved?.childId === page?.hostId) {
      setFocus({rowId: row.id, entryId});
      if (row.entries.some(entry => entry.id === entryId)) setMediaFocus({rowId: row.id, entryId});
      setHeroFocused(false);
    }
  }, [document, ids, pages, pagingRevision, registry, setFocus, setMediaFocus]);
  const guarded = useCallback((run: () => void) => {if (current()) run();}, [current]);
  const libraries = runtime.getSnapshot().libraries;
  const readLibraryKey = JSON.stringify(libraries.filter(library => library.kind === 'books').map(library => library.id));
  const readLibraries = useMemo(() => new Set(JSON.parse(readLibraryKey) as string[]), [readLibraryKey]);
  const platformHomeRows = useMemo(() => document ? platformRows(document, 'tv', readLibraries) : [], [document, readLibraries]);
  const incomingRows = useMemo(() => {
    void pagingRevision;
    return platformHomeRows.filter(homeRowHasContent).map(row => pages.present(row));
  }, [pages, pagingRevision, platformHomeRows]);
  // The server publishes every Home row as a deferred descriptor with its real title and
  // shape, then the row previews hydrate one at a time. Draw only the descriptors whose
  // preview has not arrived yet as bounded skeletons; no card, count or focus target.
  const pendingRows = useMemo(() => platformHomeRows.filter(row => row.deferred === true && !homeRowHasContent(row)).slice(0, 3), [platformHomeRows]);
  const previousRows = useRef<readonly HomeRow[]>([]), previousIncoming = useRef<readonly HomeRow[]>(incomingRows);
  const rows = useMemo(() => {
    void ownership;
    const before = previousRows.current;
    const homeOwned = registry.isRegionActive(ids.spotlight)
      || registry.isRegionActive(ids.customize)
      || registry.isRegionActive(ids.row(mixesFocusRow))
      || before.some(row => registry.isRegionActive(ids.row(row.id)));
    // Keep Home row & card ordering stable while Home is actively occupied (including Customize,
    // Mixes, rail visits over visible Home, or brief inter-row focus transitions) so background
    // `/v1/home` freshness polls never reorder cards under the user or trigger focus jumps.
    const occupied = homeOwned || (active && before.length > 0 && (registry.isRegionActive(ids.rail) || focusTarget.current !== undefined));
    const next = tvHomeRows(before, incomingRows, rowId => registry.isRegionActive(ids.row(rowId)), occupied);
    const sameInput = previousIncoming.current === incomingRows;
    previousIncoming.current = incomingRows;
    if (sameInput && before.length === next.length && before.every((row, index) => sameTVRowOrder(row, next[index]!))) return before;
    if (before.length === next.length && before.every((row, index) => sameTVRowContent(row, next[index]!))) return before;
    const stabilized = next.map(row => {
      const prior = before.find(candidate => candidate.id === row.id);
      return prior && sameTVRowContent(prior, row) ? prior : row;
    });
    previousRows.current = stabilized;
    return stabilized;
  }, [active, ids, incomingRows, ownership, registry]);
  const rowIdsKey = useMemo(() => JSON.stringify(rows.map(row => row.id)), [rows]);
  const rowIds = useMemo(() => JSON.parse(rowIdsKey) as readonly string[], [rowIdsKey]);
  const rowLayoutKey = `${theme.textScale}:${cardScale}`;
  const rowLayoutKeyRef = useRef(rowLayoutKey);
  rowLayoutKeyRef.current = rowLayoutKey;
  const baseRowModels = useMemo(() => rows.map(row => {
    const presentation = homeRowPresentation(row);
    const metrics = homeRowMetrics(theme, row, {ranked: presentation.cards.some(card => card.rank !== undefined), cardScale});
    const title = serverTextLabel(labels, presentation.title);
    const subtitle = serverTextLabel(labels, presentation.subtitle) || undefined;
    const physicalIds = row.live ? row.live.channels.map(item => JSON.stringify([item.channel.sourceId, item.channel.id])) : row.entries.map(entry => entry.id);
    return {row, presentation, title, subtitle, physicalIds, ...metrics};
  }), [cardScale, labels, rows, theme]);
  const rowModels = useMemo(() => baseRowModels.map(model => ({
    ...model,
    slotHeight: measuredRows.layout === rowLayoutKey ? measuredRows.boxes.get(model.row.id)?.height ?? model.estimate : model.estimate,
  })), [baseRowModels, measuredRows, rowLayoutKey]);
  const sourceById = useMemo(() => new Map((document?.rows ?? []).map(row => [row.id, row])), [document]);
  // Keep the last-focused media item's hero intact when focus moves onto non-media chrome (Customize Home, live/collection rows, mixes).
  // Until a card reports focus, show the first card of the first media row so the pinned hero never flashes blank.
  const focusShown = mediaFocus && rows.some(row => row.id === mediaFocus.rowId && row.entries.some(entry => entry.id === mediaFocus.entryId)) ? mediaFocus : undefined;
  const startRow = rows.find(row => !row.live && !row.collection && row.entries.length > 0);
  const heroFocus = focusShown ?? (startRow && {rowId: startRow.id, entryId: startRow.entries[0]!.id});
  const rowBoxes: readonly HomeRowBox[] = useMemo(() => {
    let rowY = rowsTop ?? topBleed;
    return rowModels.map(({row, slotHeight}) => {
      const measured = measuredRows.layout === rowLayoutKey ? measuredRows.boxes.get(row.id) : undefined;
      const box = {id: row.id, y: measured && rowsTop !== undefined ? measured.y + rowsTop : rowY, height: slotHeight};
      rowY = box.y + slotHeight + frameSpec.rhythm.rowSection.tv;
      return box;
    });
  }, [measuredRows, rowLayoutKey, rowModels, rowsTop, topBleed]);
  const boxesRef = useRef(rowBoxes), scrollBoxes = useSharedValue<readonly HomeRowBox[]>([]), reportedRange = useSharedValue('');
  boxesRef.current = rowBoxes;
  const liteInitialRows = HOME_LITE_INITIAL_ROWS ?? 2;
  const liteRevealStep = HOME_LITE_REVEAL_STEP ?? 1;
  const liteRevealDelayMs = HOME_LITE_REVEAL_DELAY_MS ?? 60;
  const liteOverscan = HOME_LITE_OVERSCAN ?? 1;
  const [revealCount, setRevealCount] = useState(liteInitialRows);
  const revealScope = `${authority.serverId}:${authority.accountId}:${authority.profileId}:${authority.epoch}`;
  const lastRevealScope = useRef(revealScope);
  if (lastRevealScope.current !== revealScope) {
    lastRevealScope.current = revealScope;
    if (revealCount !== liteInitialRows) setRevealCount(liteInitialRows);
  }
  useEffect(() => {
    if (!lite || !active || !foreground || revealCount >= rows.length) return;
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleStep = () => {
      timer = setTimeout(() => {
        timer = undefined;
        setRevealCount(count => Math.min(rows.length, count + liteRevealStep));
      }, liteRevealDelayMs);
      (timer as {unref?: () => void}).unref?.();
    };
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(() => {frame = undefined; scheduleStep();});
    } else {
      scheduleStep();
    }
    return () => {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, foreground, lite, liteRevealDelayMs, liteRevealStep, revealCount, rows.length]);
  const capturedRegion = registry.capture()?.regionId;
  const focusedRowIndex = rows.findIndex(row => row.id === focus?.rowId);
  const capturedRowIndex = rows.findIndex(row => ids.row(row.id) === capturedRegion);
  // `homeMountedRows` already expands each pinned index by +/- 1. On lite devices keep the
  // pinned list to the focused/captured rows themselves so focusing Row 0 at cold start honors
  // `HOME_LITE_INITIAL_ROWS` (mounting rows 0..1 immediately and revealing lower rows over frames)
  // rather than mounting 4 rows synchronously in one commit.
  const mountedRows = homeMountedRows(
    rows.length,
    visibleRange[0],
    visibleRange[1],
    lite ? [
      focusedRowIndex,
      capturedRowIndex,
    ] : [
      focusedRowIndex,
      focusedRowIndex >= 0 ? focusedRowIndex + 1 : -1,
      focusedRowIndex >= 0 ? focusedRowIndex + 2 : -1,
      focusedRowIndex >= 0 ? focusedRowIndex + 3 : -1,
      capturedRowIndex,
      capturedRowIndex >= 0 ? capturedRowIndex + 1 : -1,
      capturedRowIndex >= 0 ? capturedRowIndex + 2 : -1,
    ],
    lite && revealCount < rows.length ? liteOverscan : lite ? 2 : 3,
    lite && revealCount < rows.length ? revealCount : undefined,
  );
  // Only rows that are mounted (visible, overscan or focus-pinned) ask the server for their shelf.
  // The drawn skeleton rows are demanded too: they are not in `rows` until they load, so leaving them out
  // parked every deferred row after a restore forever.
  const rowDemand = JSON.stringify([...rows.filter((_row, index) => mountedRows.has(index)).map(row => row.id), ...pendingRows.map(row => row.id)]);
  // TV: skeleton rows have no focus target, so Down from the hero and the first native focus would otherwise skip
  // them to Customize and scroll Home to the bottom. Customize waits until no row is still loading.
  const holdCustomize = pendingRows.length > 0;
  const mixes = useSyncExternalStore(runtime.mixes?.subscribe ?? noMixesSubscription, runtime.mixes?.getSnapshot ?? noMixesSnapshot);
  const hasMixes = mixes?.phase === 'ready' && mixes.rows.length > 0;
  // TV Home opens on the first Continue Watching card under a moderate hero that follows focus; there is
  // no rotating spotlight with buttons. So the spotlight offers no focus stop: the start is the first row's first card, Up
  // from that row stops there, and the hero shows the focused card (FocusPreviewHero).
  const startNow = useRef<() => ReturnType<typeof resolveTVHomeStart>>(() => ({kind: 'waiting'}));
  const regionMap = useMemo(
    () => tvHomeRegionMap(authority, [...rowIds, ...(hasMixes ? [mixesFocusRow] : [])], {spotlightFocusable: false, start: () => startNow.current().address}),
    [authority, hasMixes, rowIds],
  );
  const mixesRegion = regionMap.rows.get(mixesFocusRow);
  const hasPlayback = !!runtime.playback;
  const startModel = useMemo(
    () => homeStartModel(document, authority, {rows: rowIds, readLibraryIds: readLibraries, mixesReady: hasMixes, playbackAvailable: hasPlayback, spotlight: false}),
    [authority, document, hasMixes, hasPlayback, readLibraries, rowIds],
  );
  const resolveStart = useCallback(() => resolveTVHomeStart(registry, startModel), [registry, startModel]);
  startNow.current = resolveStart;
  const homeBackOpensRail = typeof tvHomeBackOpensRail === 'function'
    ? tvHomeBackOpensRail((Platform as {OS?: string} | undefined)?.OS)
    : (Platform as {OS?: string} | undefined)?.OS === 'android' || (Platform as {OS?: string} | undefined)?.OS === 'kepler';
  useTVPageBack(runtime, {kind: 'home'}, true, {
    // A pending jump from removed content cannot survive an actionless page.
    // On Android TV and Vega OS, Back on Home opens the left rail (handled by TVShell) while
    // registerTop stays registered for rail Home-reselect and return-to-Home transitions.
    scope: startModel.actionless ? 'empty' : 'content', registerTop: true, backEnabled: !homeBackOpensRail,
    current: () => active && foreground && sameAuthority(authority, runtime.getSnapshot().authority),
    // Prefer the row's remembered card when mounted so tvOS Menu never targets an offscreen card 0
    // scrolled under the side menu; fall back to the resolved start address otherwise.
    start: () => {
      const start = resolveStart().address;
      if (!start) return undefined;
      const kept = registry.remembered(start.regionId);
      return kept && registry.child({regionId: start.regionId, childId: kept}) ? {regionId: start.regionId, childId: kept} : start;
    },
    atTop: () => {const start = resolveStart(); return start.kind === 'empty' || vertical.offset.value <= 0 && start.kind === 'ready';},
    // The hero keeps showing the focused card while Home scrolls back up, so the first row stays where focus can reach it.
    scrollTop: () => moveToTop(0, true),
  });
  useLayoutEffect(() => {
    if (startModel.actionless && scrolled.current && !runtime.retirementSignal?.aborted && current()) {
      scrolled.current = false; onScrolledChange?.(false);
    }
  }, [current, onScrolledChange, runtime, startModel.actionless]);
  const ranges = useRef(new Map<string, {first: number; last: number; keys?: readonly string[]}>());
  const viewportHeight = spec.canvasHeight, viewportWidth = spec.canvasWidth;
  const rowsViewportHeight = useSharedValue(viewportHeight - heroHeight);
  const rowsViewportHeightRef = useRef(viewportHeight - heroHeight);

  // Cold-launch timing: record the first commit with Home's document on screen, once per process.
  useEffect(() => {if (document && current()) logBootMilestone('home-painted', {rows: document.rows.length});}, [document, current]);
  // The restore has already read Home: a mount reads only when nothing has been read yet.
  useEffect(() => {if (current() && !runtime.home.getSnapshot().document) {noteHomeRead('mount'); void runtime.home.load();}}, [current, runtime]);
  useEffect(() => {const sub = AppState.addEventListener('change', state => setForeground(state === 'active')); return () => sub.remove();}, []);
  useEffect(() => {
    if (snapshot.phase !== 'loading' && snapshot.phase !== 'idle') return;
    // Only the 300 ms and slow thresholds matter: two timers, not a 120 ms re-render clock.
    setLoadingElapsed(0);
    const timers = [skeletonTiming.delayMs, skeletonTiming.slowMs].map(at => setTimeout(() => setLoadingElapsed(at), at));
    return () => timers.forEach(clearTimeout);
  }, [snapshot.phase]);
  // One timer per live expiry (live-expiry.ts). Unrelated document updates (row
  // hydration) keep it; only a re-read that brings back the same or an expired expiry backs off.
  const liveTimer = useRef<{expiry: string; timer: ReturnType<typeof setTimeout>} | undefined>(undefined);
  const liveMemory = useRef<LiveRereadMemory>({stalls: 0});
  const clearLiveTimer = useCallback(() => {if (liveTimer.current) {clearTimeout(liveTimer.current.timer); liveTimer.current = undefined;}}, []);
  useEffect(() => clearLiveTimer, [clearLiveTimer]);
  useEffect(() => {
    if (!active || !foreground || !document) {clearLiveTimer(); return;}
    // Only live rows on screen or about to be: an off-screen deferred row keeps its old answer
    // until hydration reads it again, so its stale expiry must not drive Home re-reads.
    const demanded = new Set(JSON.parse(rowDemand) as string[]);
    const plan = liveRereadPlan(document.rows.filter(row => demanded.has(row.id)), liveMemory.current);
    if (!plan) {clearLiveTimer(); liveMemory.current = {stalls: 0}; return;}
    if (liveTimer.current?.expiry === plan.expiry) return;
    clearLiveTimer();
    liveMemory.current = {expiry: plan.expiry, stalls: plan.stalls};
    const timer = setTimeout(() => {
      if (liveTimer.current?.timer === timer) liveTimer.current = undefined;
      if (current()) {noteHomeRead('live-expiry'); void runtime.home.revalidate().catch(runtime.reportError);}
    }, plan.delayMs);
    liveTimer.current = {expiry: plan.expiry, timer};
  }, [active, clearLiveTimer, current, document, foreground, rowDemand, runtime]);
  // Saved views on Home past the first few arrive deferred: the demanded rows (mounted, plus the drawn pending ones) are
  // read by client-core's HomeService, one read per row, stopped when a row stops being demanded.
  useEffect(() => {runtime.home.demand(active && foreground && current() ? JSON.parse(rowDemand) as string[] : []);}, [active, current, foreground, rowDemand, runtime]);
  const lastOffsetRef = useRef(0);
  const updateViewport = useCallback((y: number) => {
    lastOffsetRef.current = y;
    if (startModel.actionless) return;
    if (scrolled.current !== (y > 0)) {scrolled.current = y > 0; onScrolledChange?.(scrolled.current);}
    const boxes = boxesRef.current, range = homeVisibleRange(boxes, y, rowsViewportHeightRef.current - bottomInset);
    const visible = new Set(boxes.slice(range[0], range[1] + 1).map(box => box.id));
    setVisibleRange(previous => previous[0] === range[0] && previous[1] === range[1] ? previous : range);
    setVisibleRows(previous => previous.size === visible.size && [...visible].every(id => previous.has(id)) ? previous : visible);
  }, [bottomInset, onScrolledChange, startModel.actionless]);
  // Extract the shared value before creating the worklet so the scroll handler never captures
  // and serializes the entire `vertical` FocusAnchor handle (onScroll, scrollRef, scrollStyle, etc.).
  const verticalOffset = vertical.offset;
  useLayoutEffect(() => {scrollBoxes.value = rowBoxes; reportedRange.value = ''; updateViewport(lastOffsetRef.current);}, [rowBoxes, scrollBoxes, reportedRange, updateViewport]);
  const onScroll = useAnimatedScrollHandler(event => {
    const y = event.contentOffset.y;
    verticalOffset.value = y;
    const range = homeVisibleRange(scrollBoxes.value, y, rowsViewportHeight.value - bottomInset);
    const next = `${range[0]}:${range[1]}:${y > 0}`;
    if (reportedRange.value !== next) {reportedRange.value = next; runOnJS(updateViewport)(y);}
  });
  const focusedRow = useMemo(() => rows.find(row => row.id === heroFocus?.rowId), [heroFocus?.rowId, rows]);
  const focusedEntry = useMemo(() => focusedRow?.entries.find(entry => entry.id === heroFocus?.entryId), [focusedRow, heroFocus?.entryId]);
  const isRepeating = repeating || vertical.repeating;
  const createDetailPrefetch = runtime.createDetailPrefetch;
  const dwellPrefetch = useMemo(
    () => createDetailPrefetch?.(() => currentRef.current()),
    [createDetailPrefetch],
  );
  useEffect(() => () => dwellPrefetch?.dispose(), [dwellPrefetch]);
  useEffect(() => {
    if (!dwellPrefetch) return;
    if (!active || !foreground || railExpanded || heroObscured || recovery.visible || isRepeating || !focusedEntry) {
      dwellPrefetch.cancel();
      return;
    }
    dwellPrefetch.focus({
      id: focusedEntry.id,
      kind: focusedEntry.kind,
      libraryId: focusedEntry.libraryId,
      showId: focusedEntry.show?.id,
    });
  }, [active, dwellPrefetch, focusedEntry, foreground, heroObscured, isRepeating, railExpanded, recovery.visible]);
  const preview = useMemo(() => {
    void t;
    const target = focusedEntry && focusedRow ? homePlayTarget(focusedRow, focusedEntry) : undefined;
    const primaryAction = focusedRow?.kind === 'continue' && !!runtime.playback && !!target?.playback ? 'play' as const : 'navigate' as const;
    return focusedEntry ? {
      ...tvFocusHeroCandidate(focusedEntry, runtime.text, target, runtime.artwork),
      primaryAction,
    } satisfies HomeCandidate : undefined;
  }, [focusedEntry, focusedRow, runtime.artwork, runtime.playback, runtime.text, t]);
  const candidates: readonly HomeCandidate[] = useMemo(() => document ? homeSpotlightModels(document).map(model => ({
    ...tvFocusHeroCandidate(model.entry, runtime.text, model.primary?.entry, runtime.artwork),
    title: model.entry.displayTitle || model.entry.title,
    overview: model.overview,
    reason: serverTextLabel(labels, model.reason.text),
    primaryLabel: model.primary ? t(model.primary.label.key, model.primary.label.params) : undefined,
  })) : [], [document, runtime.artwork, runtime.text, labels, t]);
  const enteringFromRailRef = useRef(enteringFromRail);
  enteringFromRailRef.current = enteringFromRail;
  useEffect(() => {
    const request = () => {
      const start = resolveStart();
      return initialEntry.request({
        active: heroActive && foreground && (!railExpanded || enteringFromRail) && !recovery.visible && current() && start.kind === 'ready',
        primary: start.address?.regionId ?? ids.spotlight,
        ignoreFocusRegion: enteringFromRail ? ids.rail : undefined,
        canReask: () => currentRef.current() && enteringFromRailRef.current,
      });
    };
    if (request() !== 'waiting') return;
    let live = true, pending = false;
    const off = registry.subscribe(() => {
      if (pending) return;
      pending = true;
      // Registration may run during a layout commit; land only after it settles.
      queueMicrotask(() => {pending = false; if (live && request() !== 'waiting') off();});
    });
    return () => {live = false; off();};
  }, [initialEntry, heroActive, foreground, railExpanded, enteringFromRail, recovery.visible, current, ids.spotlight, ids.rail, registry, resolveStart]);
  useEffect(() => () => initialEntry.stop?.(), [initialEntry]);


  const contentHeight = useRef<number>(rowsViewportHeightRef.current);
  const anchorRow = useCallback((box: {y: number; height: number}) => vertical.anchor(box.y + (rowsTopRef.current ?? topBleed), box.height, rowsViewportHeightRef.current, contentHeight.current, topBleed, spec.bottomClear), [spec.bottomClear, topBleed, vertical]);
  const anchorRowRef = useRef(anchorRow);
  anchorRowRef.current = anchorRow;
  const currentRef = useRef(current);
  currentRef.current = current;
  const onRowFocus = useCallback((row: HomeRow, entryId: string) => {
    initialEntry.finish();
    const sameRow = focusTarget.current?.rowId === row.id;
    setFocus({rowId: row.id, entryId}); setHeroFocused(false);
    if (row.entries.some(entry => entry.id === entryId)) setMediaFocus({rowId: row.id, entryId});
    // Horizontal Left/Right moves inside the same row must never re-invoke vertical row anchoring.
    if (sameRow) return;
    const targetRowId = row.id;
    requestAnimationFrame(() => {
      if (!currentRef.current() || !canAnchor.current || focusTarget.current?.rowId !== targetRowId) return;
      const box = rowPositions.current.get(targetRowId);
      if (box) anchorRowRef.current(box);
    });
  }, [initialEntry, setFocus, setMediaFocus]);
  const onRowFocusRef = useRef(onRowFocus);
  onRowFocusRef.current = onRowFocus;
  const onChromeFocus = useCallback((chromeId: string) => {
    initialEntry.finish();
    // Moving focus onto non-media chrome (Customize Home, Mixes) anchors it into the clipped rows viewport
    // while keeping `mediaFocus` (the last-focused media item's hero) gracefully intact.
    const sameRow = focusTarget.current?.rowId === chromeId;
    setFocus({rowId: chromeId, entryId: chromeId});
    setHeroFocused(false);
    if (sameRow) return;
    requestAnimationFrame(() => {
      if (!currentRef.current() || !canAnchor.current || focusTarget.current?.rowId !== chromeId) return;
      const box = rowPositions.current.get(chromeId);
      if (box) anchorRowRef.current(box);
    });
  }, [initialEntry, setFocus]);
  const isTargetActivelyFocused = useCallback((rowId: string) => {
    if (registry.isRegionActive(ids.rail)) return false;
    const captured = registry.capture()?.regionId;
    if (!captured) return true;
    return captured === (rowId === '__customize__' ? ids.customize : ids.row(rowId));
  }, [ids, registry]);
  const isTargetActivelyFocusedRef = useRef(isTargetActivelyFocused);
  isTargetActivelyFocusedRef.current = isTargetActivelyFocused;
  const onCustomizeLayout: ViewProps['onLayout'] = useCallback((event: Parameters<NonNullable<ViewProps['onLayout']>>[0]) => {
    const relative = event.nativeEvent.layout;
    rowPositions.current.set('__customize__', relative);
    if (canAnchor.current && focusTarget.current?.rowId === '__customize__' && isTargetActivelyFocusedRef.current('__customize__') && currentRef.current()) anchorRowRef.current(relative);
  }, []);
  const onCustomizeFocus = useCallback(() => onChromeFocus('__customize__'), [onChromeFocus]);
  const onMixesLayout: ViewProps['onLayout'] = useCallback((event: Parameters<NonNullable<ViewProps['onLayout']>>[0]) => {
    const relative = event.nativeEvent.layout;
    rowPositions.current.set(mixesFocusRow, relative);
    if (canAnchor.current && focusTarget.current?.rowId === mixesFocusRow && isTargetActivelyFocusedRef.current(mixesFocusRow) && currentRef.current()) anchorRowRef.current(relative);
  }, []);
  const onMixesFocus = useCallback(() => onChromeFocus(mixesFocusRow), [onChromeFocus]);
  const setViewportHeight = useCallback((height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    rowsViewportHeightRef.current = height;
    rowsViewportHeight.value = height;
    const target = focusTarget.current, box = target && rowPositions.current.get(target.rowId);
    if (box && target && canAnchor.current && isTargetActivelyFocusedRef.current(target.rowId) && currentRef.current()) anchorRowRef.current(box);
  }, [rowsViewportHeight]);
  const onContentHeight = useCallback((height: number) => {
    if (!Number.isFinite(height) || height <= 0 || Math.abs(contentHeight.current - height) < 1) return;
    contentHeight.current = height;
    const target = focusTarget.current, box = target && rowPositions.current.get(target.rowId);
    if (box && target && canAnchor.current && isTargetActivelyFocusedRef.current(target.rowId) && currentRef.current()) anchorRowRef.current(box);
  }, []);
  const rowHandlers = useRef(new Map<string, {
    row: HomeRow;
    retainedEntryId?: string;
    retainedIds?: readonly string[];
    onLayout: ViewProps['onLayout'];
    onItemFocus: (id: string) => void;
    onCardFocus: (item: HomeCardModel) => void;
    rangeDeps?: readonly [HomeRow, HomeRow | undefined, number, boolean, readonly string[], typeof current, NativeShellRuntime];
    onRange?: (first: number, last: number) => void;
    onVisibleKeys?: (keys: readonly string[]) => void;
    seeAllDeps?: readonly [HomeRow['seeAll'], string, typeof guarded, NativeShellRuntime];
    seeAll?: () => void;
  }>());
  const setRowsTop = (top: number) => {
    rowsTopRef.current = top;
    publishRowsTop(top);
    const target = focusTarget.current, box = target && rowPositions.current.get(target.rowId);
    if (box && target && canAnchor.current && isTargetActivelyFocusedRef.current(target.rowId) && current()) anchorRow(box);
  };
  const focusSpotlight = () => {initialEntry.finish(); setHeroFocused(true); moveToTop(0, true); setFocus(undefined);};
  const blurSpotlight = () => setHeroFocused(false);
  const actions = (candidate: HomeCandidate): {region: FocusRegionProps; buttons: readonly HomeHeroAction[]} => {
    const {entry, target} = candidate;
    const {offers, order} = homeSpotlightFocusActions(entry, target, {platform: 'tv', playbackAvailable: !!runtime.playback});
    const focusProps = {onFocus: focusSpotlight, onBlur: blurSpotlight};
    const buttons: HomeHeroAction[] = [];
    if (target?.playback && offers.playable) {
      const playback = target.playback;
      buttons.push({id: 'play', label: candidate.primaryLabel ?? t('next.home.play'), icon: 'i-play', variant: 'primary',
        onPress: () => guarded(() => runtime.actions.play(entry, playback)), onLongPress: () => guarded(() => runtime.actions.more(entry)), ...focusProps});
    }
    if (offers.watchlisted !== undefined) buttons.push({id: 'my-list', label: t('next.home.myList'), icon: offers.watchlisted ? 'i-check' : 'i-plus', variant: 'glass', ...focusProps,
      onPress: () => guarded(() => {void runtime.actions.myList(entry, !offers.watchlisted).then(() => {if (current()) {noteHomeRead('my-list'); return runtime.home.revalidate();}}).catch(runtime.reportError);})});
    if (offers.details) buttons.push({id: 'details', label: t('action.details'), variant: 'glass', onPress: () => guarded(() => runtime.actions.navigate(entry)), ...focusProps});
    return {region: {...regionMap.spotlight, entry: order[0], orientation: 'horizontal', order}, buttons};
  };
  function rowModel(index: number) {
    const model = rowModels[index]!, {row, presentation, title, subtitle, physicalIds} = model;
    const source = sourceById.get(row.id);
    // Keep artwork live for visible shelves plus the next shelf directly below focus/viewport so
    // pressing Down enters a shelf whose posters are already hydrated instead of blank placeholders.
    const nextBelowFocus = focusedRowIndex >= 0 ? index === focusedRowIndex + 1 : index === 1;
    const nextBelowViewport = index === visibleRange[1] + 1;
    const shown = active && foreground && (visibleRows.has(row.id) || nextBelowFocus || nextBelowViewport || !rowPositions.current.has(row.id) && index === 0);
    const retainedEntryId = registry.isRegionActive(ids.row(row.id)) && focus?.rowId === row.id ? focus.entryId : undefined;
    const pending = pages.state(row.id), waitingItem = presentation.cards.at(-1);
    const waitingId = pending?.loading ? pending.waitingId : ids.page(row.id, row.nextCursor);
    const paging = waitingItem && !row.live && !row.collection && source ? {hasMore: !!row.nextCursor || !!pending?.loading,
      loading: !!pending?.loading || !!snapshot.paging?.has(row.id) || !shown, failed: !!pending?.failed && pending.cursor === row.nextCursor,
      waitingId, waitingItem, fulfilled: pending?.fulfilled, requestNext: () => {if (shown && current()) void pages.request(source, waitingId);}} : undefined;
    let handlers = rowHandlers.current.get(row.id);
    if (!handlers) {
      const rowId = row.id;
      const entry = {
        row,
        retainedEntryId,
        retainedIds: retainedEntryId !== undefined ? [retainedEntryId] : undefined,
        onItemFocus: (id: string) => onRowFocusRef.current(entry.row, id),
        onCardFocus: (item: HomeCardModel) => onRowFocusRef.current(entry.row, item.entry.id),
        onLayout: ((event: Parameters<NonNullable<ViewProps['onLayout']>>[0]) => {
          const relative = event.nativeEvent.layout;
          rowPositions.current.set(rowId, relative);
          const activeLayoutKey = rowLayoutKeyRef.current;
          setMeasuredRows(before => {
            const measured = before.layout === activeLayoutKey ? before.boxes.get(rowId) : undefined;
            if (measured?.y === relative.y && measured.height === relative.height) return before;
            const boxes = new Map(before.layout === activeLayoutKey ? before.boxes : []); boxes.set(rowId, relative);
            return {layout: activeLayoutKey, boxes};
          });
          if (canAnchor.current && focusTarget.current?.rowId === rowId && isTargetActivelyFocusedRef.current(rowId) && currentRef.current()) anchorRowRef.current(relative);
        }) as ViewProps['onLayout'],
      };
      handlers = entry;
      rowHandlers.current.set(row.id, handlers);
    } else {
      handlers.row = row;
      if (handlers.retainedEntryId !== retainedEntryId) {
        handlers.retainedEntryId = retainedEntryId;
        handlers.retainedIds = retainedEntryId !== undefined ? [retainedEntryId] : undefined;
      }
    }
    const retainedIds = handlers.retainedIds;
    const rangeDeps = [row, source, index, shown, physicalIds, current, runtime] as const;
    if (!handlers.rangeDeps || rangeDeps.some((value, at) => !Object.is(value, handlers!.rangeDeps![at]))) {
      const currentHandlers = handlers;
      handlers.rangeDeps = rangeDeps;
      handlers.onRange = (first: number, last: number) => {
        if (!source || !current()) return;
        const keys = ranges.current.get(row.id)?.keys;
        ranges.current.set(row.id, {first, last, keys}); runtime.setHomeWindow(source, index, first, last, shown, physicalIds, currentHandlers.retainedIds, keys);
        if (shown && row.live && pageAtVisibleEnd(row, last, 10)) void runtime.home.more(row.id);
      };
      handlers.onVisibleKeys = (keys: readonly string[]) => {
        if (!source || !current()) return;
        const before = ranges.current.get(row.id) ?? {first: 0, last: -1};
        ranges.current.set(row.id, {...before, keys}); runtime.setHomeWindow(source, index, before.first, before.last, shown, physicalIds, currentHandlers.retainedIds, keys);
      };
    }
    const seeAllDeps = [row.seeAll, title, guarded, runtime] as const;
    if (!handlers.seeAllDeps || seeAllDeps.some((value, at) => !Object.is(value, handlers!.seeAllDeps![at]))) {
      handlers.seeAllDeps = seeAllDeps;
      handlers.seeAll = row.seeAll ? () => guarded(() => runtime.actions.seeAll(row.seeAll!, title)) : undefined;
    }
    return {...model, title, subtitle, source, shown, physicalIds, retainedIds, range: ranges.current.get(row.id), paging, onRange: handlers.onRange!,
      onVisibleKeys: handlers.onVisibleKeys!, onLayout: handlers.onLayout, mounted: mountedRows.has(index), focus: regionMap.rows.get(row.id),
      onItemFocus: handlers.onItemFocus, onCardFocus: handlers.onCardFocus, seeAll: handlers.seeAll};
  }
  const retry = () => guarded(() => {void runtime.home.retry();});
  return {t, labels, ids, snapshot, cachedAtMount: cachedAtMount.current, document, recovery, foreground, visible: active && foreground,
    librariesUnavailable, loadingElapsed, heroHeight, heroActive, heroVisible, heroFocused: heroFocused && !railExpanded,
    preview, candidates, activeIndex, setActiveIndex, actions, showBackdrops, repeating: repeating || vertical.repeating, startModel,
    rows, rowModels, rowBoxes, rowModel, pendingRows, width: viewportWidth, mixesRegion, customizeRegion: regionMap.customize, holdCustomize, current,
    cardFocusId: homeCardFocusId, setRepeating, retry, customize: () => guarded(runtime.actions.customize),
    onCustomizeFocus, onCustomizeLayout, onMixesFocus, onMixesLayout, setViewportHeight,
    setRowsTop, scroll: {testID: 'native-home', ref: vertical.scrollRef, style: vertical.scrollStyle, onScroll, onScrollBeginDrag: vertical.stop,
      bottomInset, onContentHeight}};
}

function sameTVRowOrder(a: HomeRow, b: HomeRow): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.artworkShape !== b.artworkShape || a.entries.length !== b.entries.length) return false;
  for (let index = 0; index < a.entries.length; index++) if (a.entries[index] !== b.entries[index]) return false;
  if (a.live === b.live) return true;
  if (!a.live || !b.live || a.live.channels.length !== b.live.channels.length) return false;
  for (let index = 0; index < a.live.channels.length; index++) if (a.live.channels[index] !== b.live.channels[index]) return false;
  return true;
}

function sameTVEntry(a: HomeRow['entries'][number], b: HomeRow['entries'][number]): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.kind !== b.kind || a.libraryId !== b.libraryId
    || a.title !== b.title || a.subtitle !== b.subtitle || a.displayTitle !== b.displayTitle
    || a.posterUrl !== b.posterUrl || a.backdropUrl !== b.backdropUrl || a.stillUrl !== b.stillUrl || a.logoUrl !== b.logoUrl
    || a.watched !== b.watched || a.watchlisted !== b.watchlisted || a.favorite !== b.favorite
    || a.progressSeconds !== b.progressSeconds || a.duration !== b.duration
    || a.unwatchedCount !== b.unwatchedCount || a.watchedCount !== b.watchedCount || a.count !== b.count
    || a.missing !== b.missing || a.available !== b.available || a.removed !== b.removed
    || a.year !== b.year || a.seasonNumber !== b.seasonNumber || a.episodeNumber !== b.episodeNumber
    || a.playback?.itemId !== b.playback?.itemId || a.playback?.startSeconds !== b.playback?.startSeconds
    || a.readingProgress?.progression !== b.readingProgress?.progression
    || a.readingProgress?.pageIndex !== b.readingProgress?.pageIndex
    || a.bookProgress?.positionMs !== b.bookProgress?.positionMs) {
    return false;
  }
  const aPaths = a.artworkPaths, bPaths = b.artworkPaths;
  if (aPaths !== bPaths) {
    if (!aPaths || !bPaths || aPaths.length !== bPaths.length) return false;
    for (let i = 0; i < aPaths.length; i++) if (aPaths[i] !== bPaths[i]) return false;
  }
  return true;
}

function sameTVRowContent(a: HomeRow, b: HomeRow): boolean {
  if (sameTVRowOrder(a, b)) return true;
  if (a.id !== b.id || a.kind !== b.kind || a.title !== b.title || a.artworkShape !== b.artworkShape
    || a.nextCursor !== b.nextCursor || a.total !== b.total || a.hasMore !== b.hasMore
    || a.deferred !== b.deferred || a.explanation !== b.explanation || a.libraryId !== b.libraryId
    || a.anchorId !== b.anchorId || a.entries.length !== b.entries.length
    || Boolean(a.live) !== Boolean(b.live) || Boolean(a.collection) !== Boolean(b.collection)) {
    return false;
  }
  for (let index = 0; index < a.entries.length; index++) {
    if (!sameTVEntry(a.entries[index]!, b.entries[index]!)) return false;
  }
  if (a.live && b.live && a.live !== b.live) {
    if (a.live.revision !== b.live.revision || a.live.group !== b.live.group
      || a.live.channels.length !== b.live.channels.length) return false;
    for (let index = 0; index < a.live.channels.length; index++) {
      const ac = a.live.channels[index]!, bc = b.live.channels[index]!;
      if (ac === bc) continue;
      if (ac.channel.id !== bc.channel.id || ac.channel.name !== bc.channel.name
        || ac.channel.generation !== bc.channel.generation || ac.channel.favorite !== bc.channel.favorite
        || ac.channel.preferenceRevision !== bc.channel.preferenceRevision
        || ac.channel.programmes.length !== bc.channel.programmes.length) {
        return false;
      }
      const ap = ac.channel.programmes[0], bp = bc.channel.programmes[0];
      if (ap?.id !== bp?.id || ap?.title !== bp?.title || ap?.end !== bp?.end) return false;
    }
  }
  if (a.collection && b.collection && a.collection !== b.collection) {
    if (a.collection.collection.id !== b.collection.collection.id
      || a.collection.collection.revision !== b.collection.collection.revision
      || a.collection.collection.itemCount !== b.collection.collection.itemCount
      || a.collection.members.length !== b.collection.members.length) {
      return false;
    }
    for (let index = 0; index < a.collection.members.length; index++) {
      if (!sameTVEntry(a.collection.members[index]!, b.collection.members[index]!)) return false;
    }
  }
  return true;
}
