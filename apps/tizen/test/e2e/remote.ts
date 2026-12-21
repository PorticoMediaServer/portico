/**
 * A Samsung remote for the browser tests: keys only, the way a viewer drives the app, and what has
 * focus read back after each one. Samsung's own codes (Back 10009, Exit 10182, the on-screen
 * keyboard's Done 65376) go through the browser's input pipeline with that code, as a set delivers
 * them; the arrows and OK are the keyboard's codes on a Samsung remote too.
 *
 * These follow the shared core's helpers (`apps/tv-web/test/e2e/remote.ts`), which cannot be
 * imported from here: they load the core's own copy of Playwright, and a test run takes one.
 */
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {expect, type CDPSession, type Page} from '@playwright/test';

export const screenshots = process.env.TIZEN_SCREENSHOTS ?? '/tmp/tizen-screenshots';

export const KEY = Object.freeze({back: 10009, exit: 10182, imeDone: 65376});

export type Focus = Readonly<{id: string; tag: string; text: string}>;

/** What has focus: its test ID with the session's address prefix removed, and its visible text. */
export function focus(page: Page): Promise<Focus> {
  return page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    const raw = decodeURIComponent(element?.getAttribute('data-testid') ?? '');
    const opened = raw.indexOf('"opened"]');
    return {
      id: opened >= 0 ? raw.slice(opened + 10) : raw,
      tag: element?.tagName ?? '',
      text: (element?.innerText ?? '').replace(/\s+/g, ' ').trim(),
    };
  });
}

/** Presses a key by the code a Samsung set sends for it. */
export async function pressCode(cdp: CDPSession, code: number): Promise<void> {
  for (const type of ['rawKeyDown', 'keyUp'] as const) {
    await cdp.send('Input.dispatchKeyEvent', {type, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, key: 'Unidentified', code: ''});
  }
}

type Expected = RegExp | ((focused: Focus) => boolean);

async function waitFor(page: Page, what: string, expected?: Expected): Promise<Focus> {
  if (!expected) {
    await page.waitForTimeout(350);
    return focus(page);
  }
  const matches = (focused: Focus) => (typeof expected === 'function' ? expected(focused) : expected.test(focused.id));
  await expect.poll(async () => matches(await focus(page)), {message: `focus after ${what}`, timeout: 15_000}).toBe(true);
  return focus(page);
}

/** Presses a key a Samsung remote shares with a keyboard (the arrows, OK) and waits until focus matches `expected`. */
export async function press(page: Page, key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Enter', expected?: Expected): Promise<Focus> {
  await page.keyboard.press(key);
  return waitFor(page, key, expected);
}

/** Presses one of Samsung's own keys by its code and waits until focus matches `expected`. */
export async function pressSamsung(page: Page, cdp: CDPSession, code: number, expected?: Expected): Promise<Focus> {
  await pressCode(cdp, code);
  return waitFor(page, `key ${code}`, expected);
}

/** Whether the kit's focus ring (the focus colour, at least 3 pixels wide) is drawn around the focused control. */
export function ringShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body) return false;
    const target = active.getBoundingClientRect();
    if (target.width <= 0 || target.height <= 0) return false;
    const opacity = (element: Element) => {
      let value = 1;
      for (let node: Element | null = element; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
      return value;
    };
    const nearby = [active, ...Array.from(active.querySelectorAll('*')), ...Array.from(active.parentElement?.querySelectorAll('*') ?? [])];
    return nearby.some(element => {
      const style = getComputedStyle(element);
      if (style.borderTopColor !== 'rgb(213, 239, 255)' || parseFloat(style.borderTopWidth) < 3) return false;
      const ring = element.getBoundingClientRect();
      const encloses = ring.left <= target.left + target.width * 0.1 && ring.right >= target.right - target.width * 0.1
        && ring.top <= target.top + target.height * 0.1 && ring.bottom >= target.bottom - target.height * 0.1;
      return encloses && opacity(element) > 0.5;
    });
  });
}

/** The longest fade a key press starts (the design's slow motion, 320 ms, plus its stagger), with room to spare. */
const SETTLE_MS = 600;

/** Saves the screen once the motion a key press started has settled. */
export async function screenshot(page: Page, name: string): Promise<string> {
  await page.waitForTimeout(SETTLE_MS);
  mkdirSync(screenshots, {recursive: true});
  const file = path.join(screenshots, `${name}.png`);
  await page.screenshot({path: file});
  return file;
}
