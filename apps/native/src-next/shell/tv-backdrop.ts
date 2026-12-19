import {createContext, useContext, useLayoutEffect} from 'react';

export type TVBackdropLayer = 'home' | 'base' | 'route';

export type TVBackdropSpec = Readonly<{
  artPath?: string;
  showBackdrops: boolean;
  topScrim?: boolean;
  dimmed?: boolean;
  visible: boolean;
}>;

export type TVBackdropStore = Readonly<{
  publish: (layer: TVBackdropLayer, spec: TVBackdropSpec) => void;
  clear: (layer: TVBackdropLayer) => void;
  getSnapshot: () => TVBackdropSpec | undefined;
  hasLayer: (layer: TVBackdropLayer) => boolean;
  subscribe: (listener: () => void) => () => void;
}>;

function sameSpec(a: TVBackdropSpec | undefined, b: TVBackdropSpec | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.artPath === b.artPath
    && a.showBackdrops === b.showBackdrops
    && Boolean(a.topScrim) === Boolean(b.topScrim)
    && Boolean(a.dimmed) === Boolean(b.dimmed)
    && a.visible === b.visible;
}

/** Stack-aware persistent TV backdrop store (`route` > `base` > `home`).
 *  Preserves referential identity when the resolved spec is unchanged so Home/Library → Detail
 *  transitions with matching `artPath` never unmount, re-decode, or re-animate the backdrop. */
export function createTVBackdropStore(): TVBackdropStore {
  const layers = new Map<TVBackdropLayer, TVBackdropSpec>();
  const listeners = new Set<() => void>();
  let snapshot: TVBackdropSpec | undefined;

  const normalize = (spec: TVBackdropSpec): TVBackdropSpec => Object.freeze({
    artPath: spec.artPath,
    showBackdrops: spec.showBackdrops,
    topScrim: Boolean(spec.topScrim),
    dimmed: Boolean(spec.dimmed),
    visible: spec.visible,
  });
  const resolve = (): TVBackdropSpec | undefined => layers.get('route') ?? layers.get('base') ?? layers.get('home');
  const notify = () => {
    const next = resolve();
    if (!sameSpec(snapshot, next)) snapshot = next ? normalize(next) : undefined;
    for (const listener of [...listeners]) listener();
  };

  return {
    publish(layer, spec) {
      const current = layers.get(layer);
      const normalized = normalize(spec);
      if (sameSpec(current, normalized)) return;
      layers.set(layer, normalized);
      notify();
    },
    clear(layer) {
      if (!layers.delete(layer)) return;
      notify();
    },
    getSnapshot() {
      return snapshot;
    },
    hasLayer(layer) {
      return layers.has(layer);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {listeners.delete(listener);};
    },
  };
}

export const TVBackdropStageContext = createContext<TVBackdropStore | null>(null);

/** True only inside `TVShell`'s route layer while an artwork-bearing TV route owns the persistent
 *  shell backdrop stage, allowing the route container's empty `<Layer pointerEvents="none"/>` to
 *  stay transparent so the shared backdrop stage shines through with 0 ms continuity. */
export const TVRouteBackdropTransparentContext = createContext<boolean>(false);

/** Publishes a TV screen's backdrop spec to the persistent shell `<TVBackdropStage>`.
 *  Returns `true` when hosted inside `TVShell` (caller skips its local backdrop), or `false`
 *  when rendered standalone (e.g. isolated unit tests). */
export function useTVBackdropStage(layer: TVBackdropLayer, spec: TVBackdropSpec | undefined): boolean {
  const store = useContext(TVBackdropStageContext);
  const active = spec !== undefined;
  const artPath = spec?.artPath;
  const showBackdrops = spec?.showBackdrops ?? false;
  const topScrim = spec?.topScrim ?? false;
  const dimmed = spec?.dimmed ?? false;
  const visible = spec?.visible ?? false;
  useLayoutEffect(() => {
    if (!store) return;
    if (!active) {
      store.clear(layer);
      return;
    }
    store.publish(layer, {artPath, showBackdrops, topScrim, dimmed, visible});
  }, [active, artPath, dimmed, layer, showBackdrops, store, topScrim, visible]);
  useLayoutEffect(() => {
    if (!store) return;
    return () => store.clear(layer);
  }, [layer, store]);
  return store !== null;
}
