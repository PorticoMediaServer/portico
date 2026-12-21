/**
 * The Windows host that packages the app for Xbox (`packaging/uwp`), as the page sees it. The host
 * is a small UWP app around one WebView2 that serves the built app from its own package. It knows
 * what a browser cannot ask (the console model, the television's HDMI mode and HDR support, the
 * app's memory allowance) and it can do what a page cannot (close the app). Without the host (a
 * desktop browser, the tests) every function here answers "nothing" and the app runs on the
 * browser's own answers.
 *
 * The protocol, both ways, is JSON objects with a `type`:
 *
 * - Before the page loads, the host sets `window.porticoXboxHost` to the console's facts
 *   (`XboxHostFacts`). Each field is optional and checked here; one the page cannot use is dropped.
 * - The page asks with `chrome.webview.postMessage`: `{"type": "portico.exit"}` closes the app.
 * - The host tells with `PostWebMessageAsJson`: `{"type": "portico.memory-warning"}` when the app
 *   nears its memory allowance.
 */
export const HOST_FACTS_GLOBAL = 'porticoXboxHost';
export const EXIT_MESSAGE = 'portico.exit';
export const MEMORY_WARNING_MESSAGE = 'portico.memory-warning';

/** What the console says about itself, through the host. */
export type XboxHostFacts = Readonly<{
  /** "Xbox Series X", "Xbox One S". */
  model?: string;
  /** The console's OS version ("10.0.26100.6584"). */
  osVersion?: string;
  /** The console's own name, when the host can read it. */
  deviceName?: string;
  /** The app's memory allowance in bytes (not the console's total memory). */
  memoryBytes?: number;
  /** The television's current HDMI mode, and the HDR formats it accepts. */
  display?: Readonly<{width?: number; height?: number; hdr10?: boolean; hlg?: boolean; dolbyVision?: boolean}>;
}>;

type MessageListener = (event: {data: unknown}) => void;
type WebViewBridge = Readonly<{
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: MessageListener): void;
  removeEventListener(type: 'message', listener: MessageListener): void;
}>;

/** The WebView2 bridge, when the page runs inside the host. */
export function webViewBridge(scope: object = globalThis): WebViewBridge | undefined {
  const bridge = (scope as {chrome?: {webview?: Partial<WebViewBridge>}}).chrome?.webview;
  return bridge && typeof bridge.postMessage === 'function' && typeof bridge.addEventListener === 'function' && typeof bridge.removeEventListener === 'function'
    ? bridge as WebViewBridge : undefined;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined;
const count = (value: unknown, max: number): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max ? value : undefined;
const flag = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
const defined = <T extends Record<string, unknown>>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;

/** The host's facts, each checked; empty without a host or when it said nothing usable. */
export function hostFacts(scope: object = globalThis): XboxHostFacts {
  const given = (scope as Record<string, unknown>)[HOST_FACTS_GLOBAL];
  if (!given || typeof given !== 'object') return {};
  const facts = given as Record<string, unknown>;
  const shown = facts.display && typeof facts.display === 'object' ? facts.display as Record<string, unknown> : undefined;
  const display = shown ? defined({
    width: count(shown.width, 32768), height: count(shown.height, 32768),
    hdr10: flag(shown.hdr10), hlg: flag(shown.hlg), dolbyVision: flag(shown.dolbyVision),
  }) : undefined;
  return defined({
    model: text(facts.model),
    osVersion: text(facts.osVersion),
    deviceName: text(facts.deviceName),
    // At most 1 TiB: anything larger is not an answer about this app.
    memoryBytes: count(facts.memoryBytes, 2 ** 40),
    display: display && Object.keys(display).length ? display : undefined,
  });
}

/** Sends a request to the host. Answers false when there is no host to send it to. */
export function postToHost(type: string, scope: object = globalThis): boolean {
  const bridge = webViewBridge(scope);
  if (!bridge) return false;
  try {
    bridge.postMessage({type});
    return true;
  } catch {
    return false;
  }
}

/** Calls `listener` for each notice of `type` from the host. Answers a function that stops. */
export function onHostMessage(type: string, listener: () => void, scope: object = globalThis): () => void {
  const bridge = webViewBridge(scope);
  if (!bridge) return () => {};
  const received: MessageListener = event => {
    const data = event?.data;
    if (data && typeof data === 'object' && (data as {type?: unknown}).type === type) listener();
  };
  bridge.addEventListener('message', received);
  return () => bridge.removeEventListener('message', received);
}
