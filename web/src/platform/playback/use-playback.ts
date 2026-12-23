import {useCallback, useRef, useSyncExternalStore} from 'react';
import type {WebPlaybackRuntimeSnapshot} from './types';

type PlaybackSource = Readonly<{subscribe: (listener: () => void) => () => void; getSnapshot: () => WebPlaybackRuntimeSnapshot}>;
const noSubscription = () => () => {};
/** The whole snapshot, for a caller whose `equal` says which of its changes matter. */
export const wholePlayback = (snapshot: WebPlaybackRuntimeSnapshot): WebPlaybackRuntimeSnapshot => snapshot;

/**
 * The part of playback a screen draws. The runtime publishes a new snapshot several times a second while anything plays,
 * so a screen names what it reads (`select`, stable across renders) and when that has changed (`equal`), and is drawn
 * again only then. What `equal` calls the same keeps the value handed out before, so memoised children keep it too.
 */
export function usePlayback<T>(runtime: PlaybackSource | undefined, select: (snapshot: WebPlaybackRuntimeSnapshot) => T, equal: (previous: T, next: T) => boolean = Object.is): T | undefined {
  const held = useRef<Readonly<{runtime: PlaybackSource; from: WebPlaybackRuntimeSnapshot; value: T; select: typeof select}>>(undefined);
  const read = useCallback((): T | undefined => {
    if (!runtime) return undefined;
    const from = runtime.getSnapshot(), before = held.current;
    if (before?.runtime === runtime && before.select === select && before.from === from) return before.value;
    const next = select(from), value = before?.runtime === runtime && equal(before.value, next) ? before.value : next;
    held.current = {runtime, from, value, select};
    return value;
  }, [runtime, select, equal]);
  return useSyncExternalStore(runtime?.subscribe ?? noSubscription, read, read);
}

/** Every snapshot while `active` (an open player's clock and timeline), and `fallback` with no subscription otherwise. */
export function useLivePlayback(runtime: PlaybackSource | undefined, fallback: WebPlaybackRuntimeSnapshot, active: boolean): WebPlaybackRuntimeSnapshot {
  const live = active ? runtime : undefined;
  const read = useCallback(() => live ? live.getSnapshot() : fallback, [live, fallback]);
  return useSyncExternalStore(live?.subscribe ?? noSubscription, read, read);
}
