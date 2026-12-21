/**
 * A virtual Xbox console for the browser tests: a controller behind `navigator.getGamepads()` that
 * the tests press buttons and push the stick on, the WebView2 host's bridge (its facts, and a
 * record of what the page asks of it), and the packaged app served at its own origin as the host
 * serves it. The controller is read by the app's own Gamepad API reader, exactly as a real one is:
 * nothing here sends key events.
 */
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {expect, type BrowserContext, type Page} from './playwright';
import {focus, type Focus} from '../../../tv-web/test/e2e/remote';

/** The packaged app's origin (`packaging/uwp/MainPage.xaml.cs`). */
export const APP_ORIGIN = 'http://xbox.portico.localhost';

/** Buttons by their W3C standard mapping index. */
export const Button = Object.freeze({A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, View: 8, Menu: 9, Up: 12, Down: 13, Left: 14, Right: 15});

/** The console's facts, as the host gives them before the page loads. */
export const HOST_FACTS = Object.freeze({model: 'Xbox Series X', osVersion: '10.0.26100.6584', deviceName: 'Living Room', memoryBytes: 2147483648, display: {width: 3840, height: 2160}});

type VirtualConsole = {
  connect(): void;
  set(button: number, value: number): void;
  stick(x: number, y: number): void;
  messages: unknown[];
  send(data: unknown): void;
};

/** Runs in the page before any of its scripts: the controller and the host bridge. */
function installVirtualConsole(facts: unknown): void {
  const buttons = Array.from({length: 17}, () => ({pressed: false, touched: false, value: 0}));
  const pad = {id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', index: 0, connected: false, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons};
  const snapshot = () => ({...pad, axes: [...pad.axes], buttons: pad.buttons.map(button => ({...button}))});
  Object.defineProperty(Navigator.prototype, 'getGamepads', {configurable: true, value: () => [pad.connected ? snapshot() : null, null, null, null]});
  const listeners = new Set<(event: {data: unknown}) => void>();
  const messages: unknown[] = [];
  const scope = window as unknown as {chrome?: Record<string, unknown>; porticoXboxHost?: unknown; virtualConsole?: VirtualConsole};
  scope.chrome = scope.chrome ?? {};
  scope.chrome.webview = {
    postMessage: (message: unknown) => { messages.push(message); },
    addEventListener: (_type: string, listener: (event: {data: unknown}) => void) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: (event: {data: unknown}) => void) => { listeners.delete(listener); },
  };
  scope.porticoXboxHost = Object.freeze(facts);
  scope.virtualConsole = {
    connect() {
      pad.connected = true;
      pad.timestamp = performance.now();
      const event = new Event('gamepadconnected');
      Object.defineProperty(event, 'gamepad', {value: snapshot()});
      window.dispatchEvent(event);
    },
    set(button, value) {
      buttons[button] = {pressed: value > 0.5, touched: value > 0, value};
      pad.timestamp = performance.now();
    },
    stick(x, y) {
      pad.axes[0] = x;
      pad.axes[1] = y;
      pad.timestamp = performance.now();
    },
    messages,
    send(data) { for (const listener of [...listeners]) listener({data}); },
  };
}

const types: Record<string, string> = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ttf': 'font/ttf', '.svg': 'image/svg+xml'};

/**
 * Serves the staged payload at the app's origin from the context's own request routing, as the
 * host answers its WebView's requests from the package, gives that origin the host's permission
 * to reach local servers, and installs the virtual console.
 */
export async function becomeConsole(context: BrowserContext, staged: string): Promise<void> {
  await context.addInitScript(installVirtualConsole, HOST_FACTS);
  // The page has no address of its own, so Chromium's Local Network Access asks before it calls a
  // server on this machine or the home network; the host says yes for its own page, as here.
  await context.grantPermissions(['local-network-access'], {origin: APP_ORIGIN});
  await context.route(`${APP_ORIGIN}/**`, route => {
    const url = new URL(route.request().url());
    const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.join(staged, path.normalize(relative));
    if (!file.startsWith(staged + path.sep) || !existsSync(file) || !statSync(file).isFile()) return route.fulfill({status: 404, body: ''});
    return route.fulfill({status: 200, body: readFileSync(file), headers: {'Content-Type': types[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store'}});
  });
}

/** Connects the controller. */
export const connectController = (page: Page) => page.evaluate(() => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.connect());

/** What the page has asked of the host. */
export const hostMessages = (page: Page) => page.evaluate(() => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.messages);

/** A notice from the host to the page. */
export const sendFromHost = (page: Page, data: unknown) => page.evaluate(sent => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.send(sent), data);

/** How long a tap holds a button: a few frames, well short of a long press (500 ms). */
const TAP_MS = 90;

/** Presses and releases a button, as a thumb does. */
export async function tap(page: Page, button: number, holdMs = TAP_MS): Promise<void> {
  await page.evaluate(([index]) => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.set(index!, 1), [button]);
  await page.waitForTimeout(holdMs);
  await page.evaluate(([index]) => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.set(index!, 0), [button]);
  await page.waitForTimeout(60);
}

/** Pushes the left stick to (x, y) for a moment and lets it spring back. */
export async function flick(page: Page, x: number, y: number, holdMs = TAP_MS): Promise<void> {
  await page.evaluate(([dx, dy]) => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.stick(dx!, dy!), [x, y]);
  await page.waitForTimeout(holdMs);
  await page.evaluate(() => (window as unknown as {virtualConsole: VirtualConsole}).virtualConsole.stick(0, 0));
  await page.waitForTimeout(60);
}

/** Taps a button (or runs `act`) and waits until focus matches `expected`; without it, waits briefly. */
export async function pressUntil(page: Page, act: number | (() => Promise<void>), expected?: RegExp | ((focused: Focus) => boolean)): Promise<Focus> {
  if (typeof act === 'number') await tap(page, act);
  else await act();
  if (!expected) {
    await page.waitForTimeout(350);
    return focus(page);
  }
  const matches = (focused: Focus) => (typeof expected === 'function' ? expected(focused) : expected.test(focused.id));
  await expect.poll(async () => matches(await focus(page)), {message: `focus after ${typeof act === 'number' ? `button ${act}` : 'the stick'}`, timeout: 15_000}).toBe(true);
  return focus(page);
}
