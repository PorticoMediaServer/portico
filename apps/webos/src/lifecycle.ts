/**
 * Foreground, background and memory on an LG webOS TV.
 *
 * - **Foreground and background.** webOS keeps an app alive in the background and reports the
 *   change through page visibility. With `handlesRelaunch` set (`appinfo.json`), launching the app
 *   again while it runs fires `webOSRelaunch` on the document instead of reloading the page; the
 *   app must then bring itself to the front (`PalmSystem.activate()`), and it is active again.
 * - **Memory.** webOS gives an app no low-memory signal; it closes the app when the set runs out.
 *   Chromium does say how full the script heap is (`performance.memory`), so the app is warned
 *   when the heap nears its limit and the shared shell drops what it can rebuild (artwork caches)
 *   before the set has to close it.
 */
import {repeat, type Scheduler} from '../../../packages/client-core/src/timer';
import type {TvWebLifecycleState} from '../../tv-web/src/platform/adapter';
import {currentHost, type WebOsHost} from './webos-host';

/** The document as these signals need it. */
export type LifecycleDocument = Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;

export function subscribeLifecycle(listener: (state: TvWebLifecycleState) => void, document: LifecycleDocument = globalThis.document, host: WebOsHost = currentHost()): () => void {
  const visibility = () => listener(document.visibilityState === 'hidden' ? 'background' : 'active');
  const relaunch = () => {
    try { host.PalmSystem?.activate?.(); } catch { /* the set brings it forward itself */ }
    listener('active');
  };
  document.addEventListener('visibilitychange', visibility);
  document.addEventListener('webOSRelaunch', relaunch);
  return () => {
    document.removeEventListener('visibilitychange', visibility);
    document.removeEventListener('webOSRelaunch', relaunch);
  };
}

export type HeapReading = Readonly<{usedJSHeapSize: number; jsHeapSizeLimit: number}>;

/** Warn above this share of the heap limit, and again only after falling below `HEAP_CLEAR`. */
export const HEAP_WARN = 0.85;
export const HEAP_CLEAR = 0.7;
export const HEAP_CHECK_MS = 15_000;

/**
 * Whether each reading should warn: once when the heap crosses `HEAP_WARN` of its limit, then not
 * again until it has fallen below `HEAP_CLEAR` (so one full heap is one warning, not one a check).
 */
export function heapWatch(): (reading: HeapReading | undefined) => boolean {
  let warned = false;
  return reading => {
    if (!reading || !(reading.jsHeapSizeLimit > 0) || !(reading.usedJSHeapSize >= 0)) return false;
    const share = reading.usedJSHeapSize / reading.jsHeapSizeLimit;
    if (warned) {
      if (share < HEAP_CLEAR) warned = false;
      return false;
    }
    warned = share >= HEAP_WARN;
    return warned;
  };
}

export type MemoryOptions = Readonly<{
  read?: () => HeapReading | undefined;
  visible?: () => boolean;
  intervalMs?: number;
  /** The clock the checks run on; tests move it by hand (`createManualScheduler`). */
  scheduler?: Scheduler;
}>;

function chromiumHeap(): HeapReading | undefined {
  const memory = (globalThis.performance as {memory?: HeapReading} | undefined)?.memory;
  return memory && typeof memory.usedJSHeapSize === 'number' ? memory : undefined;
}

/** Checks the heap while the app is in front, and warns `listener` when it nears its limit. */
export function subscribeMemoryPressure(listener: () => void, options: MemoryOptions = {}): () => void {
  const read = options.read ?? chromiumHeap;
  if (!read()) return () => {};
  const visible = options.visible ?? (() => globalThis.document?.visibilityState !== 'hidden');
  const watch = heapWatch();
  const everyMs = options.intervalMs ?? HEAP_CHECK_MS;
  // The first check waits a full interval: the app has only just started.
  const checks = repeat(async () => {
    if (visible() && watch(read())) listener();
  }, {everyMs, backoff: {baseMs: everyMs, maxMs: everyMs, jitter: 'none'}, immediate: false, ...(options.scheduler ? {scheduler: options.scheduler} : {})});
  return () => checks.stop();
}
