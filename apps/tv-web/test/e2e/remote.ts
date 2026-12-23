/**
 * A remote control for the browser tests: keys only, the way a viewer drives the app, and what
 * has focus read back after each one. Arrow keys, OK (Enter) and Back (Escape) go through the
 * keyboard; a television's own key codes (LG's Back 461, Samsung's 10009) go through the browser's
 * input pipeline with that code, as the set delivers them.
 */
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {expect, type CDPSession, type Page} from '@playwright/test';

export const screenshots = process.env.TV_WEB_SCREENSHOTS ?? '/tmp/tv-web-screenshots';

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

/** Presses `key` and waits until focus matches `expected` (its test ID, or a predicate). */
export async function press(page: Page, key: string, expected?: RegExp | ((focused: Focus) => boolean)): Promise<Focus> {
  await page.keyboard.press(key);
  if (!expected) {
    await page.waitForTimeout(350);
    return focus(page);
  }
  const matches = (focused: Focus) => (typeof expected === 'function' ? expected(focused) : expected.test(focused.id));
  await expect.poll(async () => matches(await focus(page)), {message: `focus after ${key}`, timeout: 15_000}).toBe(true);
  return focus(page);
}

/** Presses a key by the code a television sends for it, through the browser's own input. */
export async function pressCode(cdp: CDPSession, code: number): Promise<void> {
  for (const type of ['rawKeyDown', 'keyUp'] as const) {
    await cdp.send('Input.dispatchKeyEvent', {type, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, key: 'Unidentified', code: ''});
  }
}

/** Whether the kit's focus ring (the focus colour, at least 3 pixels wide) is drawn visibly around the focused control. */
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

/** Whether `text` is drawn fully faded in (effective opacity above 0.9) somewhere inside the focused control. */
export function focusedTextShown(page: Page, text: string): Promise<boolean> {
  return page.evaluate(wanted => {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    const opacity = (element: Element) => {
      let value = 1;
      for (let node: Element | null = element; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
      return value;
    };
    return [active, ...Array.from(active.querySelectorAll('*'))].some(element => element.childElementCount === 0 && element.textContent?.trim() === wanted && opacity(element) > 0.9);
  }, text);
}

/** The longest fade a key press starts (the design's slow motion, 320 ms, plus its stagger), with room to spare. */
const SETTLE_MS = 600;

/** Saves the screen once the motion a key press started has settled, so a capture never shows a half-finished fade. */
export async function screenshot(page: Page, name: string): Promise<string> {
  await page.waitForTimeout(SETTLE_MS);
  mkdirSync(screenshots, {recursive: true});
  const file = path.join(screenshots, `${name}.png`);
  await page.screenshot({path: file});
  return file;
}
