import {afterLayerChange, requestNativeFocus, requestStartFocus, type FocusHost, type FocusRegistry, type FocusSnapshot} from './registry';

/** One full-screen TV layer: the page, a route over it, the player, the listening screen. Bottom first. */
export type TVLayerSpec = Readonly<{
  key: string;
  /** The layer's own native host (its CoveredLayer). A fresh layer takes focus by asking it, which lands on the
   * element last focused there or its first focusable. A layer without a host claims focus itself. */
  host?: () => FocusHost | null | undefined;
  /** A layer that names the control it opens on asks for it itself (asked instead of the host). Returns
   * whether a request was sent; the stack asks again as elements attach, within its wait. */
  claim?: () => boolean;
  /** Focus that belongs to this layer. A layer that takes focus itself before the stack hears of it (the player) names its
   * own, so the layer under it keeps the focus it had before, not the new layer's first control. */
  owns?: (snapshot: FocusSnapshot) => boolean;
}>;
type Registry = Pick<FocusRegistry, 'capture' | 'focus' | 'restore' | 'retain' | 'subscribe'> & Partial<Pick<FocusRegistry, 'preferredAsk' | 'preferredCount' | 'focusEpoch' | 'child' | 'cellReplacement'>>;
type Clock = Readonly<{later: (run: () => void, ms: number) => unknown; cancel: (handle: unknown) => void}>;
const realClock: Clock = {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)};
/** How long a layer waits for the element it is owed to attach (a windowed grid re-projecting, a page re-enabling its cards). */
export const LAYER_FOCUS_WAIT_MS = 1000;
/** How long a restore waits for the focus event of a request it made on the control the platform had already gone back to.
 * No event ever comes for a control that already has focus, so past this it is asked for once more and the restore is over:
 * waiting out the whole of `LAYER_FOCUS_WAIT_MS` held the side rail shut (Left did nothing) and could pull focus back. */
export const LAYER_FOCUS_CONFIRM_MS = 150;

/**
 * The TV layer stack. Exactly one layer is on top; every other is covered. When a layer is
 * covered by a new one, the focus it had is kept as its opener and the new layer takes focus. When the layer
 * above it goes, it gets that focus back: the exact element (by title where it has one), waiting while it
 * attaches, then its row, region or neighbours, then the layer itself. It replaces the shell's per-case page and
 * route memories, claim loops and frame-counted returns.
 */
