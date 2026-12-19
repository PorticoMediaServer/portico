import {isStartFocusDeferred, startFocusRetryDelays, type FocusAddress, type FocusRegistry} from './registry';

export type NativeDestinationActivation = Readonly<{visible: boolean; intent: 'enter' | 'restore' | 'top'; revision: number}>;

/** A successful native host request is the receipt. Missing data or layout is
 * retried when hosts attach; restoration/content changes never move focus. */
export function createDestinationEntryFocus(registry: Pick<FocusRegistry, 'focus'> & Partial<Pick<FocusRegistry, 'attachedFocus' | 'capture' | 'child' | 'config'>>,
  options: Readonly<{reask?: boolean}> = {}) {
  let completed: string | undefined, loop = 0, asking: string | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  /** Ends any re-ask still running (the page was covered, left or unmounted). One that had not landed is not done:
   * if the same page is shown again it asks again. */
  const stop = () => {loop++; clearTimers(); if (asking !== undefined && completed === asking) completed = undefined; asking = undefined;};
  const request = (activation: NativeDestinationActivation, address: FocusAddress | undefined): boolean => {
    if (!activation.visible) {stop(); return false;}
    const ticket = JSON.stringify([activation.revision, activation.intent]);
    if (completed === ticket) return false;
    if (activation.intent === 'restore') {completed = ticket; return false;}
    if (!address) return false;
    const readFocus = () => registry.attachedFocus ? registry.attachedFocus() : registry.capture?.();
    const before = readFocus();
    const capture = registry.capture;
    const at = (value: ReturnType<NonNullable<typeof capture>>) => value?.regionId === before?.regionId && value?.childId === before?.childId;
    // On Android TV and Vega Kepler, requesting focus in the exact commit that uncovers a CoveredLayer
    // (or swaps a loading container to a pinned-stage scroll view) can drop native focus. Defer the
    // request to the next frame after native layout/props settle, with bounded confirmation retries
    // when configured (Kepler) that stop immediately once focus lands on any new control.
    if (isStartFocusDeferred() && typeof requestAnimationFrame === 'function') {
      if (registry.config?.(address.regionId)?.enabled === false) return false;
      if (registry.child) {
        const host = registry.child(address);
        if (!host || (!host.requestTVFocus && !host.focus)) return false;
      }
      completed = ticket;
      const mine = ++loop; asking = ticket;
      clearTimers();
      requestAnimationFrame(() => {
        if (mine !== loop || completed !== ticket) return;
        const current = readFocus();
        if (capture && !at(current)) {asking = undefined; return;}
        registry.focus(address);
        if (options.reask === false || !capture) {asking = undefined; return;}
        const retryDelays = startFocusRetryDelays();
        requestAnimationFrame(() => {
          if (mine !== loop || completed !== ticket) return;
          const now = readFocus();
          const landed = !!now && (!at(now) || (now.regionId === address.regionId && now.childId === address.childId));
          if (landed) {asking = undefined; return;}
          registry.focus(address);
          if (!retryDelays.length) {asking = undefined; return;}
          const runStep = (index: number) => {
            if (mine !== loop || completed !== ticket || index >= retryDelays.length) {
              if (mine === loop) asking = undefined;
              return;
            }
            const timer = setTimeout(() => {
              timers.delete(timer);
              if (mine !== loop || completed !== ticket) return;
              const check = readFocus();
              const settled = !!check && (!at(check) || (check.regionId === address.regionId && check.childId === address.childId));
              if (settled) {asking = undefined; return;}
              registry.focus(address);
              runStep(index + 1);
            }, retryDelays[index]!);
            (timer as {unref?: () => void}).unref?.();
            timers.add(timer);
          };
          runStep(0);
        });
      });
      return true;
    }
    if (!registry.focus(address)) return false;
    completed = ticket;
    // Check once on the next frame while focus is still where it was; never poll across multiple frames or fight input.
    if (options.reask !== false && capture && typeof requestAnimationFrame === 'function') {
      const mine = ++loop; asking = ticket;
      requestAnimationFrame(() => {
        if (mine !== loop || completed !== ticket) return;
        asking = undefined;
        if (at(capture())) registry.focus(address);
      });
    }
    return true;
  };
  return Object.assign(request, {stop});
}
