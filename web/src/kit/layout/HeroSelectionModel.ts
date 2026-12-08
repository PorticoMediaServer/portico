/** Pure state machines for the selection-linked Web Home hero:
 *  - Ergonomics controller (hover settle debounce, early-leave cancel, sticky retention,
 *    scroll cooldown suppression, off-screen visibility pause, and resetKey).
 *  - 2-layer staged decoded backdrop crossfade ([base, incoming] -> [base, revealed] -> [base]). */

export const HERO_HOVER_DEBOUNCE_MS = 235;
export const HERO_SCROLL_COOLDOWN_MS = 150;
export const HERO_DECODE_FALLBACK_MS = 350;

export type HeroSelectionTimer = Readonly<{
  schedule: (run: () => void, ms: number) => unknown;
  cancel: (token: unknown) => void;
}>;

const defaultTimer: HeroSelectionTimer = {
  schedule: (run, ms) => globalThis.setTimeout(run, ms),
  cancel: token => globalThis.clearTimeout(token as ReturnType<typeof setTimeout>),
};

export type HeroSelectionControllerOptions<T> = Readonly<{
  getKey: (value: T) => string;
  onChange: (selected: T | undefined) => void;
  hoverDebounceMs?: number;
  scrollCooldownMs?: number;
  visible?: boolean;
  interactive?: boolean;
  resetKey?: unknown;
  timer?: HeroSelectionTimer;
}>;

export type HeroSelectionController<T> = Readonly<{
  hoverEnter: (value: T) => void;
  hoverLeave: (key: string) => void;
  focus: (value: T) => void;
  noteScroll: () => void;
  setVisible: (visible: boolean) => void;
  setInteractive: (interactive: boolean) => void;
  setResetKey: (resetKey: unknown) => void;
  getSelected: () => T | undefined;
  isScrolling: () => boolean;
  hasPendingHover: () => boolean;
  dispose: () => void;
}>;

/** Controls debounced hover, keyboard focus, sticky retention, scroll suppression,
 *  and off-screen pause without strobing or losing the settled title when leaving to hero chrome. */
export function createHeroSelectionController<T>({
  getKey,
  onChange,
  hoverDebounceMs = HERO_HOVER_DEBOUNCE_MS,
  scrollCooldownMs = HERO_SCROLL_COOLDOWN_MS,
  visible: initialVisible = true,
  interactive: initialInteractive = true,
  resetKey: initialResetKey,
  timer = defaultTimer,
}: HeroSelectionControllerOptions<T>): HeroSelectionController<T> {
  let selected: T | undefined;
  let pending: {value: T; key: string; token: unknown} | undefined;
  let scrollToken: unknown;
  let scrolling = false;
  let visible = initialVisible;
  let interactive = initialInteractive;
  let resetKey = initialResetKey;
  let disposed = false;

  const cancelPending = () => {
    if (!pending) return;
    timer.cancel(pending.token);
    pending = undefined;
  };

  const cancelScroll = () => {
    if (scrollToken !== undefined) {
      timer.cancel(scrollToken);
      scrollToken = undefined;
    }
    scrolling = false;
  };

  const commit = (value: T | undefined) => {
    const prevKey = selected !== undefined ? getKey(selected) : undefined;
    const nextKey = value !== undefined ? getKey(value) : undefined;
    if (prevKey === nextKey && Object.is(selected, value)) return;
    selected = value;
    if (!disposed) onChange(selected);
  };

  return {
    hoverEnter(value: T) {
      if (disposed || !interactive || !visible || scrolling) return;
      const key = getKey(value);
      if (selected !== undefined && getKey(selected) === key) {
        cancelPending();
        return;
      }
      if (pending?.key === key) {
        pending.value = value;
        return;
      }
      cancelPending();
      const entry = {
        value,
        key,
        token: undefined as unknown,
      };
      entry.token = timer.schedule(() => {
        if (disposed || pending !== entry) return;
        pending = undefined;
        if (!interactive || !visible || scrolling) return;
        commit(entry.value);
      }, hoverDebounceMs);
      pending = entry;
    },

    hoverLeave(key: string) {
      // Only cancel an unsettled hover; settled selection stays sticky so the user can move up to hero buttons/nav.
      if (pending?.key === key) cancelPending();
    },

    focus(value: T) {
      if (disposed || !interactive || !visible) return;
      cancelPending();
      commit(value);
    },

    noteScroll() {
      if (disposed) return;
      cancelPending();
      if (scrollToken !== undefined) timer.cancel(scrollToken);
      scrolling = true;
      scrollToken = timer.schedule(() => {
        scrollToken = undefined;
        scrolling = false;
      }, scrollCooldownMs);
    },

    setVisible(nextVisible: boolean) {
      if (visible === nextVisible) return;
      visible = nextVisible;
      if (!visible) cancelPending();
    },

    setInteractive(nextInteractive: boolean) {
      if (interactive === nextInteractive) return;
      interactive = nextInteractive;
      if (!interactive) {
        cancelPending();
        if (selected !== undefined) commit(undefined);
      }
    },

    setResetKey(nextResetKey: unknown) {
      if (Object.is(resetKey, nextResetKey)) return;
      resetKey = nextResetKey;
      cancelPending();
      cancelScroll();
      if (selected !== undefined) commit(undefined);
    },

    getSelected: () => selected,
    isScrolling: () => scrolling,
    hasPendingHover: () => pending !== undefined,

    dispose() {
      disposed = true;
      cancelPending();
      cancelScroll();
    },
  };
}

