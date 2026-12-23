/**
 * What the shared sources use that television engines from Chromium 79 lack, beyond the language
 * and library features the build's core-js polyfills add (`vite/config.ts`). Each one is added only
 * where it is missing, and none can stop the app from starting.
 */
import '../../../vega/src/shims/request-ids';

type AbortSignalStatics = typeof AbortSignal & {
  timeout?: (ms: number) => AbortSignal;
  any?: (signals: Iterable<AbortSignal>) => AbortSignal;
};
const Signal = globalThis.AbortSignal as AbortSignalStatics | undefined;

const reason = (name: string, message: string): unknown => {
  try { return new DOMException(message, name); } catch { return Object.assign(new Error(message), {name}); }
};

try {
  if (Signal && typeof Signal.timeout !== 'function') {
    Signal.timeout = (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(reason('TimeoutError', 'The operation timed out.')), ms);
      return controller.signal;
    };
  }
  if (Signal && typeof Signal.any !== 'function') {
    Signal.any = (signals: Iterable<AbortSignal>) => {
      const controller = new AbortController();
      const list = [...signals];
      const settle = (signal: AbortSignal) => {
        controller.abort((signal as AbortSignal & {reason?: unknown}).reason);
        for (const other of list) other.removeEventListener('abort', onAbort);
      };
      function onAbort(this: AbortSignal) { settle(this); }
      for (const signal of list) {
        if (signal.aborted) { settle(signal); break; }
        signal.addEventListener('abort', onAbort);
      }
      return controller.signal;
    };
  }
} catch {
  // A request that would have used these still runs; it only lacks its time limit.
}
