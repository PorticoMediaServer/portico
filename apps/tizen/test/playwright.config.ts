/**
 * The Samsung app end to end: the packaged debugging build (what its `.wgt` holds,
 * `build/debug/wgt`) in headless Chromium at 1920×1080, with the set's `tizen` and `webapis`
 * objects stood in for, driven by Samsung's key codes against a real seeded Portico server
 * (`e2e/global-setup.ts`).
 *
 *   npm run build:debug && npm run package:debug && npm run test:browser
 *
 * `CHROME_PATH` picks the browser (default: Google Chrome when installed, else Playwright's own
 * Chromium); `TIZEN_SCREENSHOTS` where the screenshots go (default `/tmp/tizen-screenshots`).
 */
import {existsSync} from 'node:fs';
import {defineConfig} from '@playwright/test';

const chrome = process.env.CHROME_PATH ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

export default defineConfig({
  testDir: './e2e',
  testMatch: /\.spec\.ts$/,
  globalSetup: './e2e/global-setup.ts',
  // One television, one viewer: the steps run in order on one page.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: {timeout: 15_000},
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    viewport: {width: 1920, height: 1080},
    ...(chrome ? {launchOptions: {executablePath: chrome}} : {}),
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
