/**
 * React Native's `AppState` for a television browser. The foreground signal is the platform
 * adapter's own when it has one (`subscribeLifecycle`: a platform event that is more reliable than
 * page visibility on that set), else the page's visibility. `memoryWarning` is the adapter's low
 * memory signal (`subscribeMemoryWarning`), on which the shared shell drops its artwork caches.
 */
import {platform} from '../platform/active';
import type {TvWebLifecycleState} from '../platform/adapter';

type Listener = (state: TvWebLifecycleState) => void;
type Subscription = {remove(): void};

const changeListeners = new Set<Listener>();
const memoryListeners = new Set<() => void>();
const visible = (): TvWebLifecycleState => (typeof document === 'undefined' || document.visibilityState !== 'hidden' ? 'active' : 'background');
let state: TvWebLifecycleState = visible();

function set(next: TvWebLifecycleState): void {
  if (next === state) return;
  state = next;
  for (const listener of [...changeListeners]) {
    try { listener(next); } catch (error) { queueMicrotask(() => { throw error; }); }
  }
}

let started = false;
/** Starts following the platform's signals. Once, at boot. */
export function startAppState(): void {
  if (started) return;
  started = true;
  const fromPlatform = platform.subscribeLifecycle?.(set);
  if (!fromPlatform && typeof document !== 'undefined') document.addEventListener('visibilitychange', () => set(visible()));
  platform.subscribeMemoryWarning?.(() => {
    for (const listener of [...memoryListeners]) {
      try { listener(); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  });
}

export const AppState = {
  isAvailable: true,
  get currentState(): TvWebLifecycleState { return state; },
  addEventListener(type: string, listener: (state: TvWebLifecycleState) => void): Subscription {
    if (type === 'change') {
      changeListeners.add(listener);
      return {remove: () => { changeListeners.delete(listener); }};
    }
    if (type === 'memoryWarning') {
      const warned = () => listener(state);
      memoryListeners.add(warned);
      return {remove: () => { memoryListeners.delete(warned); }};
    }
    return {remove() {}};
  },
};
