/**
 * The Xbox app's end-to-end tests: the staged production build in headless Chromium at
 * 1920×1080, at the packaged app's own origin, driven by a virtual Xbox controller through the
 * Gamepad API, against a real seeded Portico server (`e2e/global-setup.ts`).
 *
 *   npm run build && npm run stage && npm run test:browser      (in apps/xbox)
 *
 * `CHROME_PATH` picks the browser (default: Google Chrome when installed, else Playwright's own
 * Chromium); `XBOX_SCREENSHOTS` where the screenshots go (default `/tmp/xbox-screenshots`).
 */
import {existsSync} from 'node:fs';
import {defineConfig} from './e2e/playwright';

const chrome = process.env.CHROME_PATH ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

export default defineConfig({
  testDir: './e2e',
  testMatch: /\.spec\.ts$/,
  globalSetup: './e2e/global-setup.ts',
  // One console, one viewer: the steps run in order on one page.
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
