type Clock = {now: () => number; set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void};
type Slot = {order: number; sequence: number; bypassed: boolean; ready?: () => void};

/** Maximum time already-decoded successors wait behind a slow head-of-line entry (mirrors web `visual-admission.ts`). */
export const ADMISSION_HOLD_MS = 80;

/** Non-blocking visual admission for visible, uncached artwork consumers.
 *  Drains each contiguous decoded frontier in reading order immediately (`0 ms`, zero 40 ms/card dribble),
 *  and bypasses slow head-of-line predecessors after `holdMs` so decoded cards never stall behind card #0. */
export function createArtworkArrivals(clock: Clock, holdMs = ADMISSION_HOLD_MS) {
  const slots = new Map<object, Slot>();
  let sequence = 0, timer: unknown, flushing = false;
  const clearTimer = () => {
    if (timer !== undefined) {
      clock.clear(timer);
      timer = undefined;
    }
  };
  const ordered = () => [...slots.entries()].sort((a, b) => a[1].order - b[1].order || a[1].sequence - b[1].sequence);
  const syncTimer = () => {
    const entries = ordered();
    const hasBlockedReady = entries.some(([, slot]) => Boolean(slot.ready));
    if (!hasBlockedReady) {clearTimer(); return;}
    if (timer !== undefined) return;
    timer = clock.set(() => {
      timer = undefined;
      for (const slot of slots.values()) if (!slot.ready) slot.bypassed = true;
      pump();
    }, Math.max(0, holdMs));
  };
  const pump = () => {
    if (flushing) return;
    flushing = true;
    try {
      for (;;) {
        const entries = ordered();
        let next: [object, Slot] | undefined;
        for (const entry of entries) {
          if (entry[1].ready) {next = entry; break;}
          if (!entry[1].bypassed) break;
        }
        if (!next) break;
        const [key, slot] = next;
        const run = slot.ready!;
        slots.delete(key);
        try {run();} catch { /* one failed reveal never strands the ready frontier */ }
      }
    } finally {
      flushing = false;
      if (!slots.size) clearTimer();
      else syncTimer();
    }
  };
  return {
    register(order: number) {
      const key = {}, slot: Slot = {order, sequence: sequence++, bypassed: false};
      slots.set(key, slot);
      return {
        ready(run: () => void) {if (slots.has(key) && !slot.ready) {slot.ready = run; pump();}},
        move(next: number) {if (slots.has(key) && slot.order !== next) {slot.order = next; pump();}},
        retire() {
          if (!slots.delete(key)) return;
          if (!slots.size) clearTimer();
          else pump();
        },
      };
    },
  };
}

const clock: Clock = {now: Date.now, set: (run, ms) => setTimeout(run, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)};
let current = createArtworkArrivals(clock);
/** Retained outgoing pages finish their own arrivals, never holding up a new page. */
export function beginArtworkArrivalScreen() {current = createArtworkArrivals(clock);}
export function artworkArrivalScreen() {return current;}
