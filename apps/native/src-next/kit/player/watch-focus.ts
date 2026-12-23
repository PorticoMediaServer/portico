/** When an ask that did not land is made again. A region that is opening, or a surface that is only now allowed to take
 * focus, refuses a request until its own commit reaches the native side, and Android TV and Vega report nothing when they
 * refuse one: without another ask the remote would be left with nothing focused, and every key would go nowhere. */
export const WATCH_FOCUS_RETRY_MS = [60, 140, 300, 600] as const;

/**
 * Ask for focus a frame from now, then check that it arrived and ask again until it has.
 * - `ask` sends the native request. It is told whether it is the last one.
 * - `landed` says focus is exactly where it was asked to go. A native guide that opens may first pick a control of its
 *   own, so "somewhere in the same area" is not an arrival.
 * - `watch` reports every focus change. Once focus has arrived the ask is over for good: the person may have moved on
 *   before the next check, and is never pulled back.
 * - `live` says the ask is still wanted: the controls have not changed again, the panel is still open.
 * Returns the cancel.
 */
export function settleWatchFocus({ask, landed, live, watch}: Readonly<{ask: (last: boolean) => void; landed: () => boolean; live: () => boolean;
  watch?: (listener: () => void) => () => void}>): () => void {
  let stopped = false, step = 0, frame: number | undefined, timer: ReturnType<typeof setTimeout> | undefined, unwatch: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
    unwatch?.(); unwatch = undefined;
  };
  const attempt = () => {
    if (stopped) return;
    if (!live() || step > 0 && landed()) {stop(); return;}
    const wait = WATCH_FOCUS_RETRY_MS[step++];
    ask(wait === undefined);
    if (stopped) return;
    if (wait === undefined) {stop(); return;}
    timer = setTimeout(attempt, wait);
    (timer as {unref?: () => void}).unref?.();
  };
  unwatch = watch?.(() => {if (!stopped && step > 0 && landed()) stop();});
  if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(attempt);
  else attempt();
  return stop;
}
