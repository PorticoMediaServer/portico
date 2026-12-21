/**
 * The remote for the LG browser tests: the arrows and OK through the keyboard, LG's own key codes
 * (Back 461, the cursor's 1536 and 1537) through the browser's input pipeline with that code, as
 * the set delivers them, and what has focus read back after each key.
 */
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {expect, type CDPSession, type Page} from '@playwright/test';

export const screenshots = process.env.WEBOS_SCREENSHOTS ?? '/tmp/webos-screenshots';

export type Focus = Readonly<{id: string; tag: string; text: string}>;

/** What has focus: its test ID with the session's address prefix removed, and its visible text. */
export function focus(page: Page): Promise<Focus> {
  return page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    const raw = decodeURIComponent(element?.getAttribute('data-testid') ?? '');
    const opened = raw.indexOf('"opened"]');
    return {id: opened >= 0 ? raw.slice(opened + 10) : raw, tag: element?.tagName ?? '', text: (element?.innerText ?? '').replace(/\s+/g, ' ').trim()};
  });
}

type Expected = RegExp | ((focused: Focus) => boolean);
const matches = (expected: Expected, focused: Focus) => (typeof expected === 'function' ? expected(focused) : expected.test(focused.id));

async function settle(page: Page, after: string, expected?: Expected): Promise<Focus> {
  if (!expected) {
    await page.waitForTimeout(350);
    return focus(page);
  }
  await expect.poll(async () => matches(expected, await focus(page)), {message: `focus after ${after}`, timeout: 15_000}).toBe(true);
  return focus(page);
}

/** Presses a keyboard key and waits until focus matches `expected`. */
export async function press(page: Page, key: string, expected?: Expected): Promise<Focus> {
  await page.keyboard.press(key);
  return settle(page, key, expected);
}

/** Presses a key by the code an LG remote sends for it, and waits until focus matches `expected`. */
export async function pressCode(page: Page, cdp: CDPSession, code: number, expected?: Expected): Promise<Focus> {
  for (const type of ['rawKeyDown', 'keyUp'] as const) {
    await cdp.send('Input.dispatchKeyEvent', {type, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, key: 'Unidentified', code: ''});
  }
  return settle(page, `key code ${code}`, expected);
}

/** The longest fade a key press starts, with room to spare. */
const SETTLE_MS = 600;

/** Saves the screen once the motion a key press started has settled. */
export async function screenshot(page: Page, name: string): Promise<string> {
  await page.waitForTimeout(SETTLE_MS);
  mkdirSync(screenshots, {recursive: true});
  const file = path.join(screenshots, `${name}.png`);
  await page.screenshot({path: file});
  return file;
}
