/**
 * Playwright Test, from apps/tv-web's install: the copy whose command line runs these tests and
 * whose helpers (`apps/tv-web/test/e2e/remote.ts`) these tests reuse. Playwright refuses a second
 * copy in one run, and this app installs nothing of its own, so the one copy is loaded by path.
 */
import {createRequire} from 'node:module';

type PlaywrightTest = typeof import('../../../tv-web/node_modules/@playwright/test/index.js');
const playwright = createRequire(import.meta.url)('../../../tv-web/node_modules/@playwright/test/index.js') as PlaywrightTest;

export const {defineConfig, expect, test} = playwright;
export type {BrowserContext, Page} from '../../../tv-web/node_modules/@playwright/test/index.js';
