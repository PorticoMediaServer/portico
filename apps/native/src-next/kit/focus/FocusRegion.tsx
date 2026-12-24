import React, {createContext, forwardRef, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {findNodeHandle, Platform, TVFocusGuideView, View, type FocusGuideMethods, type ViewProps} from 'react-native';
import {useTheme} from '../theme';
import {createFocusHandleResolver, createFocusRegistry, deferStartFocus, focusTestID, requestStartFocus, setStartFocusRetryDelays, type FocusAddress, type FocusHost, type FocusRegionConfig, type FocusRegistry} from './registry';
import type {FocusCell} from './cell-navigation';
import {useHostRef} from './useHostRef';
import {useLayerCovered} from './CoveredLayer';

const platformOS = (): string | undefined => Platform?.OS as string | undefined;
deferStartFocus(platformOS() === 'android' || platformOS() === 'kepler');
setStartFocusRetryDelays(platformOS() === 'kepler' ? [60, 180, 350] : []);
const nativeHandle = createFocusHandleResolver((host: FocusHost) => findNodeHandle(host as View));
// A declared edge is real on Android TV. Android drops a next-focus aimed at a region's TVFocusGuideView (the guide
// is often not focusable natively, e.g. after react-native-tvos's focus recovery), and plain geometry decides instead. So
// there an edge names the region's entry leaf, the same view the guide would hand focus to, with the guide as fallback.
// The control re-reads the leaf when that region changes or focus moves within it (its remembered child), so Right from
// the rail returns to where focus was on the page, as the guide's memory does. tvOS keeps the guide.
const edgesToLeaves = () => (platformOS() === 'android' || platformOS() === 'kepler') && !!Platform.isTV;

const RegistryContext = createContext<FocusRegistry | null>(null);
const RegionContext = createContext<string | undefined>(undefined);
const ItemContext = createContext<Readonly<{focusId: string; testID?: string; waiting?: boolean; cell?: FocusCell; entityId?: string}> | undefined>(undefined);
// Created after the other contexts: fixtures address contexts by creation order.
/** The nearest TVRow counts the focus targets inside it (kit/layout/TVRow). */
const ScrollRowContext = createContext<((change: 1 | -1) => void) | undefined>(undefined);
export function FocusScrollRowScope({count, children}: {count: (change: 1 | -1) => void; children: React.ReactNode}) {
  return <ScrollRowContext.Provider value={count}>{children}</ScrollRowContext.Provider>;
}
/** Hears focus arriving on any kit control inside it (and leaving it), through the same `useFocusTarget` every control
 * uses, with the control's own view: a TV title page folds its hero when focus enters the panel and keeps the focused
 * control on screen. An outer scope hears what an inner one does. */
type FocusWithinListener = (focused: boolean, host: FocusHost | null) => void;
const FocusWithinContext = createContext<FocusWithinListener | undefined>(undefined);
export function FocusWithin({onChange, children}: {onChange: FocusWithinListener; children: React.ReactNode}) {
  const parent = useContext(FocusWithinContext);
  const notify = useCallback<FocusWithinListener>((focused, host) => {onChange(focused, host); parent?.(focused, host);}, [onChange, parent]);
  return <FocusWithinContext.Provider value={notify}>{children}</FocusWithinContext.Provider>;
}
/**
 * Start focus. A TV frame names the control its page starts on (the first Continue
 * Watching card on Home, Play or Resume on a title, the first row of a list, sheet or panel, Cancel in a confirmation)
 * by that control's `focusId` or `testID`, and the frame wraps its content in this scope. The control then asks for
 * focus through the same preferred ask every kit control already has (`useFocusTarget`), so Android TV and tvOS place
 * it the same way and there is one mechanism. The rail is outside every frame, so a page never starts in it.
 * Phones and tablets ignore it.
 */
const StartFocusContext = createContext<string | undefined>(undefined);
export function StartFocusScope({id, children}: {id?: string; children: React.ReactNode}) {
  const {isTV} = useTheme(), outer = useContext(StartFocusContext);
  // A frame inside a frame (a sheet over a page) names its own start; one that names none keeps the page's.
  const value = isTV ? id ?? outer : undefined;
  return value === outer ? <>{children}</> : <StartFocusContext.Provider value={value}>{children}</StartFocusContext.Provider>;
}
/** Whether the control with these ids is its frame's start. */
export function useIsStartFocus(childId: string | undefined, testID: string | undefined): boolean {
  const start = useContext(StartFocusContext);
  return start !== undefined && (start === childId || start === testID);
}
/** The side rail drawn beside a pushed TV page (its region id), so the page's own frame can send Left from its first
 * control there. A control as wide as Resume has nothing level with it in the closed rail for geometry to find. */
const PageRailContext = createContext<string | undefined>(undefined);
export function PageRailScope({rail, children}: {rail?: string; children: React.ReactNode}) {
  return <PageRailContext.Provider value={rail}>{children}</PageRailContext.Provider>;
}
export function usePageRail(): string | undefined {return useContext(PageRailContext);}
export function FocusProvider({registry, children}: {registry?: FocusRegistry; children: React.ReactNode}) {
  const parent = useContext(RegistryContext), own = useRef<FocusRegistry | undefined>(undefined);
  if (!own.current) own.current = createFocusRegistry();
  return <RegistryContext.Provider value={registry ?? parent ?? own.current}>{children}</RegistryContext.Provider>;
}
export function useOptionalFocusRegistry() {return useContext(RegistryContext);}
export function useFocusRegistry(): FocusRegistry {
  const registry = useOptionalFocusRegistry();
  if (!registry) throw new Error('A FocusProvider must contain regions that share focus.');
  return registry;
}
export function FocusItem({focusId, testID, waiting, cell, entityId, children}: {focusId: string; testID?: string; waiting?: boolean; cell?: FocusCell; entityId?: string; children: React.ReactNode}) {
  return <ItemContext.Provider value={{focusId, testID, waiting, cell, entityId}}>{children}</ItemContext.Provider>;
}
export function useFocusWaiting(): boolean {return useContext(ItemContext)?.waiting ?? false;}
export type FocusRegionProps = Omit<ViewProps, 'id' | 'onFocus' | 'onBlur'> & FocusRegionConfig & {
  onFocusChange?: (ownsFocus: boolean) => void;
  /** Optional native TVFocusGuideView destinations while this region is unfocused (e.g. collapsed TVRail
   * redirecting Left directly to its active destination). Never pass an empty array: omit/undefined clears it. */
  destinations?: readonly View[];
};
type Guide = View & FocusGuideMethods;

/** How far above its region the tvOS strip of an open upper edge lies: past a focused card's growth and ring. */
const aboveStrip = 24;
const noopUnsubscribe = () => {};
const noopSubscribe = () => noopUnsubscribe;
const emptySnapshot = () => '';
const emptyDeps: readonly string[] = [];
const emptyDestinations: readonly View[] = [];

/** Whether a region is mounted with something in it that can take focus now. */
export function useRegionOpen(id: string | undefined): boolean {
  const registry = useOptionalFocusRegistry();
  const subscribe = useCallback((listener: () => void) => id && registry ? registry.subscribeRegion(id, listener) : noopUnsubscribe, [id, registry]);
  const open = () => !!id && !!registry && registry.config(id)?.enabled !== false && registry.entryTarget(id) !== undefined;
  return useSyncExternalStore(subscribe, open, open);
}
export const FocusRegion = forwardRef<View, FocusRegionProps>(function FocusRegion({children, onFocusChange, ...props}, ref) {
  const {isTV} = useTheme();
  const parent = useOptionalFocusRegistry();
  if (!isTV) {
    const {id, entry: _entry, entryRegion: _entryRegion, parent: _parent, entryPolicy: _entryPolicy, order: _order,
      neighbors: _neighbors, screenStart: _screenStart, edges: _edges, grid: _grid, timeGrid: _timeGrid,
      stops: _stops, orientation: _orientation, explicitOrderEdges: _explicitOrderEdges, hold: _hold, loadingHold: _loadingHold, enabled: _enabled,
      destinations: _destinations, testID, ...view} = props;
    return <View {...view} testID={testID} ref={ref}><RegionContext.Provider value={id}>{children}</RegionContext.Provider></View>;
  }
  return parent ? <Region {...props} onFocusChange={onFocusChange} ref={ref}>{children}</Region>
    : <FocusProvider><Region {...props} onFocusChange={onFocusChange} ref={ref}>{children}</Region></FocusProvider>;
});
const Region = forwardRef<View, FocusRegionProps>(function Region({id, entry, entryRegion, parent: configuredParent, entryPolicy = 'memory', order, explicitOrderEdges, neighbors, screenStart, edges, grid, timeGrid, stops, orientation = 'free', hold = false, loadingHold = false, enabled: declared = true, destinations, onFocusChange, children, testID, ...view}, ref) {
  // A region in a layer a route or the player covers takes no focus either (nor do its controls: `Focusable`, `CardFrame`).
  const layerCovered = useLayerCovered(), enabled = declared && !layerCovered;
  const parent = useContext(RegionContext);
  const registry = useFocusRegistry(), {isTV} = useTheme(), owner = useRef({});
  const onHost = useCallback((host: Guide | null) => {registry.attachRegion(id, host, owner.current);}, [id, registry]);
  const {native, ref: setRef} = useHostRef<View, Guide>(ref, onHost);
  const subscribe = useCallback((listener: () => void) => registry.subscribeRegion(id, listener), [id, registry]);
  // Only re-render this guide when ownership, resolved entry target/handle, or the guide host
  // actually changes, avoiding redundant commits when non-entry children mount in a batch.
  const getRegionState = useMemo(() => {
    let previous: Readonly<{ownsFocus: boolean; entryHost: FocusHost | undefined; entryHandle: number | null; regionHost: FocusHost | undefined; config: FocusRegionConfig | undefined}> | undefined;
    return () => {
      const nextOwns = registry.isRegionActive(id) || (!!entryRegion && (registry.hasActiveDescendant?.(id) ?? false));
      const nextEntry = entryPolicy === 'entry' && nextOwns ? undefined : registry.entryTarget(id);
      const nextHandle = nativeHandle(nextEntry);
      const nextRegionHost = registry.host(id);
      const nextConfig = registry.config(id);
      if (previous && previous.ownsFocus === nextOwns && previous.entryHost === nextEntry && previous.entryHandle === nextHandle && previous.regionHost === nextRegionHost && previous.config === nextConfig) return previous;
      return previous = {ownsFocus: nextOwns, entryHost: nextEntry, entryHandle: nextHandle, regionHost: nextRegionHost, config: nextConfig};
    };
  }, [entryPolicy, entryRegion, id, registry]);
  const regionState = useSyncExternalStore(subscribe, getRegionState, getRegionState);
  // An edge above a stop is used while its target is there to take focus; the stop holds the rest of the time.
  const opensAbove = useRegionOpen(stops?.up ? edges?.up : undefined);
  const sentEnabled = useRef(enabled);
  const sentDestination = useRef<Readonly<{host: Guide; handle: number | null; autoFocus: boolean}> | undefined>(undefined);
  const nativeGuideLive = useRef(true);
  const lastLiveDestinations = useRef<readonly View[] | undefined>(undefined);
  const [, setGuideClearTick] = useState(0);
  const config = {id, entry, entryRegion, parent: configuredParent !== undefined ? configuredParent || undefined : parent, entryPolicy, order, explicitOrderEdges, neighbors, screenStart, edges, grid, timeGrid, stops, orientation, hold, loadingHold, enabled};
  useLayoutEffect(() => {registry.configure(config);});
  useLayoutEffect(() => {
    const registrationOwner = owner.current;
    const release = registry.mountRegion(id, registrationOwner);
    registry.attachRegion(id, native.current, registrationOwner);
    return () => {registry.attachRegion(id, null, registrationOwner); release();};
  }, [id, native, registry]);
  if (isTV && !id.trim()) throw new Error('A TV focus region requires a stable caller identity.');
  const ownsFocus = regionState.ownsFocus;
  useLayoutEffect(() => {onFocusChange?.(ownsFocus);}, [ownsFocus, onFocusChange]);
  // Native destinations prop is only passed when non-empty and unfocused (never `[]`, which can trap focus on tvOS).
  const liveDestinations = enabled && !ownsFocus && destinations && destinations.length > 0 ? destinations : undefined;
  if (liveDestinations) {
    lastLiveDestinations.current = liveDestinations;
    nativeGuideLive.current = true;
  } else if (!enabled || entryPolicy !== 'entry' || !ownsFocus) {
    nativeGuideLive.current = true;
  }
  // On tvOS Fabric (`RCTViewComponentView.mm`), leaving `autoFocus` active on an `entryPolicy="entry"` guide
  // causes `setDestinations([])` on focus entry to set `preferredFocusEnvironments = @[self]` instead of calling
  // `[self removeFocusGuide]`, jumping focus to the top-most subview (`Search`) when the rail expands.
  // However, dropping `destinations` and `autoFocus` together in the same commit flips `isTVSelectable` to `false`
  // during `updateProps` BEFORE `useLayoutEffect` runs `setDestinations([])`, which makes `isUserInteractionEnabled`
  // momentarily `NO` while `self.focusGuide != nil` and evicts focus out of the region.
  // Keeping the prior `destinations` prop for the single commit where `useLayoutEffect` clears the native guide
  // (with `autoFocus={false}`) removes `self.focusGuide` first, then synchronously drops `destinations` so
  // `isUserInteractionEnabled` stays `YES` and `canBecomeFocused` stays `NO`.
  // This two-commit hold is tvOS-only (`Platform?.OS === 'ios'`): on Android TV (`TVFocusGuideView`'s
  // passive `useEffect` runs AFTER `useLayoutEffect` and would re-apply the held `destinations` prop)
  // and Vega Kepler (`destinations` is passed as a direct prop), holding `destinations` would pin the guide.
  // On tvOS, `host.setDestinations([])` MUST run during `clearingEntryGuide` even when `handle` was
  // previously `null`, because `updateProps` sets `_autoFocus = NO` without calling `[self handleFocusGuide]`;
  // skipping the clear would leave `self.focusGuide != nil` after `isTVSelectable` drops to `false`,
  // freezing all D-pad traversal inside the region.
  const clearingEntryGuide = isTV && Platform?.OS === 'ios' && enabled && entryPolicy === 'entry' && ownsFocus && nativeGuideLive.current;
  const autoFocus = !(entryPolicy === 'entry' && (ownsFocus || !!liveDestinations));
  const guideDestinations = liveDestinations ?? (clearingEntryGuide ? (lastLiveDestinations.current ?? emptyDestinations) : undefined);
  useLayoutEffect(() => {
    if (!isTV) return;
    if (liveDestinations) {
      // TVFocusGuideView applies the non-empty `destinations` prop natively; reset our imperative cache
      // so clearing it when focus enters the region sends `[]` to restore free traversal.
      sentDestination.current = undefined;
      return;
    }
    // On Kepler, while a memory region already owns focus, intra-region moves do not need
    // to re-push guide destinations (Kepler's shim updates React state inside setDestinations).
    // Once focus leaves (`!ownsFocus`) or `enabled` flips, the remembered entry handle is pushed cleanly.
    const os = platformOS();
    if (os === 'kepler' && ownsFocus && entryPolicy !== 'entry' && !clearingEntryGuide && sentEnabled.current === enabled) return;
    const target = entryPolicy === 'entry' && ownsFocus ? undefined : registry.entryTarget(id);
    // Imperative destination API accepts real host handles (installed RN TV types).
    const handle = nativeHandle(target), host = native.current;
    // TVFocusGuideView clears its destinations when `focusable` goes false and never restores
    // them, so a region that was disabled (a retained, hidden page) must send them again.
    if (sentEnabled.current !== enabled) {sentEnabled.current = enabled; sentDestination.current = undefined;}
    if (!host) return;
    const needsSend = clearingEntryGuide
      || !(sentDestination.current?.host === host && sentDestination.current.handle === handle && sentDestination.current.autoFocus === autoFocus);
    if (needsSend) {
      sentDestination.current = {host, handle, autoFocus};
      host.setDestinations(handle == null ? [] : [handle]);
    }
    if (clearingEntryGuide) {
      nativeGuideLive.current = false;
      lastLiveDestinations.current = undefined;
      setGuideClearTick(tick => tick + 1);
    }
  }, [autoFocus, clearingEntryGuide, enabled, entryPolicy, id, isTV, liveDestinations, native, ownsFocus, regionState, registry]);
  // tvOS moves by position and ignores the leaf an open edge names, so with the stop lifted Up from the first card went to
  // the rail, which is nearer than a pill in the far corner. While this region holds focus, a strip just above it, clear
  // of a focused card that has grown past the region's edge, is the nearest thing up and hands focus to the edge's target.
  const above = opensAbove && ownsFocus && !hold && platformOS() === 'ios' && edges?.up ? registry.entryTarget(edges.up) : undefined;
  const body = <RegionContext.Provider value={id}>{children}{above && <TVFocusGuideView testID={`${id}.up`} destinations={[above as View]}
    style={{position: 'absolute', left: 0, right: 0, top: -aboveStrip, height: 1}}/>}</RegionContext.Provider>;
  return isTV ? <TVFocusGuideView {...view} {...(guideDestinations ? {destinations: guideDestinations as View[]} : {})} testID={testID ?? `portico.region.${encodeURIComponent(id)}`} ref={setRef} autoFocus={autoFocus}
    focusable={enabled} trapFocusUp={hold || stops?.up && !opensAbove || orientation === 'vertical' && !edges?.up}
    trapFocusDown={hold || stops?.down || orientation === 'vertical' && !edges?.down}
    trapFocusLeft={hold || stops?.left} trapFocusRight={hold || stops?.right || orientation === 'horizontal' && !edges?.right}>{body}</TVFocusGuideView>
    : <View {...view} testID={testID} ref={setRef}>{body}</View>;
});

/** The edges a region inherits from the regions around it, for the directions that leave through their side: a
 * horizontal parent passes on Up and Down, a vertical parent Left and Right. A free, held or stopped parent ends it. */
function inheritedEdges(registry: FocusRegistry, regionId: string): Partial<Record<'up' | 'down' | 'left' | 'right', string>> {
  const out: Partial<Record<'up' | 'down' | 'left' | 'right', string>> = {}, seen = new Set<string>([regionId]);
  for (const direction of ['up', 'down', 'left', 'right'] as const) {
    seen.clear(); seen.add(regionId);
    for (let parent = registry.config(regionId)?.parent; parent && !seen.has(parent); parent = registry.config(parent)?.parent) {
      seen.add(parent);
      const config = registry.config(parent);
      const across = config?.orientation === 'horizontal' ? direction === 'up' || direction === 'down' : config?.orientation === 'vertical' ? direction === 'left' || direction === 'right' : false;
      if (!config || config.hold || config.stops?.[direction] || !across) break;
      if (config.edges?.[direction]) {out[direction] = config.edges[direction]; break;}
    }
  }
  return out;
}
type TargetEdgeProps = Pick<ViewProps, 'nextFocusUp' | 'nextFocusDown' | 'nextFocusLeft' | 'nextFocusRight'>;

/** Computes a target's subscribed neighbor regions and resolved native `nextFocus*` handles.
 * Snapshotting the resulting string in `useSyncExternalStore` ensures unrelated structure emits
 * (such as sibling rows mounting in a held panel or window churn at the far end of a shelf)
 * never re-render targets whose own directional handles did not change. */
function resolveTargetEdgeState(
  activeRegistry: FocusRegistry,
  regionId: string | undefined,
  childId: string | undefined,
  disabled: boolean | undefined,
  leaves: boolean,
  nativeHost: FocusHost | null,
): Readonly<{dependencyKey: string; edgeProps: TargetEdgeProps; snapshotKey: string}> {
  const config = regionId ? activeRegistry.config(regionId) : undefined;
  const inherited = regionId ? inheritedEdges(activeRegistry, regionId) : undefined;
  const order = regionId && (config?.orientation === 'horizontal' || config?.orientation === 'vertical') ? activeRegistry.order(regionId) : undefined;
  const activeEdgeTargets: string[] = [];
  if (config && childId && !config.hold && !(config.grid || config.timeGrid)) {
    const orderKnown = !!order && order.length > 0 && order.includes(childId);
    for (const direction of ['up', 'down', 'left', 'right'] as const) {
      const target = config.edges?.[direction] ?? (config.orientation === 'free' || config.stops?.[direction] ? undefined : inherited?.[direction]);
      if (!target) continue;
      if (orderKnown && config.orientation === 'horizontal' && (direction === 'left' && order[0] !== childId || direction === 'right' && order.at(-1) !== childId)) continue;
      if (orderKnown && config.orientation === 'vertical' && (direction === 'up' && order[0] !== childId || direction === 'down' && order.at(-1) !== childId)) continue;
      activeEdgeTargets.push(target);
    }
  } else if (regionId && !config?.hold) {
    for (const target of Object.values({...inherited, ...config?.edges})) {
      if (target) activeEdgeTargets.push(target);
    }
  }
  // Edge props below also point at neighbour regions from destinations(); a
  // neighbour host that attaches later must republish them.
  const neighbours = regionId && childId && !config?.hold
    ? Object.values(activeRegistry.destinations({regionId, childId})).flatMap(target => 'regionId' in target ? [target.regionId] : []) : undefined;
  const dependencyKey = regionId
    ? JSON.stringify([...new Set([...activeEdgeTargets, ...(neighbours ?? [])])])
    : '';
  // On Kepler, `TVFocusGuideView` is a plain container View, not a focusable leaf; targeting an
  // empty region's guide host with `FocusManager.setNextFocus` triggers Volta `IView not found`
  // errors and drops directional navigation. Resolve real attached focusable leaves only on Kepler.
  const isKepler = platformOS() === 'kepler';
  const regionTarget = (id: string) => {
    if (isKepler) {
      const leaf = activeRegistry.entryAddress(id);
      return leaf ? activeRegistry.child(leaf) : undefined;
    }
    const targetConfig = activeRegistry.config(id);
    if (targetConfig?.enabled === false) return undefined;
    if (leaves) {
      const entry = activeRegistry.entryTarget(id);
      if (entry) return entry;
      // On Android TV, a region with declared child order whose leaves are not yet attached
      // (e.g. a Home shelf mounting below Popular on This Server) must not fall back to its
      // empty TVFocusGuideView host (which returns false from requestFocus and lets Android
      // FocusFinder escape sideways to TVRail). Regions without declared order still fall back
      // to their guide host.
      if (targetConfig?.order && targetConfig.order.length > 0) return undefined;
    }
    return activeRegistry.host(id);
  };
  const edgeProps: TargetEdgeProps = {};
  const address: FocusAddress | undefined = regionId && childId ? {regionId, childId} : undefined;
  const selfHandle = leaves && address ? nativeHandle(activeRegistry.child(address) ?? (disabled ? undefined : nativeHost ?? undefined)) : null;
  const isCellGrid = !!(config?.grid || config?.timeGrid);
  if (config && childId && !isCellGrid) {
    const key = {up: 'nextFocusUp', down: 'nextFocusDown', left: 'nextFocusLeft', right: 'nextFocusRight'} as const;
    const singleChild = config.order?.length === 1 && config.order[0] === childId;
    /** Android TV Fabric (`HostPlatformViewProps.cpp`) omits `trapFocus*` from `getDiffProps`, while `nextFocus*` is
     * always diffed. Self-clamping unambiguous boundary stops prevents Android FocusFinder from leaking diagonally onto
     * adjacent regions (e.g. rail <-> page). Skipped on Kepler, where Volta FocusFinder treats self-edges as an
     * unfocusable cycle. */
    const clampAtStop = (direction: 'up' | 'down' | 'left' | 'right') => {
      if (isKepler || !leaves || selfHandle == null || !config.stops?.[direction]) return;
      const onBoundary = singleChild
        || (direction === 'up' && (config.orientation === 'horizontal' || config.orientation === 'vertical' && order?.[0] === childId))
        || (direction === 'down' && (config.orientation === 'horizontal' || config.orientation === 'vertical' && order?.at(-1) === childId))
        || (direction === 'left' && (config.orientation === 'vertical' || config.orientation === 'horizontal' && order?.[0] === childId))
        || (direction === 'right' && (config.orientation === 'vertical' || config.orientation === 'horizontal' && order?.at(-1) === childId));
      if (onBoundary) edgeProps[key[direction]] = selfHandle;
    };
    for (const direction of ['up', 'down', 'left', 'right'] as const) {
      // A region without its own edge in this direction inherits its parent's when leaving across the parent's axis.
      const own = config.edges?.[direction], target = own ?? (config.orientation === 'free' || config.stops?.[direction] ? undefined : inherited?.[direction]);
      if (config.hold) continue;
      if (target) {
        if (config.orientation === 'horizontal' && (direction === 'left' && order?.[0] !== childId || direction === 'right' && order?.at(-1) !== childId)) continue;
        if (config.orientation === 'vertical' && (direction === 'up' && order?.[0] !== childId || direction === 'down' && order?.at(-1) !== childId)) continue;
        let resolved = regionTarget(target);
        if (!resolved && (direction === 'up' || direction === 'down')) {
          const seen = new Set<string>([regionId!, target]);
          let cursor: string | undefined = target;
          while (cursor) {
            const cursorConfig = activeRegistry.config(cursor);
            const nextId = direction === 'down'
              ? (cursorConfig?.edges?.down ?? cursorConfig?.neighbors?.next)
              : (cursorConfig?.edges?.up ?? cursorConfig?.neighbors?.previous);
            if (!nextId || seen.has(nextId)) break;
            seen.add(nextId);
            resolved = regionTarget(nextId);
            if (resolved) break;
            cursor = nextId;
          }
        }
        // tvOS: a shut region to the side is still the edge's target (up and down, the walk above finds the next open
        // one). Its guide refuses focus while shut and takes it again by itself. An edge dropped here while a page comes
        // back, before the control has heard that it holds focus, was never put back: Left into the side rail stayed dead.
        if (!resolved && platformOS() === 'ios' && (direction === 'left' || direction === 'right')) resolved = activeRegistry.host(target);
        const handle = nativeHandle(resolved);
        if (handle != null) edgeProps[key[direction]] = handle;
        else if (!isKepler && leaves && selfHandle != null && config.orientation === 'horizontal' && (direction === 'up' || direction === 'down')) {
          // On Android TV, leaving a declared vertical edge unresolved (`View.NO_ID`) while the
          // target shelf is mounting or disabled lets Android FocusFinder escape sideways to TVRail.
          edgeProps[key[direction]] = selfHandle;
        } else clampAtStop(direction);
      } else clampAtStop(direction);
    }
    // On Kepler everywhere, and on Android TV for opted-in overlay bars (`explicitOrderEdges`,
    // such as the TV player bottom bar), wire explicit sequential intra-region edges from
    // `config.order` so spatial FocusFinder cannot jump across unrelated controls while normal
    // Android TV shelves retain spatial Left/Right navigation.
    const explicitOrder = config.order;
    if ((isKepler || (leaves && config.explicitOrderEdges === true)) && !config.hold && regionId && explicitOrder && explicitOrder.length > 1 && (config.orientation === 'horizontal' || config.orientation === 'vertical')) {
      const index = explicitOrder.indexOf(childId);
      if (index >= 0) {
        const prevKey = config.orientation === 'horizontal' ? 'nextFocusLeft' : 'nextFocusUp';
        const nextKey = config.orientation === 'horizontal' ? 'nextFocusRight' : 'nextFocusDown';
        if (edgeProps[prevKey] == null) {
          for (let i = index - 1; i >= 0; i--) {
            const handle = nativeHandle(activeRegistry.child({regionId, childId: explicitOrder[i]!}));
            if (handle != null && handle !== selfHandle) { edgeProps[prevKey] = handle; break; }
          }
        }
        if (edgeProps[nextKey] == null) {
          for (let i = index + 1; i < explicitOrder.length; i++) {
            const handle = nativeHandle(activeRegistry.child({regionId, childId: explicitOrder[i]!}));
            if (handle != null && handle !== selfHandle) { edgeProps[nextKey] = handle; break; }
          }
        }
      }
    }
  }
  if (address && !config?.hold) {
    for (const [direction, target] of Object.entries(activeRegistry.destinations(address))) {
      const host = 'regionId' in target ? regionTarget(target.regionId) : activeRegistry.child({regionId: address.regionId, childId: target.childId});
      const handle = nativeHandle(host);
      if (handle != null) {
        const key = {up: 'nextFocusUp', down: 'nextFocusDown', left: 'nextFocusLeft', right: 'nextFocusRight'} as const;
        edgeProps[key[direction as keyof typeof key]] = handle;
      }
    }
  }
  const snapshotKey = `${dependencyKey}\n${edgeProps.nextFocusUp ?? ''}|${edgeProps.nextFocusDown ?? ''}|${edgeProps.nextFocusLeft ?? ''}|${edgeProps.nextFocusRight ?? ''}`;
  return {dependencyKey, edgeProps, snapshotKey};
}

const edgeKeys = {up: 'nextFocusUp', down: 'nextFocusDown', left: 'nextFocusLeft', right: 'nextFocusRight'} as const;
/** tvOS keeps one native guide per edge for as long as a control holds focus. An edge taken away and given back in that
 * time leaves a guide that is no longer on screen and is never put back, so that direction stays dead until focus moves.
 * So the control with focus never loses an edge it was given: a card that is no longer first in its row aims at the
 * one now before it. An edge whose region is shut keeps aiming at that region (`resolveTargetEdgeState`). */
function steadyEdges(registry: FocusRegistry, address: FocusAddress, next: TargetEdgeProps, sent: TargetEdgeProps): TargetEdgeProps {
  const at = registry.capture();
  if (at?.regionId !== address.regionId || at.childId !== address.childId) return next;
  const config = registry.config(address.regionId), out = {...next};
  if (!config || config.hold) return next;
  for (const direction of ['up', 'down', 'left', 'right'] as const) {
    const key = edgeKeys[direction];
    if (out[key] != null || sent[key] == null) continue;
    const along = config.orientation === 'horizontal' ? direction === 'left' || direction === 'right' : config.orientation === 'vertical' && (direction === 'up' || direction === 'down');
    const order = along ? registry.order(address.regionId) : [], index = order.indexOf(address.childId);
    const sibling = index < 0 ? undefined : order[index + (direction === 'left' || direction === 'up' ? -1 : 1)];
    const target = config.edges?.[direction] ?? inheritedEdges(registry, address.regionId)[direction];
    const handle = nativeHandle(sibling !== undefined ? registry.child({regionId: address.regionId, childId: sibling}) : target ? registry.host(target) : undefined);
    if (handle != null) out[key] = handle;
  }
  return out;
}

export type FocusTargetOptions<T extends FocusHost = View> = {focusId?: string; testID?: string; disabled?: boolean; ref?: React.ForwardedRef<T>;
  /** Ask for native focus once when this becomes true, matching Android TV and tvOS behavior.
   * Replaces `hasTVPreferredFocus`, which tvOS re-applies on subsequent layout changes. Callers
   * pass false while covered or disabled so returning via Back never steals stack restore focus. */
  preferred?: boolean;
  /** While true the preferred ask waits (the control is covered or not interactive yet). */
  preferredBlocked?: boolean};
/** Bind the actual native host. No remote-key listener or per-key app decision. */
export function useFocusTarget<T extends FocusHost = View>({focusId, testID, disabled, ref, preferred = false, preferredBlocked = false}: FocusTargetOptions<T>) {
  const {isTV} = useTheme();
  const registry = useOptionalFocusRegistry(), regionId = useContext(RegionContext), item = useContext(ItemContext);
  const childId = focusId ?? item?.focusId ?? testID, entityId = item?.entityId;
  const stableTestID = testID ?? item?.testID ?? (regionId && childId ? focusTestID(regionId, childId) : undefined);
  if (isTV && regionId && !childId && !disabled) throw new Error('A region child requires a stable focusId or testID from its caller.');
  const activeRegistry = isTV ? registry : null;
  const owner = useRef({}), cellKey = activeRegistry && item?.cell ? JSON.stringify(item.cell) : undefined;
  const cell = useMemo<FocusCell | undefined>(() => cellKey ? JSON.parse(cellKey) : undefined, [cellKey]);
  const committed = useRef({registry: activeRegistry, regionId, childId, disabled, cell, entityId});
  const onHost = useCallback((host: T | null) => {
    const c = committed.current;
    if (c.registry && c.regionId && c.childId) c.registry.attach({regionId: c.regionId, childId: c.childId}, c.disabled ? null : host, owner.current, c.cell, c.entityId, {batch: true});
  }, []);
  const {native, ref: setRef} = useHostRef<T>(ref ?? null, onHost);
  // A live focus stop inside a TVRow lets that row scroll (and so be focusable) on Android TV.
  const scrollRow = useContext(ScrollRowContext), within = useContext(FocusWithinContext);
  useLayoutEffect(() => {
    if (!isTV || !scrollRow || disabled) return;
    scrollRow(1);
    return () => scrollRow(-1);
  }, [disabled, isTV, scrollRow]);
  const asked = useRef(false);
  // The frame's start focus (StartFocusScope) uses the same preferred focus path as explicit callers.
  const start = useIsStartFocus(childId, stableTestID), wanted = isTV && (preferred || start);
  useLayoutEffect(() => {
    if (!wanted) {asked.current = false; return;}
    if (asked.current || disabled || preferredBlocked) return;
    asked.current = true;
    if (native.current) activeRegistry?.notePreferred?.(native.current);
    requestStartFocus(native.current);
  }, [activeRegistry, disabled, native, preferredBlocked, wanted]);
  const leaves = isTV && edgesToLeaves();
  // Cache resolved target edge state against the registry revision and local inputs so
  // render + useSyncExternalStore's getSnapshot never recompute resolveTargetEdgeState 2-3x
  // for the same registry state during a single commit.
  const edgeCache = useRef<{
    registry: FocusRegistry;
    revision: number;
    regionId: string | undefined;
    childId: string | undefined;
    disabled: boolean | undefined;
    leaves: boolean;
    host: FocusHost | null;
    result: ReturnType<typeof resolveTargetEdgeState>;
  } | undefined>(undefined);
  const readEdgeState = useCallback(() => {
    if (!activeRegistry) return undefined;
    const rev = activeRegistry.getSnapshot();
    const host = native.current;
    const cached = edgeCache.current;
    if (
      cached
      && cached.registry === activeRegistry
      && cached.revision === rev
      && cached.regionId === regionId
      && cached.childId === childId
      && cached.disabled === disabled
      && cached.leaves === leaves
      && cached.host === host
    ) {
      return cached.result;
    }
    const result = resolveTargetEdgeState(activeRegistry, regionId, childId, disabled, leaves, host);
    edgeCache.current = {registry: activeRegistry, revision: rev, regionId, childId, disabled, leaves, host, result};
    return result;
  }, [activeRegistry, childId, disabled, leaves, native, regionId]);
  const resolved = readEdgeState();
  const dependencyKey = resolved?.dependencyKey ?? '';
  const dependencies = useMemo<readonly string[]>(() => dependencyKey ? JSON.parse(dependencyKey) : emptyDeps, [dependencyKey]);
  // Structure, edge hosts and (in grids) this cell's own focus: never another cell's focus move.
  const subscribe = useCallback((listener: () => void) => activeRegistry?.subscribeTarget(regionId, dependencies, listener, childId, leaves) ?? noopUnsubscribe, [activeRegistry, childId, dependencies, leaves, regionId]);
  const getSnapshot = useCallback(() => readEdgeState()?.snapshotKey ?? '', [readEdgeState]);
  useSyncExternalStore(activeRegistry ? subscribe : noopSubscribe, activeRegistry ? getSnapshot : emptySnapshot, activeRegistry ? getSnapshot : emptySnapshot);
  useLayoutEffect(() => {
    committed.current = {registry: activeRegistry, regionId, childId, disabled, cell, entityId};
    if (!activeRegistry || !regionId || !childId) return;
    const address = {regionId, childId};
    activeRegistry.attach(address, disabled ? null : native.current, owner.current, cell, entityId, {batch: true});
    const registrationOwner = owner.current;
    return () => {activeRegistry.attach(address, null, registrationOwner, undefined, undefined, {batch: true});};
  }, [activeRegistry, cell, childId, disabled, entityId, native, regionId]);
  // A control outside every region that leaves or stops taking focus is no place to go back to.
  useLayoutEffect(() => {
    if (!activeRegistry || regionId || disabled) return;
    const host = native.current;
    return () => activeRegistry.dropLoose(host);
  }, [activeRegistry, disabled, native, regionId]);
  const preferredActive = wanted && !disabled && !preferredBlocked;
  const sentEdges = useRef<TargetEdgeProps>({});
  const edgeProps = activeRegistry && regionId && childId && platformOS() === 'ios'
    ? steadyEdges(activeRegistry, {regionId, childId}, resolved!.edgeProps, sentEdges.current) : resolved?.edgeProps;
  useLayoutEffect(() => {sentEdges.current = edgeProps ?? {};});
  if (!activeRegistry) {
    return {
      ref: setRef, testID: stableTestID, waiting: item?.waiting ?? false, preferred: preferredActive,
      onFocus: () => {within?.(true, native.current);},
      onBlur: () => {within?.(false, native.current);},
    };
  }
  const address: FocusAddress | undefined = regionId && childId ? {regionId, childId} : undefined;
  return {ref: setRef, testID: stableTestID, waiting: item?.waiting ?? false, preferred: preferredActive, ...edgeProps,
    onFocus: () => {if (!disabled) {if (address) activeRegistry.didFocus(address); else activeRegistry.noteLoose(native.current);} within?.(true, native.current);},
    onBlur: () => {if (address) activeRegistry.didBlur(address); within?.(false, native.current);},
  };
}
