import {createCellNavigator, cellFocusMemory, type FocusCell, type CellNavigation} from './cell-navigation';
/** Explicit lifecycle restoration only. Native guides perform directional traversal. */
export type FocusAddress = Readonly<{regionId: string; childId: string}>;
/** A page's start: one named control, or a reader of the control it starts on at the moment focus has to go there. */
export type FocusStart = FocusAddress | (() => FocusAddress | undefined);
export type FocusHost = {requestTVFocus?: () => void; focus?: () => void};
export type FocusEdges = Readonly<Partial<Record<'up' | 'down' | 'left' | 'right', string>>>;
export type FocusRegionConfig = Readonly<{
  id: string; entry?: string; entryRegion?: string; parent?: string; entryPolicy?: 'memory' | 'entry'; order?: readonly string[];
  neighbors?: Readonly<{next?: string; previous?: string}>; screenStart?: FocusStart;
  grid?: CellNavigation['grid']; timeGrid?: CellNavigation['timeGrid'];
  edges?: FocusEdges; stops?: Readonly<Partial<Record<'up' | 'down' | 'left' | 'right', boolean>>>; orientation?: 'horizontal' | 'vertical' | 'free'; explicitOrderEdges?: boolean; hold?: boolean; loadingHold?: boolean; enabled?: boolean;
}>;
export type FocusSnapshot = FocusAddress & Readonly<{
  /** The title the child showed when captured. In a natively windowed grid a child id names a
   * recycled slot, so a restore follows the title to whichever slot holds it now, never the old slot. */
  entityId?: string;
  order: readonly string[]; cell?: FocusCell; neighbors?: FocusRegionConfig['neighbors']; screenStart?: FocusStart; returnTo?: FocusSnapshot;
}>;
const idPart = (value: string) => encodeURIComponent(value).replaceAll('.', '%2E');
export const focusTestID = (regionId: string, childId: string): string => `portico.focus.${idPart(regionId)}.${idPart(childId)}`;
const same = (a: FocusAddress | undefined, b: FocusAddress | undefined) => !!a && !!b && a.regionId === b.regionId && a.childId === b.childId;
/** The TV fork exposes its native View command on phones too; TextInput retains focus(). */
export function requestNativeFocus(host: FocusHost | null | undefined): boolean {
  if (host?.requestTVFocus) {host.requestTVFocus(); return true;}
  if (host?.focus) {host.focus(); return true;}
  return false;
}
/** Focus asked in the commit that uncovers a layer: a page's start (a control's `preferred` / `StartFocusScope`, and the TV
 * layer stack's claim on that named start) and the stack's return to a layer's opener on Back. On Android TV it is sent on
 * the next frame. Sent in the same commit that uncovers its layer (the layer's guide turning focusable), a start lands but
 * then holds focus on that control with no D-pad key moving it (the TV artist page, 3 of 3 fresh opens; one frame later,
 * 0 of 3), and a return does not land at all (Android puts focus on the layer's first control: Back from the TV artist page
 * landed on the Music tab, not the artist's card). The kit's focus module sets this once from the platform. */
let layerNextFrame = false;
let startFocusConfirmDelays: readonly number[] = [];
export function deferStartFocus(value: boolean): void {layerNextFrame = value;}
export function isStartFocusDeferred(): boolean {return layerNextFrame;}
export function setStartFocusRetryDelays(delays: readonly number[]): void {startFocusConfirmDelays = delays;}
export function startFocusRetryDelays(): readonly number[] {return startFocusConfirmDelays;}
/** Runs `ask` now, or on Android TV on the next frame; says whether a request was (or will be) sent. */
export function afterLayerChange(ask: () => boolean, sendable = true): boolean {
  if (!layerNextFrame || typeof requestAnimationFrame !== 'function') return ask();
  if (!sendable) return false;
  requestAnimationFrame(() => {ask();});
  return true;
}
export function requestStartFocus(host: FocusHost | null | undefined): boolean {
  return afterLayerChange(() => requestNativeFocus(host), !!(host?.requestTVFocus || host?.focus));
}
/** Native host identity owns its tag. Retry unresolved hosts after attachment. */
export function createFocusHandleResolver(resolve: (host: FocusHost) => number | null) {
  const handles = new WeakMap<FocusHost, number>();
  return (host: FocusHost | undefined): number | null => {
    if (!host) return null;
    const cached = handles.get(host);
    if (cached !== undefined) return cached;
    const handle = resolve(host);
    if (handle !== null) handles.set(host, handle);
    return handle;
  };
}
/** The TV mini player's region: the pill a song or audiobook leaves at the top of a page. A page names it above its first
 * row (`edges.up` with `stops.up`), so Up reaches it while something plays and stays put while nothing does. */
