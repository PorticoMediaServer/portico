import {useCallback, useLayoutEffect, useRef, useSyncExternalStore} from 'react';
import {useOptionalFocusRegistry} from './FocusRegion';
import {createStableFocusOrder} from './stable-order';
const noSubscribe = () => () => {};

/** Includes a live overlay's original-return lease until actual paint removal. */
export function useStableFocusOrder<T>(getKey: (item: T) => string, input: Readonly<{regionId?: string; scope: unknown;
  items: readonly T[]; allItems: readonly T[]; memberIds: ReadonlySet<string>}>) {
  const registry = useOptionalFocusRegistry(), {regionId} = input;
  // Only this region gaining or losing focus changes the order; a move elsewhere on the page must not draw the list again.
  const subscribe = useCallback((listener: () => void) => regionId && registry ? registry.subscribeRegion(regionId, listener) : noSubscribe(), [regionId, registry]);
  const holds = useCallback(() => !!regionId && !!registry?.isRegionActive(regionId), [regionId, registry]);
  const held = useSyncExternalStore(subscribe, holds, holds);
  const owner = useRef<ReturnType<typeof createStableFocusOrder<T>> | undefined>(undefined);
  if (!owner.current) owner.current = createStableFocusOrder(getKey);
  const items = owner.current.project({...input, held}), scope = input.scope;
  useLayoutEffect(() => {owner.current!.commit(scope, items);}, [scope, items]);
  return items;
}
