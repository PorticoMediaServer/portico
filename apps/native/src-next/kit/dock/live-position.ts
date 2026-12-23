import {useCallback, useRef, useSyncExternalStore} from 'react';
import {playbackPosition} from './model';
import type {DockProgressSource, DockRenderOccupant} from './types';

const noSubscription = () => () => {};

/** An occupant is published for structural changes only, so its own position is where playback stood at the last
 * one. `position` follows the live source and changes at most once a second (and at once after a seek), so a whole
 * player page can read it. `now` is the exact position at the moment of a command: every relative step (skip,
 * D-pad seek, accessibility adjust) starts there, never from the last drawn second. */
export function useLivePosition(occupant: DockRenderOccupant, source: DockProgressSource | undefined): Readonly<{position: number; now: () => number}> {
  const latest = useRef({occupant, source}); latest.current = {occupant, source};
  const now = useCallback(() => latest.current.source?.getPositionSeconds() ?? playbackPosition(latest.current.occupant), []);
  const drawn = useRef<number | undefined>(undefined);
  const read = () => {
    const live = source ? source.getPositionSeconds() : playbackPosition(occupant), last = drawn.current;
    if (last === undefined || !source || live < last || Math.floor(live) !== Math.floor(last)) drawn.current = live;
    return drawn.current!;
  };
  return {position: useSyncExternalStore(source?.subscribe ?? noSubscription, read), now};
}
