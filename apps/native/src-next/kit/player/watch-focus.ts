/** When an ask that did not land is made again. A region that is opening, or a surface that is only now allowed to take
 * focus, refuses a request until its own commit reaches the native side, and Android TV and Vega report nothing when they
 * refuse one: without another ask the remote would be left with nothing focused, and every key would go nowhere. */
export const WATCH_FOCUS_RETRY_MS = [60, 140, 300, 600] as const;

/**
 * Ask for focus a frame from now, then check that it arrived and ask again until it has.
 * - `ask` sends the native request.
 * - `landed` says focus is where it was asked to go (or that the person has moved it on since).
 * - `live` says the ask is still wanted: the controls have not changed again, the panel is still open.
 * Returns the cancel.
 */
export function settleWatchFocus({ask, landed, live}: Readonly<{ask: () => void; landed: () => boolean; live: () => boolean}>): () => void {
  let stopped = false, step = 0, frame: number | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = () => {
    if (stopped || !live() || step > 0 && landed()) return;
    ask();
    const wait = WATCH_FOCUS_RETRY_MS[step++];
    if (wait === undefined) return;
    timer = setTimeout(attempt, wait);
    (timer as {unref?: () => void}).unref?.();
  };
  if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(attempt);
  else attempt();
  return () => {
    stopped = true;
    if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
  };
}
