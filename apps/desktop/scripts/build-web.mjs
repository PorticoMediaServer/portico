// Builds the current web app, with the desktop entry, into apps/desktop/dist, where Tauri takes it from.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {rewriteDesktopIndexHtml} from './csp-html.mjs';

const web = fileURLToPath(new URL('../../../web', import.meta.url));
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const tauriConf = JSON.parse(readFileSync(fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url)), 'utf8'));
const appVersion = process.env.VITE_APP_VERSION || tauriConf.version || '';

execFileSync(
  process.execPath,
  [
    fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)),
    'build',
    '--config',
    fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
    '--outDir',
    dist,
    '--emptyOutDir',
  ],
  {
    cwd: web,
    stdio: 'inherit',
    env: {...process.env, VITE_APP_VERSION: appVersion},
  },
);

// Only the inline <style nonce="..."> attribute becomes Tauri's nonce token; <meta name="portico-style-nonce">
// stays untouched because Tauri only rewrites script/style nonce attributes.
const page = `${dist}/index.html`;
writeFileSync(page, rewriteDesktopIndexHtml(readFileSync(page, 'utf8')));