export const TV_MINI_PLAYER_REGION = 'tv.mini-player';
const startAddress = (start: FocusStart | undefined) => typeof start === 'function' ? start() : start;
const namedStart = (start: FocusStart | undefined) => typeof start === 'function' ? undefined : start;
const configKey = (c: FocusRegionConfig) => JSON.stringify([c.entry, c.entryRegion, c.parent, c.entryPolicy, c.order, c.neighbors?.next, c.neighbors?.previous,
  namedStart(c.screenStart)?.regionId, namedStart(c.screenStart)?.childId, c.edges?.up, c.edges?.down, c.edges?.left, c.edges?.right, c.grid, c.timeGrid, c.stops, c.orientation, c.explicitOrderEdges, c.hold, c.loadingHold, c.enabled]);

export function createFocusRegistry() {
  type Child = {host: FocusHost; owner?: object; cell?: FocusCell; entityId?: string};
  type Region = {config: FocusRegionConfig; host?: FocusHost; hostOwner?: object; owner?: object; children: Map<string, Child>; entities: Map<string, string>; remembered?: string; descendant?: FocusAddress; cellMemory?: Readonly<{column?: number; time?: number}>; navigate?: ReturnType<typeof createCellNavigator>; cellOrder?: readonly string[]; resetCellFocus?: string; returns: Map<object, FocusSnapshot | undefined>};
  const regions = new Map<string, Region>(), listeners = new Set<() => void>();
  const scopedListeners = new Map<string, Set<() => void>>(), scopedRevisions = new Map<string, number>();
  // Focus targets read only structure (config, order, attached hosts) and, in grid and time-grid
  // regions, the cell memory a focus move updates. A plain focus move must not re-render every
  // target of the region and its ancestors: targets get their own revision.
  const targetListeners = new Map<string, Set<() => void>>(), targetRevisions = new Map<string, number>();
  // In a grid the cell memory a move updates changes edges, but only the focused cell's edges are
  // ever read (the native engine reads them from the focused view): it alone is told.
  const childListeners = new Map<string, Set<() => void>>(), childRevisions = new Map<string, number>();
  const childEdgeDeps = new Map<string, Set<{edges: readonly string[]; seen: number}>>();
  const childKey = (regionId: string, childId: string) => `${regionId}\u0000${childId}`;
  const hostListeners = new Map<string, Set<() => void>>(), hostRevisions = new Map<string, number>();
  const entryStructureListeners = new Map<string, Set<() => void>>(), entryStructureRevisions = new Map<string, number>();
  const entryRevisions = new Map<string, number>();
  const lastResolvedEntry = new Map<string, Readonly<{host: FocusHost | undefined; leaf: FocusHost | undefined}>>();
  const entryDependents = new Map<string, Set<string>>();
  const retained = new Map<object, FocusSnapshot[]>(), memory = new Map<string, string>();
  // The host that received the active focus. A commit can replace a control and give the new one the same
  // region and child id; the address alone would then name a control that never received focus.
  let activeHost: FocusHost | undefined;
  const activeAttached = (): boolean => {
    const host = active && regions.get(active.regionId)?.children.get(active.childId)?.host;
    return !!host && (!activeHost || host === activeHost);
  };
  let active: FocusSnapshot | undefined, lastFocus: FocusAddress | undefined, revision = 0, epoch = 0, recoveredEpoch = -1, requestSeq = 0;
  const pendingStructure = new Set<string>();
  let structureFlushScheduled = false;
  const maxEntryRevision = (edges: readonly string[]) => {
    let latest = 0;
    for (const edge of edges) latest = Math.max(latest, entryRevisions.get(edge) ?? 0);
    return latest;
  };
  const emit = (ids: readonly (string | undefined)[], hostId?: string, kind: 'structure' | 'focus' = 'structure', focused?: FocusAddress) => {
    // Drain any queued batched structural IDs together so a synchronous focus/configure/host emit
    // never fires ahead of an already-mutated structural change.
    const mergedIds = pendingStructure.size > 0 ? [...pendingStructure, ...ids] : ids;
    if (pendingStructure.size > 0) pendingStructure.clear();
    revision++;
    const affected = new Set<string>();
    const visit = (id: string | undefined) => {
      if (!id || affected.has(id)) return;
      affected.add(id);
      visit(regions.get(id)?.config.parent);
      for (const dependent of entryDependents.get(id) ?? []) visit(dependent);
    };
    mergedIds.forEach(visit);
    const notify = new Set(listeners);
    for (const id of affected) {
      if (regions.has(id) || scopedListeners.has(id)) scopedRevisions.set(id, revision);
      for (const listener of scopedListeners.get(id) ?? []) notify.add(listener);
      const nextHost = entryTarget(id);
      const nextLeafAddress = entryAddress(id);
      const nextLeaf = nextLeafAddress ? regions.get(nextLeafAddress.regionId)?.children.get(nextLeafAddress.childId)?.host : undefined;
      const previousResolved = lastResolvedEntry.get(id);
      const entryChanged = previousResolved === undefined
        ? (nextHost !== undefined || nextLeaf !== undefined)
        : (previousResolved.host !== nextHost || previousResolved.leaf !== nextLeaf);
      if (entryChanged) {
        if (nextHost === undefined && nextLeaf === undefined && !regions.has(id)) lastResolvedEntry.delete(id);
        else lastResolvedEntry.set(id, {host: nextHost, leaf: nextLeaf});
        entryRevisions.set(id, revision);
        if (kind === 'structure') {
          if (regions.has(id) || entryStructureListeners.has(id)) entryStructureRevisions.set(id, revision);
          for (const listener of entryStructureListeners.get(id) ?? []) notify.add(listener);
        }
      }
      const config = regions.get(id)?.config;
      if (kind === 'structure') {
        if (regions.has(id) || targetListeners.has(id)) targetRevisions.set(id, revision);
        for (const listener of targetListeners.get(id) ?? []) notify.add(listener);
      } else if (focused?.regionId === id && (config?.grid || config?.timeGrid)) {
        const key = childKey(id, focused.childId);
        childRevisions.set(key, revision);
        for (const listener of childListeners.get(key) ?? []) notify.add(listener);
      }
    }
    const refreshChildEdges = (target: FocusAddress | undefined) => {
      if (!target) return;
      const key = childKey(target.regionId, target.childId);
      const deps = childEdgeDeps.get(key);
      if (!deps) return;
      let stale = false;
      for (const dep of deps) {
        const latest = maxEntryRevision(dep.edges);
        if (latest > dep.seen) {dep.seen = latest; stale = true;}
      }
      if (stale) {
        childRevisions.set(key, revision);
        for (const listener of childListeners.get(key) ?? []) notify.add(listener);
      }
    };
    if (kind === 'focus') {
      // On Android TV / Vega (`entries=true`), only the currently focused child's outgoing `nextFocus*`
      // edges can be read by the native engine. Refresh that child alone (both on arrival via `focused`
      // and if already focused via `active` when an adjacent region updates) instead of waking
      // 16-20 unfocused sibling cards.
      refreshChildEdges(focused);
      if (active && (!focused || active.regionId !== focused.regionId || active.childId !== focused.childId)) {
        refreshChildEdges(active);
      }
    }
    if (hostId !== undefined) {
      hostRevisions.set(hostId, revision);
      for (const listener of hostListeners.get(hostId) ?? []) notify.add(listener);
    }
    for (const listener of notify) listener();
  };
  const flushStructure = () => {
    structureFlushScheduled = false;
    if (!pendingStructure.size) return;
    emit([]);
  };
  const scheduleStructureEmit = (regionId: string) => {
    // Advance revision synchronously so edge-state caches never read stale values between
    // structural mutations inside the same React commit, while coalescing listener notifications
    // into a single microtask flush.
    revision++;
    pendingStructure.add(regionId);
    if (structureFlushScheduled) return;
    structureFlushScheduled = true;
    queueMicrotask(flushStructure);
  };
  const subscribeRegion = (id: string, listener: () => void) => {
    let callbacks = scopedListeners.get(id);
    if (!callbacks) {callbacks = new Set(); scopedListeners.set(id, callbacks);}
    callbacks.add(listener);
    return () => {
      callbacks!.delete(listener);
      if (!callbacks!.size) {scopedListeners.delete(id); if (!regions.has(id)) scopedRevisions.delete(id);}
    };
  };
  const subscribeTargetRegion = (id: string, listener: () => void) => {
    let callbacks = targetListeners.get(id);
    if (!callbacks) {callbacks = new Set(); targetListeners.set(id, callbacks);}
    callbacks.add(listener);
    return () => {
      callbacks!.delete(listener);
      if (!callbacks!.size) {targetListeners.delete(id); if (!regions.has(id)) targetRevisions.delete(id);}
    };
  };
  const subscribeChild = (key: string, listener: () => void) => {
    let callbacks = childListeners.get(key);
    if (!callbacks) {callbacks = new Set(); childListeners.set(key, callbacks);}
    callbacks.add(listener);
    return () => {callbacks!.delete(listener); if (!callbacks!.size) {childListeners.delete(key); childRevisions.delete(key);}};
  };
  const subscribeHost = (id: string, listener: () => void) => {
    let callbacks = hostListeners.get(id);
    if (!callbacks) {callbacks = new Set(); hostListeners.set(id, callbacks);}
    callbacks.add(listener);
    return () => {
      callbacks!.delete(listener);
      if (!callbacks!.size) {hostListeners.delete(id); if (!regions.has(id)) hostRevisions.delete(id);}
    };
  };
  const subscribeEntryStructure = (id: string, listener: () => void) => {
    let callbacks = entryStructureListeners.get(id);
    if (!callbacks) {callbacks = new Set(); entryStructureListeners.set(id, callbacks);}
    callbacks.add(listener);
    return () => {
      callbacks!.delete(listener);
      if (!callbacks!.size) {entryStructureListeners.delete(id); if (!regions.has(id)) entryStructureRevisions.delete(id);}
    };
  };
  const subscribeChildEdges = (key: string, edges: readonly string[]) => {
    let deps = childEdgeDeps.get(key);
    if (!deps) {deps = new Set(); childEdgeDeps.set(key, deps);}
    const dep = {edges, seen: maxEntryRevision(edges)};
    deps.add(dep);
    return () => {
      deps!.delete(dep);
      if (!deps!.size) childEdgeDeps.delete(key);
    };
  };
  const removeEntryDependency = (id: string, entry: string | undefined) => {
    if (!entry) return;
    const dependents = entryDependents.get(entry);
    dependents?.delete(id);
    if (!dependents?.size) entryDependents.delete(entry);
  };
  const isRetained = (id: string) => [...retained.values()].some(chain => chain.some(saved => saved.regionId === id));
  const prune = (id: string) => {
    const r = regions.get(id);
    if (!r || r.owner || r.host || r.children.size || r.returns.size || active?.regionId === id || isRetained(id)) return;
    if (r.remembered) {
      memory.delete(id); memory.set(id, r.remembered);
      if (memory.size > 64) memory.delete(memory.keys().next().value!);
    }
    regions.delete(id);
    removeEntryDependency(id, r.config.entryRegion);
    emit([id, r.config.parent]);
    if (!scopedListeners.has(id)) scopedRevisions.delete(id);
    if (!targetListeners.has(id)) targetRevisions.delete(id);
    if (!hostListeners.has(id)) hostRevisions.delete(id);
    if (!entryStructureListeners.has(id)) entryStructureRevisions.delete(id);
    if (!regions.has(id)) lastResolvedEntry.delete(id);
  };
  const region = (id: string): Region => {
    let value = regions.get(id);
    if (!value) {value = {config: {id}, children: new Map(), entities: new Map(), returns: new Map(), remembered: memory.get(id)}; memory.delete(id); regions.set(id, value);}
    return value;
  };
  const order = (r: Region) => r.config.order ?? (r.config.grid || r.config.timeGrid ? r.cellOrder ??= [...r.children].sort(([, a], [, b]) =>
    r.config.grid ? (a.cell?.index ?? Infinity) - (b.cell?.index ?? Infinity)
      : (a.cell?.row ?? Infinity) - (b.cell?.row ?? Infinity) || (a.cell?.kind === 'channel' ? -Infinity : a.cell?.start ?? Infinity) - (b.cell?.kind === 'channel' ? -Infinity : b.cell?.start ?? Infinity)).map(([id]) => id) : [...r.children.keys()]);
  const cellOf = (r: Region, id: string): FocusCell | undefined => {
    const cell = r.children.get(id)?.cell; if (cell) return cell;
    const index = r.config.grid ? r.config.order?.indexOf(id) : undefined;
    return index !== undefined && index >= 0 ? {index} : undefined;
  };
  /** The opener an overlay registered on this region or the nearest region around it: focus inside a panel's own
   * sub-region (a programme panel's Watch live) still returns to the cell the panel was opened from. */
  const returnOf = (r: Region): FocusSnapshot | undefined => {
    for (let at: Region | undefined = r, seen = new Set<string>(); at && !seen.has(at.config.id); seen.add(at.config.id), at = at.config.parent ? regions.get(at.config.parent) : undefined) {
      const saved = [...at.returns.values()].at(-1);
      if (saved) return saved;
    }
    return undefined;
  };
  const snapshot = (address: FocusAddress): FocusSnapshot => {
    const r = region(address.regionId);
    const entityId = (address as FocusSnapshot).entityId ?? r.children.get(address.childId)?.entityId;
    return {...address, ...(entityId !== undefined ? {entityId} : {}), order: [...order(r)], ...(cellOf(r, address.childId) ? {cell: cellOf(r, address.childId)} : {}), neighbors: r.config.neighbors, screenStart: r.config.screenStart, returnTo: returnOf(r)};
  };
  const currentSnapshot = (saved: FocusSnapshot) => {
    const r = regions.get(saved.regionId);
    // Once removed, keep its last committed relative order. Saved overlay openers are immutable.
    return r && order(r).includes(saved.childId) ? snapshot(saved) : saved;
  };
  const focus = (address: FocusAddress, options?: Readonly<{resetCellMemory?: boolean}>): boolean => {
    const r = regions.get(address.regionId), entityId = (address as FocusSnapshot).entityId;
    // A captured title is focused wherever it is mounted now; while it is not mounted (a windowed grid
    // still re-projecting its slots), nothing is focused, so a caller waits rather than landing on
    // whichever title the old slot shows.
    const childId = entityId !== undefined ? r?.entities.get(entityId) : address.childId;
    const child = childId === undefined ? undefined : r?.children.get(childId);
    if (r?.config.enabled === false || childId === undefined || !child || !child.host.requestTVFocus && !child.host.focus) return false;
    if (options?.resetCellMemory && r) {
      r.cellMemory = cellFocusMemory(cellOf(r, childId), undefined, r.config, {}); r.resetCellFocus = childId; r.navigate = undefined;
    }
    if (requestNativeFocus(child.host)) {requestSeq++; return true;}
    return false;
  };
  const belongsTo = (child: string, ancestor: string): boolean => {
    const visited = new Set<string>();
    for (let id: string | undefined = child; id && !visited.has(id); id = regions.get(id)?.config.parent) {
      if (id === ancestor) return true;
      visited.add(id);
    }
    return false;
  };
  const enabledPath = (id: string): boolean => {
    const seen = new Set<string>();
    for (let current: string | undefined = id; current; current = regions.get(current)?.config.parent) {
      if (seen.has(current)) return false;
      seen.add(current);
      const r = regions.get(current);
      if (!r || r.config.enabled === false) return false;
    }
    return true;
  };
  /** Compound regions remember the actual descendant; native guides still perform every move. */
  const resolveEntry = (id: string, visited: Set<string>, allowGuide: boolean): Readonly<{host: FocusHost; address?: FocusAddress}> | undefined => {
    if (visited.has(id)) return;
    visited.add(id);
    const r = regions.get(id);
    if (!r || r.config.enabled === false) return;
    if (r.config.entryPolicy !== 'entry' && r.descendant) {
      const childRegion = regions.get(r.descendant.regionId);
      const host = childRegion?.children.get(r.descendant.childId)?.host;
      const enabled = childRegion?.config.enabled !== false;
      if (host && belongsTo(r.descendant.regionId, id)) {
        if (enabled && (allowGuide || enabledPath(r.descendant.regionId))) return {host, address: r.descendant};
        // Disabled for now (a covered page): skip it, but keep the memory for when the region is enabled again.
      } else if (enabled) r.descendant = undefined;
    }
    if (allowGuide || enabledPath(id)) {
      const first = r.config.entryPolicy === 'entry' ? r.config.entry : r.remembered ?? r.config.entry;
      for (const childId of [first, r.config.entry, ...order(r)]) {
        if (!childId) continue;
        const host = r.children.get(childId)?.host;
        if (host) return {host, address: {regionId: id, childId}};
      }
    }
    const nested = r.config.entryRegion && regions.get(r.config.entryRegion);
    if (nested && nested.config.enabled !== false) {
      const resolved = resolveEntry(nested.config.id, visited, allowGuide);
      if (resolved?.address) return resolved;
    }
    // If the preferred entryRegion has no live attached leaf yet (e.g. deferred Search results or
    // genres still hydrating), fall back across enabled direct child regions that do have a live
    // leaf before falling back to an empty guide host.
    for (const [childId, child] of regions) {
      if (child.config.parent !== id || child.config.enabled === false || visited.has(childId)) continue;
      const resolved = resolveEntry(childId, visited, allowGuide);
      if (resolved?.address) return resolved;
    }
    return nested && nested.config.enabled !== false && allowGuide && nested.host ? {host: nested.host} : undefined;
  };
  const entryTarget = (id: string, visited = new Set<string>()): FocusHost | undefined => resolveEntry(id, visited, true)?.host;
  const entryAddress = (id: string): FocusAddress | undefined => resolveEntry(id, new Set(), false)?.address;
  const focusRegion = (id: string): boolean => {
    const r = regions.get(id);
    if (r?.config.enabled === false) return false;
    if (requestNativeFocus(entryTarget(id)) || requestNativeFocus(r?.host)) {requestSeq++; return true;}
    return false;
  };
  /** The cell that stands where a saved grid cell was, once that cell is gone: the title that took a placeholder's place,
   * the same channel's row, or the programme now showing at the same time in the same row (one can end while its channel
   * is watched). Undefined while the saved cell is still mounted, or where nothing replaces it. */
  const cellReplacement = (saved: FocusSnapshot): FocusAddress | undefined => {
    const currentRegion = regions.get(saved.regionId);
    if (!currentRegion || !saved.cell || currentRegion.children.has(saved.childId)) return undefined;
    let childId: string | undefined;
    if (saved.cell.pending && saved.cell.index !== undefined && currentRegion.config.grid) {
      childId = [...currentRegion.children.keys()].find(id => {const cell = cellOf(currentRegion, id);
        return cell !== undefined && cell.index === saved.cell!.index && !cell.pending
          && (saved.cell!.generation === undefined || cell.generation === saved.cell!.generation);});
    } else if (saved.cell.kind === 'channel' && currentRegion.config.timeGrid) {
      childId = [...currentRegion.children].find(([, child]) => child.cell?.row === saved.cell?.row && child.cell?.kind === 'channel')?.[0];
    } else if (saved.cell.kind === 'programme' && currentRegion.config.timeGrid) {
      const time = currentRegion.cellMemory?.time ?? saved.cell.start ?? currentRegion.config.timeGrid.initialTime;
      const row = [...currentRegion.children].filter(([, child]) => child.cell?.row === saved.cell?.row && child.cell?.kind === 'programme')
        .sort(([, a], [, b]) => a.cell!.start! - b.cell!.start!);
      childId = (row.find(([, child]) => child.cell!.start! <= time && child.cell!.end! > time)
        ?? row.find(([, child]) => child.cell!.end! > time) ?? row.at(-1))?.[0];
    }
    return childId === undefined ? undefined : {regionId: saved.regionId, childId};
  };
  const restore = (saved: FocusSnapshot | undefined, visited = new Set<string>()): boolean => {
    if (!saved || visited.has(saved.regionId)) return false;
    visited.add(saved.regionId);
    if (focus(saved)) return true;
    const replacement = cellReplacement(saved);
    if (replacement && focus(replacement)) return true;
    const at = saved.order.indexOf(saved.childId);
    for (const childId of [...saved.order.slice(at + 1), ...saved.order.slice(0, Math.max(0, at)).reverse()]) {
      if (focus({regionId: saved.regionId, childId})) return true;
    }
    const r = regions.get(saved.regionId);
    if (r?.children.size && focusRegion(saved.regionId)) return true;
    const neighbors = r?.config.neighbors ?? saved.neighbors;
    if (neighbors?.next && focusRegion(neighbors.next)) return true;
    if (neighbors?.previous && focusRegion(neighbors.previous)) return true;
    if (saved.returnTo && restore(saved.returnTo, visited)) return true;
    const start = startAddress(r?.config.screenStart ?? saved.screenStart);
    return !!start && focus(start);
  };
  const recover = (saved: FocusSnapshot) => {
    const captured = epoch;
    queueMicrotask(() => {
      if (epoch !== captured || recoveredEpoch === captured || !same(active, saved)) return;
      if (!activeAttached()) {recoveredEpoch = captured; restore(saved);}
    });
  };
  const pendingPrunes = new Set<string>();
  let pruneFlushScheduled = false;
  const flushPrunes = () => {
    pruneFlushScheduled = false;
    if (!pendingPrunes.size) return;
    const ids = [...pendingPrunes];
    pendingPrunes.clear();
    for (const id of ids) {
      const r = regions.get(id);
      if (r && !r.owner && !r.host && !r.children.size && active?.regionId === id && !isRetained(id)) {active = undefined; activeHost = undefined; emit([id], undefined, 'focus');}
      prune(id);
    }
  };
  const schedulePrune = (id: string) => {
    pendingPrunes.add(id);
    if (pruneFlushScheduled) return;
    pruneFlushScheduled = true;
    queueMicrotask(flushPrunes);
  };
  // The last control that asked for itself as its page's start (preferredFocus), with a counter, so the layer stack
  // can tell a page that names its own start from one that does not.
  let preferred: Readonly<{host: FocusHost; seq: number}> | undefined, preferredSeq = 0;
  // The control outside every region that focus was last on (the buttons of an account page), until a region of the page
  // under the mini player takes focus or the control goes.
  let loose: FocusHost | undefined;
  return {
    /** Focus arrived on a control no region holds. */
    noteLoose(host: FocusHost | null) {loose = host ?? undefined;},
    dropLoose(host: FocusHost | null) {if (loose === host) loose = undefined;},
    looseFocus: (): FocusHost | undefined => loose,
    /** A control's own start ask (useFocusTarget's preferred). */
    notePreferred(host: FocusHost) {preferred = {host, seq: ++preferredSeq};},
    /** The latest start ask, and the counter to compare later asks against. */
    preferredAsk: () => preferred,
    preferredCount: () => preferredSeq,
    subscribe(listener: () => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
    getSnapshot: () => revision,
    subscribeRegion,
    regionSnapshot: (id: string) => scopedRevisions.get(id) ?? 0,
    /** `entries`: follow each edge region's entry leaf (Android TV and Vega).
     * When `childId` is supplied (every mounted TV control), intra-row focus moves in an adjacent
     * region NEVER wake unfocused sibling cards: structural entry changes still publish immediately
     * when the resolved entry leaf changes, and remembered-entry focus changes refresh ONLY the
     * newly focused child on arrival (`didFocus`). */
    subscribeTarget(id: string | undefined, edges: readonly string[], listener: () => void, childId?: string, entries = false) {
      const uniqueEdges = [...new Set(edges)];
      const useChildEdges = entries && id !== undefined && childId !== undefined;
      const releases = uniqueEdges.flatMap(edge => useChildEdges
        ? [subscribeHost(edge, listener), subscribeEntryStructure(edge, listener)]
        : entries ? [subscribeHost(edge, listener), subscribeRegion(edge, listener)] : [subscribeHost(edge, listener)]);
      if (id !== undefined) releases.push(subscribeTargetRegion(id, listener));
      if (id !== undefined && childId !== undefined) {
        const key = childKey(id, childId);
        releases.push(subscribeChild(key, listener));
        if (useChildEdges && uniqueEdges.length) releases.push(subscribeChildEdges(key, uniqueEdges));
      }
      return () => {for (const release of releases) release();};
    },
    targetSnapshot: (id: string | undefined, edges: readonly string[], childId?: string, entries = false) => {
      const useChildEdges = entries && id !== undefined && childId !== undefined;
      return edges.reduce(
        (latest, edge) => Math.max(
          latest,
          hostRevisions.get(edge) ?? 0,
          useChildEdges ? (entryStructureRevisions.get(edge) ?? 0) : entries ? (scopedRevisions.get(edge) ?? 0) : 0,
        ),
        id === undefined ? 0 : Math.max(targetRevisions.get(id) ?? 0, childId === undefined ? 0 : childRevisions.get(childKey(id, childId)) ?? 0),
      );
    },
    capture: (): FocusSnapshot | undefined => {
      if (!active) return undefined;
      const now = currentSnapshot(active);
      // A rebuilt snapshot is already the caller's own copy; only the kept one shares its order.
      return now === active ? {...active, order: [...active.order]} : now;
    },
    /** Counts native focus events: a caller that asked for focus can tell a real arrival from the registry's last record. */
    focusEpoch: (): number => epoch,
    /** Counts native focus requests dispatched through focus() or focusRegion(). */
    requestCount: (): number => requestSeq,
    focus, focusRegion, entryTarget, entryAddress, restore, cellReplacement,
    /** capture() also retains historical return proof; this requires a still-attached enabled leaf. */
    attachedFocus: (): FocusSnapshot | undefined => active && enabledPath(active.regionId) && activeAttached() ? snapshot(active) : undefined,
    hasRetainedFocus: () => retained.size > 0,
    /** Whether any mounted, enabled region is currently holding focus for an async loading pushed route. */
    hasLoadingHold: (): boolean => {
      for (const [id, r] of regions) {
        if (r.owner && r.config.loadingHold === true && enabledPath(id)) return true;
      }
      return false;
    },
    /** First enabled mounted non-hold region whose declared edge points back at `targetId`,
     * returning its live `screenStart` or entry address when no page focus has been recorded yet. */
    fallbackReturnTo: (targetId: string, direction: 'up' | 'down' | 'left' | 'right' = 'left'): FocusAddress | undefined => {
      for (const [id, r] of regions) {
        if (!r.owner || id === targetId || r.config.hold || r.config.loadingHold) continue;
        if (r.config.edges?.[direction] !== targetId || !enabledPath(id)) continue;
        const start = startAddress(r.config.screenStart);
        if (start && enabledPath(start.regionId) && regions.get(start.regionId)?.children.has(start.childId)) return start;
        const entry = entryAddress(id);
        if (entry) return entry;
      }
      return undefined;
    },
    cellPosition: (id: string) => regions.get(id)?.cellMemory,
    destinations(address: FocusAddress) {
      const r = regions.get(address.regionId);
      if (!r) return {};
      r.navigate ??= createCellNavigator([...r.children.keys()].flatMap(id => {const cell = cellOf(r, id); return cell ? [{id, cell}] : [];}), r.config, r.cellMemory ?? {});
      return r.navigate(address.childId);
    },
    order: (id: string): readonly string[] => {const r = regions.get(id); return r ? order(r) : [];},
    remembered: (id: string) => regions.get(id)?.remembered ?? memory.get(id),
    config: (id: string) => regions.get(id)?.config,
    host: (id: string): FocusHost | undefined => regions.get(id)?.host,
    child: (address: FocusAddress): FocusHost | undefined => regions.get(address.regionId)?.children.get(address.childId)?.host,
    /** Actual attached entity lookup is distinct from opaque native child identity. */
    entityAddress: (regionId: string, entityId: string): FocusAddress | undefined => {
      const r = regions.get(regionId), childId = r?.entities.get(entityId);
      return childId !== undefined && enabledPath(regionId) && r?.children.has(childId) ? {regionId, childId} : undefined;
    },
    recovery: (id: string): readonly FocusSnapshot[] => [active, ...[...retained.values()].flat()].filter((saved): saved is FocusSnapshot => saved?.regionId === id),
    isRegionActive: (id: string): boolean => active?.regionId === id || isRetained(id),
    /** True when active or retained focus lives inside `id` or any descendant region whose parent chain leads to `id`. */
    hasActiveDescendant: (id: string): boolean => {
      if (active && belongsTo(active.regionId, id)) return true;
      for (const chain of retained.values()) {
        if (chain.some(saved => belongsTo(saved.regionId, id))) return true;
      }
      return false;
    },
    retain(address: FocusAddress | FocusSnapshot) {
      const chain: FocusSnapshot[] = [], visited = new Set<string>();
      let saved: FocusSnapshot | undefined = 'order' in address ? address : snapshot(address);
      while (saved && !visited.has(saved.regionId)) {visited.add(saved.regionId); chain.push(saved); saved = saved.returnTo;}
      const owner = {}; retained.set(owner, chain); emit(chain.map(saved => saved.regionId), undefined, 'focus');
      return () => {if (!retained.delete(owner)) return; emit(chain.map(saved => saved.regionId), undefined, 'focus'); for (const saved of chain) schedulePrune(saved.regionId);};
    },
    registerReturn(id: string, opener: FocusSnapshot | undefined) {
      const r = region(id), owner = {}; r.returns.set(owner, opener);
      return () => {r.returns.delete(owner); schedulePrune(id);};
    },
    mountRegion(id: string, owner: object) {
      const r = region(id);
      if (r.owner && r.owner !== owner) throw new Error(`Duplicate live focus region: ${id}`);
      r.owner = owner;
      return () => {if (r.owner === owner) r.owner = undefined; schedulePrune(id);};
    },
    configure(config: FocusRegionConfig) {
      const r = region(config.id);
      if (configKey(r.config) === configKey(config) && (typeof config.screenStart !== 'function' && typeof r.config.screenStart !== 'function' || config.screenStart === r.config.screenStart)) return;
      const previousParent = r.config.parent;
      const enabledChanged = r.config.enabled !== config.enabled;
      removeEntryDependency(config.id, r.config.entryRegion);
      if (config.entryRegion) {
        let dependents = entryDependents.get(config.entryRegion);
        if (!dependents) {dependents = new Set(); entryDependents.set(config.entryRegion, dependents);}
        dependents.add(config.id);
      }
      r.navigate = undefined; r.cellOrder = undefined;
      r.config = {...config, order: config.order && [...config.order], edges: config.edges && {...config.edges}, stops: config.stops && {...config.stops}, neighbors: config.neighbors && {...config.neighbors}, screenStart: typeof config.screenStart === 'function' ? config.screenStart : config.screenStart && {...config.screenStart}};
      if (active?.regionId === config.id) active = currentSnapshot(active);
      // When a parent region toggles `enabled` (e.g. `watch-controls` enabling in the same commit
      // after child `watch-seek-region` and `watch-transport` already ran their layout effects),
      // emit every descendant too so their `entryStructureRevisions` / outgoing `nextFocus*` edges
      // resolve immediately on frame 0 rather than staying stale until a later re-render.
      const emitted: (string | undefined)[] = [config.id, previousParent];
      if (enabledChanged) {
        for (const id of regions.keys()) {
          if (id !== config.id && belongsTo(id, config.id)) emitted.push(id);
        }
      }
      emit(emitted);
    },
    attachRegion(id: string, host: FocusHost | null, owner?: object) {
      const r = host ? region(id) : regions.get(id);
      if (!r) return;
      if (host && r.host && (r.host !== host || r.hostOwner !== owner)) throw new Error(`Duplicate live focus region host: ${id}`);
      if (!host && owner && r.hostOwner !== owner) return;
      if (r.host === (host ?? undefined)) return;
      r.host = host ?? undefined; r.hostOwner = host ? owner : undefined; emit([id], id);
      if (!host && active?.regionId === id) recover(active);
      if (!host) schedulePrune(id);
    },
    attach(address: FocusAddress, host: FocusHost | null, owner?: object, cell?: FocusCell, entityId?: string, options?: Readonly<{batch?: boolean}>) {
      const r = host ? region(address.regionId) : regions.get(address.regionId);
      if (!r) return;
      const old = r.children.get(address.childId);
      if (host && old && (old.host !== host || old.owner !== owner)) throw new Error(`Duplicate live focus child: ${address.regionId}/${address.childId}`);
      if (!host && owner && old?.owner !== owner) return;
      if (old?.host === (host ?? undefined) && JSON.stringify(old?.cell) === JSON.stringify(cell) && old?.entityId === entityId) return;
      const entityOwner = entityId === undefined ? undefined : r.entities.get(entityId);
      if (host && entityOwner !== undefined && entityOwner !== address.childId) throw new Error(`Duplicate live focus entity: ${address.regionId}/${entityId}`);
      if (old?.entityId !== undefined && r.entities.get(old.entityId) === address.childId) r.entities.delete(old.entityId);
      r.navigate = undefined; r.cellOrder = undefined;
      if (host) {r.children.set(address.childId, {host, owner, cell, entityId}); if (entityId !== undefined) r.entities.set(entityId, address.childId);}
      else r.children.delete(address.childId);
      if (options?.batch) scheduleStructureEmit(address.regionId);
      else emit([address.regionId]);
      if (!host && same(active, address) && active) recover(active);
      if (!host) schedulePrune(address.regionId);
    },
    flushStructure,
    didFocus(address: FocusAddress) {
      const previous = active?.regionId;
      if (address.regionId !== TV_MINI_PLAYER_REGION) loose = undefined;
      epoch++; const r = region(address.regionId);
      const previousCell = lastFocus?.regionId === address.regionId && r.children.has(lastFocus.childId) ? cellOf(r, lastFocus.childId) : undefined;
      r.navigate = undefined;
      if (r.resetCellFocus !== address.childId) r.cellMemory = cellFocusMemory(cellOf(r, address.childId), previousCell, r.config, r.cellMemory ?? {});
      r.resetCellFocus = undefined; lastFocus = {...address};
      r.remembered = address.childId;
      const visited = new Set<string>([address.regionId]);
      for (let parent = r.config.parent; parent && !visited.has(parent); parent = region(parent).config.parent) {
        visited.add(parent); region(parent).descendant = {...address};
      }
      active = snapshot(address); activeHost = r.children.get(address.childId)?.host; emit([previous, address.regionId], undefined, 'focus', address); if (previous) schedulePrune(previous);
    },
    didBlur(address: FocusAddress) {
      const captured = epoch;
      queueMicrotask(() => {if (captured === epoch && same(active, address)) {
        // A detached focused host must recover before blur releases its ownership.
        if (!activeAttached()) {if (active) recover(active); return;}
        active = undefined; activeHost = undefined; epoch++; emit([address.regionId], undefined, 'focus'); schedulePrune(address.regionId);
      }});
    },
    size: () => ({regions: regions.size, remembered: memory.size}),
  };
}
export type FocusRegistry = ReturnType<typeof createFocusRegistry>;