export type BackdropLayer<T extends Readonly<{id: string}>> = Readonly<{
  entry: T;
  generation: number;
}>;

export type BackdropStageState<T extends Readonly<{id: string}>> = Readonly<{
  /** At most two mounted layers in paint order: [base, incoming/revealed]. */
  layers: readonly BackdropLayer<T>[];
  shownGeneration: number | undefined;
  pendingGeneration: number | undefined;
  retiringGeneration: number | undefined;
  nextGeneration: number;
}>;

export type BackdropLayerRole = 'base' | 'incoming' | 'revealed';

export function createInitialBackdropStage<T extends Readonly<{id: string}>>(): BackdropStageState<T> {
  return {
    layers: [],
    shownGeneration: undefined,
    pendingGeneration: undefined,
    retiringGeneration: undefined,
    nextGeneration: 0,
  };
}

/** Stages a new target entry for the 2-layer decoded backdrop crossfade:
 *  - Initial mount promotes immediately (never a blank first frame).
 *  - Subsequent target changes mount the incoming layer at opacity 0 above the outgoing shown layer
 *    until decoded (`promoteBackdropLayer`), keeping at most 2 mounted layers at all times.
 *  - Same-id updates refresh entry metadata in place without re-crossfading. */
export function stageBackdropEntry<T extends Readonly<{id: string}>>(
  state: BackdropStageState<T>,
  entry: T | undefined,
): BackdropStageState<T> {
  if (!entry) {
    if (!state.layers.length && state.shownGeneration === undefined && state.pendingGeneration === undefined) return state;
    return {
      layers: [],
      shownGeneration: undefined,
      pendingGeneration: undefined,
      retiringGeneration: undefined,
      nextGeneration: state.nextGeneration,
    };
  }

  const shown = state.layers.find(layer => layer.generation === state.shownGeneration);
  const pending = state.layers.find(layer => layer.generation === state.pendingGeneration);

  // Initial mount (or empty stage): promote immediately so frame 1 is never blank.
  if (!shown) {
    const generation = state.nextGeneration + 1;
    return {
      layers: [{entry, generation}],
      shownGeneration: generation,
      pendingGeneration: undefined,
      retiringGeneration: undefined,
      nextGeneration: generation,
    };
  }

  // Same entry as currently pending: refresh entry object in place, keep decoding.
  if (pending && pending.entry.id === entry.id) {
    if (pending.entry === entry) return state;
    return {
      ...state,
      layers: state.layers.map(layer => layer.generation === pending.generation ? {...layer, entry} : layer),
    };
  }

  // Same entry as currently shown: cancel any unrelated pending layer and refresh in place.
  if (shown.entry.id === entry.id) {
    if (!pending && shown.entry === entry) return state;
    const retiring = state.retiringGeneration !== undefined
      ? state.layers.find(layer => layer.generation === state.retiringGeneration)
      : undefined;
    const updatedShown = shown.entry === entry ? shown : {...shown, entry};
    return {
      ...state,
      layers: retiring ? [retiring, updatedShown] : [updatedShown],
      pendingGeneration: undefined,
    };
  }

  // New entry: keep current shown layer at base (opacity 1) and mount incoming layer on top (opacity 0).
  const generation = state.nextGeneration + 1;
  const incoming: BackdropLayer<T> = {entry, generation};
  return {
    layers: [shown, incoming],
    shownGeneration: shown.generation,
    pendingGeneration: generation,
    retiringGeneration: undefined,
    nextGeneration: generation,
  };
}

/** Promotes a decoded pending layer to active (`revealed`, opacity 0 -> 1) while keeping
 *  the outgoing shown layer at `base` (opacity 1) underneath until the fade finishes. */
export function promoteBackdropLayer<T extends Readonly<{id: string}>>(
  state: BackdropStageState<T>,
  generation: number,
): BackdropStageState<T> {
  if (state.pendingGeneration !== generation) return state;
  const incoming = state.layers.find(layer => layer.generation === generation);
  if (!incoming) return state;
  const previousShown = state.layers.find(layer => layer.generation === state.shownGeneration && layer.generation !== generation);
  return {
    ...state,
    layers: previousShown ? [previousShown, incoming] : [incoming],
    shownGeneration: generation,
    pendingGeneration: undefined,
    retiringGeneration: previousShown?.generation,
  };
}

/** Retires the outgoing base layer once the incoming layer's crossfade reaches opacity 1. */
export function retireBackdropLayer<T extends Readonly<{id: string}>>(
  state: BackdropStageState<T>,
  generation: number,
): BackdropStageState<T> {
  if (state.retiringGeneration !== generation || state.shownGeneration === generation || state.pendingGeneration === generation) {
    return state;
  }
  return {
    ...state,
    layers: state.layers.filter(layer => layer.generation !== generation),
    retiringGeneration: undefined,
  };
}

export function backdropLayerRole<T extends Readonly<{id: string}>>(
  state: BackdropStageState<T>,
  layer: BackdropLayer<T>,
): BackdropLayerRole {
  if (layer.generation === state.pendingGeneration) return 'incoming';
  if (layer.generation === state.shownGeneration && state.retiringGeneration !== undefined) return 'revealed';
  return 'base';
}
