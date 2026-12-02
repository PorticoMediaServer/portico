import type {FocusAddress, FocusRegistry} from './registry';

type EntryRegistry = Pick<FocusRegistry, 'attachedFocus' | 'hasRetainedFocus' | 'entryAddress' | 'focus'>
  & Partial<Pick<FocusRegistry, 'capture'>>;
/** One explicit page-entry lifetime. Historical/detached snapshots are not current ownership.
 * Only real registered native leaves qualify; direction keys remain native-engine decisions. */
export function createInitialRegionEntry(registry: EntryRegistry, scope: string) {
  let finished = false, retryFrame: number | undefined;
  const cancelRetry = () => {
    if (retryFrame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(retryFrame);
    retryFrame = undefined;
  };
  return {
    scope,
    finish() {finished = true; cancelRetry();},
    stop() {cancelRetry();},
    request({active, primary, fallback = [], allowFallback = false, ignoreFocusRegion, canReask}: Readonly<{
      active: boolean; primary: string; fallback?: readonly string[]; allowFallback?: boolean;
      /** Focus still on a departing handoff region (e.g. the TV side rail after OK) is not this page owning focus. */
      ignoreFocusRegion?: string;
      /** Optional liveness check for the single next-frame retry when focus stayed on `ignoreFocusRegion`. */
      canReask?: () => boolean;
    }>): 'waiting' | 'owned' | 'requested' | 'finished' {
      if (finished) return 'finished';
      if (!active) return 'waiting';
      const attached = registry.attachedFocus();
      if (attached && attached.regionId !== ignoreFocusRegion) {finished = true; return 'owned';}
      // A retiring overlay still owns its original-return lease through actual exit.
      if (registry.hasRetainedFocus()) return 'waiting';
      const candidates = allowFallback ? [primary, ...fallback] : [primary];
      for (const id of candidates) {
        const address = registry.entryAddress(id);
        if (!address) continue;
        const before = ignoreFocusRegion !== undefined ? registry.capture?.() : undefined;
        if (registry.focus(address)) {
          finished = true;
          if (ignoreFocusRegion !== undefined && before?.regionId === ignoreFocusRegion && typeof requestAnimationFrame === 'function') {
            cancelRetry();
            retryFrame = requestAnimationFrame(() => {
              retryFrame = undefined;
              if (canReask && !canReask()) return;
              const now = registry.capture?.();
              if (now?.regionId === before.regionId && now.childId === before.childId) registry.focus(address);
            });
          }
          return 'requested';
        }
      }
      return 'waiting';
    },
  };
}
