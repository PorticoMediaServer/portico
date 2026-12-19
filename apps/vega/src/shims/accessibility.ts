/**
 * Safe `AccessibilityInfo` wrapper for Vega OS (New Architecture / Bridgeless).
 *
 * `@amazon-devices/react-native-kepler`'s `AccessibilityInfo.setAccessibilityFocus` calls
 * `legacySendAccessibilityEvent.kepler.js`, which dereferences
 * `UIManager.getConstants().AccessibilityEventTypes`. Under Bridgeless, `BridgelessUIManager.getConstants()`
 * returns `null`, throwing an uncaught `TypeError: Cannot read property 'AccessibilityEventTypes' of null`.
 * `AccessibilityInfo.sendAccessibilityEvent` similarly dispatches through the legacy Paper renderer path.
 *
 * Wrapping those legacy dispatchers in a `Proxy` keeps every caller safe without losing forward
 * compatibility if a future Vega SDK wires them to Fabric or a TurboModule, while passing all
 * other `AccessibilityInfo` methods through unchanged.
 */
export type AccessibilityInfoLike = {
  setAccessibilityFocus?: (reactTag: number) => void;
  sendAccessibilityEvent?: (handle: any, eventType: any) => void;
};

export function createSafeAccessibilityInfo<T extends AccessibilityInfoLike>(sdk: T): T {
  const base = (sdk ?? {}) as T;
  const setAccessibilityFocus = (reactTag: number): void => {
    try {
      base.setAccessibilityFocus?.(reactTag);
    } catch {
      // BridgelessUIManager.getConstants() returns null under Vega New Architecture.
    }
  };
  const sendAccessibilityEvent = (handle: any, eventType: any): void => {
    try {
      base.sendAccessibilityEvent?.(handle, eventType);
    } catch {
      // Legacy Paper accessibility event dispatch is unsupported under Vega New Architecture.
    }
  };

  return new Proxy(base, {
    get(target, name) {
      if (name === 'setAccessibilityFocus') return setAccessibilityFocus;
      if (name === 'sendAccessibilityEvent') return sendAccessibilityEvent;
      const value = (target as Record<string | symbol, unknown>)[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
