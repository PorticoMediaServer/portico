import {useSyncExternalStore} from 'react';

/** Fullscreen's top layer excludes body siblings of the fullscreen host. */
export function overlayPortalTarget<T>(owner: {readonly fullscreenElement: T | null; readonly body: T}): T {
  return owner.fullscreenElement ?? owner.body;
}

const fullscreenPools = new WeakMap<EventTarget, {listeners: Set<() => void>; dispatch: () => void}>();

export function subscribeOverlayPortalTarget(listener: () => void, owner: EventTarget = document): () => void {
  let pool = fullscreenPools.get(owner);
  if (!pool) {
    const listeners = new Set<() => void>();
    const dispatch = () => { for (const item of [...listeners]) item(); };
    pool = {listeners, dispatch};
    fullscreenPools.set(owner, pool);
    owner.addEventListener('fullscreenchange', dispatch);
  }
  pool.listeners.add(listener);
  return () => {
    const current = fullscreenPools.get(owner);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      owner.removeEventListener('fullscreenchange', current.dispatch);
      fullscreenPools.delete(owner);
    }
  };
}

const snapshot = () => overlayPortalTarget(document);
const serverSnapshot = () => null;

/** Shared portals follow real DOM fullscreen entry, exit and host replacement. */
export function useOverlayPortalTarget(): Element | null {
  return useSyncExternalStore(subscribeOverlayPortalTarget, snapshot, serverSnapshot);
}
