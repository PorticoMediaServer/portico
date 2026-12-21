#!/usr/bin/env node
// Stages the built app as the web payload the Windows host serves (`uwp/web`, ignored by Git):
//
//   npm run build && npm run stage      (in apps/xbox)
//
// It copies `dist/` without source maps (they would only make the package larger), adds the web
// app manifest and its icons (`web/`), and links the page to them, so the same folder also works
// as a hosted web app.
import {cpSync, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(app, 'dist');
const out = path.resolve(process.argv[2] ?? path.join(app, 'packaging/uwp/web'));
if (!existsSync(path.join(dist, 'index.html'))) {
  console.error('stage-web: dist/index.html does not exist; build first (npm run build)');
  process.exit(2);
}
rmSync(out, {recursive: true, force: true});
cpSync(dist, out, {recursive: true, filter: source => !source.endsWith('.map')});
cpSync(path.join(app, 'packaging/web'), out, {recursive: true});

const index = path.join(out, 'index.html');
const page = readFileSync(index, 'utf8');
if (!page.includes('</head>')) {
  console.error('stage-web: the built page has no </head>');
  process.exit(1);
}
const links = '<link rel="manifest" href="manifest.webmanifest" /><meta name="theme-color" content="#071018" />';
writeFileSync(index, page.includes('rel="manifest"') ? page : page.replace(/\s*<\/head>/, `\n    ${links}\n  </head>`));
console.log(`stage-web: ${path.relative(process.cwd(), out) || out}`);
