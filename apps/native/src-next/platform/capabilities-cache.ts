import {NativeEventEmitter, NativeModules} from 'react-native';

type CapabilitiesModule = Readonly<{
  facts?: () => Promise<unknown> | unknown;
  addListener?: (eventName: string) => void;
  removeListeners?: (count: number) => void;
}>;

export type NativeFactsOptions = Readonly<{
  /** Bypass any cached value and force a fresh native query (e.g. on foreground resume). */
  refresh?: boolean;
  /** Reject when the native module or its `facts()` method is unavailable instead of returning `null`. */
  require?: boolean;
}>;

let cachedModule: unknown;
let cachedFactsFn: unknown;
let hasValue = false;
let cachedValue: unknown;
let inFlight: Promise<unknown> | undefined;
let subscribedModule: unknown;
let subscription: {remove?: () => void} | undefined;

function resetCache(): void {
  hasValue = false;
  cachedValue = undefined;
  inFlight = undefined;
}

function syncModuleReference(mod: CapabilitiesModule | undefined, factsFn: unknown): void {
  if (mod === cachedModule && factsFn === cachedFactsFn) return;
  resetCache();
  cachedModule = mod;
  cachedFactsFn = factsFn;

  if (mod === subscribedModule) return;
  try {subscription?.remove?.();} catch { /* ignore listener cleanup errors */ }
  subscription = undefined;
  subscribedModule = mod;

  if (mod && typeof NativeEventEmitter === 'function' && typeof mod.addListener === 'function') {
    try {
      const emitter = new NativeEventEmitter(mod as never);
      subscription = emitter.addListener('portico.capabilities', () => {
        invalidateNativeFactsCache();
      });
    } catch {
      subscription = undefined;
    }
  }
}

/** Invalidates the shared `PorticoCapabilities.facts()` cache so the next read queries native again. */
export function invalidateNativeFactsCache(): void {
  resetCache();
}

/**
 * Shared JS memoization layer over `NativeModules.PorticoCapabilities.facts()`.
 * Deduplicates concurrent boot probes and caches the resolved value until the
 * native `portico.capabilities` event fires or a caller requests `{refresh: true}`.
 */
export function getCachedNativeFacts<T = unknown>(options?: NativeFactsOptions): Promise<T | null> {
  const mod = (NativeModules as {PorticoCapabilities?: CapabilitiesModule} | undefined)?.PorticoCapabilities;
  const factsFn = typeof mod?.facts === 'function' ? mod.facts : undefined;
  syncModuleReference(mod, factsFn);

  if (!mod || !factsFn) {
    if (options?.require) return Promise.reject(new TypeError('PorticoCapabilities.facts is unavailable'));
    return Promise.resolve(null);
  }

  if (!options?.refresh) {
    if (hasValue) return Promise.resolve(cachedValue as T);
    if (inFlight) return inFlight as Promise<T>;
  }

  let promise: Promise<unknown>;
  try {
    promise = Promise.resolve(factsFn.call(mod));
  } catch (error) {
    return Promise.reject(error);
  }

  const tracked = promise.then(
    value => {
      if (cachedModule === mod && cachedFactsFn === factsFn && inFlight === tracked) {
        cachedValue = value;
        hasValue = true;
        inFlight = undefined;
      }
      return value as T;
    },
    error => {
      if (inFlight === tracked) inFlight = undefined;
      throw error;
    },
  );
  inFlight = tracked;
  return tracked as Promise<T>;
}