export function createTVLayerStack(registry: Registry, clock: Clock = realClock, wait = LAYER_FOCUS_WAIT_MS,
  /** Focus that is in no layer (the side rail, drawn beside them). Android TV's recovery can drop focus there when a layer
   * covers the one under it before the new layer can take focus; landing there is not the new layer taking focus. */
  outside: (snapshot: FocusSnapshot) => boolean = () => false) {
  let layers: readonly TVLayerSpec[] = [];
  const openers = new Map<string, Readonly<{snapshot: FocusSnapshot; release: () => void}>>();
  const listeners = new Set<() => void>();
  let revision = 0, pending: (() => void) | undefined, trailing: unknown, restoreTarget: FocusSnapshot | undefined, settlingOwed: FocusSnapshot | undefined, settlingAsking = false, disposed = false, seenPreferred = registry.preferredCount?.() ?? 0;
  const same = (a: FocusSnapshot | undefined, b: FocusSnapshot | undefined) => a?.regionId === b?.regionId && a?.childId === b?.childId;
  const emit = () => {revision++; for (const listener of [...listeners]) listener();};
  const drop = (key: string) => {const saved = openers.get(key); openers.delete(key); saved?.release();};
  // The last few places focus has been, newest last, each with the layer on top when it was taken: a layer that took focus
  // before it was pushed (or covered while focus was nowhere) points past its own. Read only on a focus change.
  const recent: {snapshot: FocusSnapshot; under?: string}[] = [];
  let seenEpoch = -1;
  const offRecent = registry.subscribe(() => {
    const epoch = registry.focusEpoch?.();
    if (epoch !== undefined && epoch === seenEpoch) return;
    seenEpoch = epoch ?? -1;
    const now = registry.capture();
    if (now && !same(now, recent.at(-1)?.snapshot)) {recent.push({snapshot: now, under: layers.at(-1)?.key}); if (recent.length > 8) recent.shift();}
  });
  // Still on screen: a page that is gone (Home, before a new destination) is never owed.
  const attached = (snapshot: FocusSnapshot) => !registry.child || !!registry.child({regionId: snapshot.regionId, childId: snapshot.childId});

  /** Keep asking until focus has moved off where it was when the layer changed (or is already on what the layer is
   * owed), or the wait runs out. A request that cannot land yet (nothing attached) is asked again as each element
   * attaches; nothing polls frames. A request never re-enters itself through the focus event it causes. */
  const settle = (ask: () => boolean, last: () => void, owed?: FocusSnapshot, once = false, strict = false) => {
    pending?.();
    if (trailing !== undefined) {clock.cancel(trailing); trailing = undefined;}
    const before = registry.capture();
    /** What the layer is owed, or the cell that stands in its place in a grid whose own cell is gone. */
    const isOwed = (now: FocusSnapshot) => !!owed && (same(now, owed) || owed.entityId !== undefined && now.entityId === owed.entityId && now.regionId === owed.regionId
      || registry.cellReplacement?.(owed)?.childId === now.childId && now.regionId === owed.regionId);
    const done = () => {
      const now = registry.capture();
      // Already on what it is owed counts only once a request for it was actually sent.
      const onOwed = !!now && granted && isOwed(now);
      // A restore is done only on what it is owed: the platform's own recovery (Android TV puts focus on the layer's first
      // control when the screen above it goes) is not where the person was. Its request lands a frame later, and the registry
      // can still name the owed element from before (Back from an audiobook author), so it also needs a focus event since it asked.
      return strict ? onOwed && (registry.focusEpoch?.() ?? 0) !== askedAt : !!now && (!same(now, before) && !outside(now) || onOwed);
    };
    let finished = false, asking = false, granted = false, askedAt = -1, confirmTimer: unknown;
    settlingOwed = owed;
    const finish = () => {
      if (finished) return;
      finished = true; off(); clock.cancel(timer); clock.cancel(confirmTimer);
      if (settlingOwed === owed) settlingOwed = undefined;
      const wasPending = pending === finish;
      if (wasPending) pending = undefined;
      if (wasPending && !disposed) emit();
    };
    const tryAsk = () => {if (asking || finished) return; asking = true; settlingAsking = true; askedAt = registry.focusEpoch?.() ?? -1; try {granted = ask() || granted;} finally {asking = false; settlingAsking = false;} if (done()) finish(); else confirm();};
    /** Focus is where a granted restore asked for it, but no focus event says so: see `LAYER_FOCUS_CONFIRM_MS`. */
    const confirm = () => {
      if (!strict || !granted || confirmTimer !== undefined) return;
      confirmTimer = clock.later(() => {
        confirmTimer = undefined;
        const now = registry.capture();
        if (finished || !now || !isOwed(now)) return;
        asking = true; settlingAsking = true;
        try {ask();} finally {asking = false; settlingAsking = false;}
        finish();
        // The registry may only remember that control (its page was still coming back, so neither request landed). With
        // nothing else focused since, it is asked for a last time at the end of the usual wait.
        if (!disposed) trailing = clock.later(() => {trailing = undefined; const at = registry.capture(); if (at && isOwed(at)) ask();}, wait);
      }, LAYER_FOCUS_CONFIRM_MS);
    };
    // A claim on a page's named start (`once`) is sent again only if focus fell outside every layer: repeating it on every
    // registry change floods the native side with requests that race the page's own. Other claims ask again as elements attach.
    const off = registry.subscribe(() => {if (finished || asking) return; if (done()) finish(); else {const now = registry.capture(); if (!once || !granted || now && outside(now)) tryAsk();}});
    const timer = clock.later(() => {if (finished) return; finish(); if (!done()) last();}, wait);
    // Always ask once: the registry can still name the old element when focus went somewhere it does not track.
    tryAsk();
    if (!finished) {pending = finish; if (!disposed) emit();}
  };
  const host = (key: string) => layers.find(layer => layer.key === key)?.host?.();
  const claim = (key: string) => {
    const target = layers.find(layer => layer.key === key);
    // A page that asked for its own start since the last layer change (Play on a title page) is claimed on that control,
    // not on the layer's host: the host would land on what the layer remembered from an earlier page.
    const start = registry.preferredAsk?.(), named = start && start.seq > seenPreferred ? start.host : undefined;
    // On Android TV, requesting focus on a freshly uncovered CoveredLayer host in the same commit that flips
    // FOCUS_BLOCK_DESCENDANTS -> FOCUS_AFTER_DESCENDANTS can trap D-pad focus on the first control (d836835f68).
    // Defer the layer-host claim by one frame on Android TV just like a named start ask.
    const ask = target?.claim ?? (named ? () => requestStartFocus(named) : target?.host ? () => requestStartFocus(host(key)) : undefined);
    if (!ask) return;
    // At the deadline, a layer whose focus is still outside it (or never moved) asks once more.
    settle(ask, () => {const now = registry.capture(); if (!now || outside(now)) ask();}, undefined, !!named && !target?.claim);
  };
  const restore = (key: string, snapshot: FocusSnapshot) => {
    restoreTarget = snapshot;
    settle(
      () => afterLayerChange(() => {
        if (registry.focus(snapshot)) return true;
        const replacement = registry.cellReplacement?.(snapshot);
        return !!replacement && registry.focus(replacement);
      }),
      () => {
        // The owed control never came: from here focus belongs wherever the fallback lands.
        restoreTarget = undefined; if (!disposed) emit();
        if (!registry.restore(snapshot)) requestNativeFocus(host(key));
      }, snapshot, false, true);
  };

  const syncLayers = (next: readonly TVLayerSpec[]) => {
      if (disposed) return;
      const before = layers.at(-1)?.key, after = next.at(-1)?.key;
      const present = new Set(next.map(layer => layer.key));
      layers = next;
      for (const key of [...openers.keys()]) if (!present.has(key)) drop(key);
      if (before === after) return;
      restoreTarget = undefined;
      emit();
      if (after === undefined) {pending?.(); return;}
      if (before !== undefined && present.has(before)) {
        // A layer was pushed over `before`: keep where focus was (an overlay's opener when focus was in one).
        const captured = registry.capture(), top = next.at(-1);
        // The player took focus as it drew, or focus was nowhere as it covered the page (Back from an episode came back to
        // Play, not its tile): the opener is the newest focus from before it.
        const mine = (snapshot: FocusSnapshot) => !!top?.owns?.(snapshot);
        const prior = !captured || mine(captured) ? [...recent].reverse().find(entry => entry.under === before && !mine(entry.snapshot)
          && !outside(entry.snapshot) && attached(entry.snapshot))?.snapshot : captured;
        const opener = prior?.returnTo ?? prior;
        drop(before);
        if (opener) openers.set(before, {snapshot: opener, release: registry.retain(opener)});
        claim(after);
        return;
      }
      const saved = openers.get(after);
      if (saved) {openers.delete(after); restore(after, saved.snapshot); saved.release(); return;}
      if (before !== undefined) claim(after);
    };

  return {
    /** The layers present now, bottom first. Call after the commit that painted them (a layout effect), so a
     * layer uncovered by that commit can already take focus. */
    sync(next: readonly TVLayerSpec[]) {
      // Start asks made up to this layer change are the old page's; a later one names the new page's start.
      try {syncLayers(next);} finally {seenPreferred = registry.preferredCount?.() ?? 0;}
    },
    top: (): string | undefined => layers.at(-1)?.key,
    isTop: (key: string): boolean => layers.at(-1)?.key === key,
    /** Whether a layer push claim or Back restore is actively settling focus into the top layer. */
    isSettling: (): boolean => pending !== undefined,
    /** The control the top layer was given back when the layer above it went, until the next layer change. A shell that
     * holds a region shut while focus settles must leave this one open, or the restore waits on the very region it needs. */
    restoring: (): FocusSnapshot | undefined => restoreTarget,
    /** Whether a focus arrival matches the layer stack's own active restore or claim target. */
    isSettlingTarget: (snapshot: FocusSnapshot): boolean =>
      settlingAsking || (!!settlingOwed && (same(snapshot, settlingOwed) || settlingOwed.entityId !== undefined && snapshot.entityId === settlingOwed.entityId && snapshot.regionId === settlingOwed.regionId)),
    /** The focus a covered layer is owed (tests and diagnostics). */
    opener: (key: string): FocusSnapshot | undefined => openers.get(key)?.snapshot,
    /** Drop a covered layer's remembered opener when the page beneath changed destination (e.g. rail navigation out of a pushed route). */
    dropOpener(key: string) {drop(key);},
    subscribe(listener: () => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
    getSnapshot: () => revision,
    dispose() {disposed = true; settlingOwed = undefined; restoreTarget = undefined; pending?.(); if (trailing !== undefined) clock.cancel(trailing); offRecent(); for (const key of [...openers.keys()]) drop(key); listeners.clear();},
  };
}
export type TVLayerStack = ReturnType<typeof createTVLayerStack>;

type LayerNavigation = Readonly<{getSnapshot: () => Readonly<{route: Readonly<{kind: string}>}>;
  presentationStack?: () => readonly Readonly<{occurrence: string; route: Readonly<{kind: string}>}>[]}> | undefined;
/** The routes above the TV page, one layer per occurrence in the Back stack (a route opened twice is two layers).
 * A JSON string, so it can be a useSyncExternalStore snapshot. */
export function tvRouteLayerKeys(navigation: LayerNavigation): string {
  const stack = navigation?.presentationStack?.();
  if (!stack) {const route = navigation?.getSnapshot().route; return JSON.stringify(route && route.kind !== 'shell' ? [`route:${JSON.stringify(route)}`] : []);}
  let page = stack.length - 1;
  while (page >= 0 && stack[page]!.route.kind !== 'shell') page--;
  return JSON.stringify(stack.slice(page + 1).map(presentation => `route:${presentation.occurrence}`));
}
/** How a layer drawn outside the shell (the listening screen) takes focus, provided by that layer while it is
 * mounted. The stack asks it when the layer goes on top. */
const layerClaims = new Map<string, () => boolean>();
export function provideTVLayerClaim(key: 'listening', claim: () => boolean): () => void {
  layerClaims.set(key, claim);
  return () => {if (layerClaims.get(key) === claim) layerClaims.delete(key);};
}
/** The full-screen TV layers, bottom first: the page, each route over it, the player, the listening screen. A TV page
 * drawn over all of them (the refused-link page) is a native `Modal`, not a layer (`tv-page-modal`). */
export function tvLayerSpecs(routes: readonly string[], expanded: boolean, listening: boolean,
  page: () => FocusHost | null, route: () => FocusHost | null, pageClaim?: () => boolean): readonly TVLayerSpec[] {
  return [{key: 'page', host: page, ...(pageClaim ? {claim: pageClaim} : {})}, ...routes.map(key => ({key, host: route})),
    // The player takes focus itself (its preferred control); the listening screen tells the stack which control it
    // opens on. Either way the stack covers what is under them and gives the layer below its focus back when they go.
    ...expanded ? [{key: 'player', owns: (snapshot: FocusSnapshot) => snapshot.regionId.startsWith('watch-')}] : [], ...listening ? [{key: 'listening', claim: () => layerClaims.get('listening')?.() ?? false}] : []];
}
