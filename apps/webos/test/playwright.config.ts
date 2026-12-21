/**
 * The LG app's end-to-end tests: its production build (`dist/`) in headless Chromium at 1920×1080,
 * with an LG webOS 6 set's page globals (`e2e/webos-mock.ts`), driven by LG's remote codes and the
 * Magic Remote's pointer, against a real seeded Portico server (`e2e/global-setup.ts`).
 *
 *   npm run build && npm run test:browser
 *
 * `CHROME_PATH` picks the browser (default: Google Chrome when installed, else Playwright's own
 * Chromium); `WEBOS_SCREENSHOTS` where the screenshots go (default `/tmp/webos-screenshots`).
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
