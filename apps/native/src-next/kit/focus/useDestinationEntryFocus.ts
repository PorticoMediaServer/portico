import {useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore} from 'react';
import {useFocusRegistry} from './FocusRegion';
import type {FocusAddress} from './registry';
import {createDestinationEntryFocus, type NativeDestinationActivation} from './destination-entry';

const noopUnsubscribe = () => {};
const noopSubscribe = () => noopUnsubscribe;
const emptyEdges: readonly string[] = [];
const emptyHost = () => undefined;

export function useDestinationEntryFocus(activation: NativeDestinationActivation, address: FocusAddress | undefined, onRequested?: () => void, retainedRequest?: ReturnType<typeof createDestinationEntryFocus>) {
  const registry = useFocusRegistry();
  const ownRequest = useMemo(() => createDestinationEntryFocus(registry), [registry]);
  const request = retainedRequest ?? ownRequest;
  const regionId = address?.regionId, childId = address?.childId;
  const entityId = (address as Readonly<{entityId?: string}> | undefined)?.entityId;
  const active = activation.visible && activation.intent !== 'restore' && !!regionId && !!childId;
  const subscribe = useCallback((listener: () => void) => {
    if (!active || !regionId) return noopUnsubscribe;
    if (typeof registry.subscribeTarget === 'function') return registry.subscribeTarget(regionId, emptyEdges, listener, childId);
    if (typeof registry.subscribeRegion === 'function') return registry.subscribeRegion(regionId, listener);
    return registry.subscribe(listener);
  }, [active, childId, regionId, registry]);
  const readTargetHost = useCallback(() => {
    if (!active || !regionId || !childId) return undefined;
    if (registry.config?.(regionId)?.enabled === false) return undefined;
    if (entityId !== undefined && typeof registry.entityAddress === 'function') {
      const resolved = registry.entityAddress(regionId, entityId);
      return resolved ? registry.child(resolved) : undefined;
    }
    return registry.child({regionId, childId});
  }, [active, childId, entityId, regionId, registry]);
  const targetHost = useSyncExternalStore(active ? subscribe : noopSubscribe, active ? readTargetHost : emptyHost, emptyHost);
  useLayoutEffect(() => {
    if (!active || !regionId || !childId || !targetHost) {
      request(activation, undefined); return;
    }
    const target = entityId !== undefined ? {regionId, childId, entityId} : {regionId, childId};
    if (request(activation, target)) onRequested?.();
  }, [activation, active, entityId, onRequested, childId, regionId, request, targetHost]);
  // A page that unmounts never goes on asking for its starting focus.
  useEffect(() => () => request.stop(), [request]);
}
