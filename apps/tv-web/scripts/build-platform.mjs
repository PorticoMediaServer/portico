#!/usr/bin/env node
// Builds the shared TV screens for one television family:
//
//   node apps/tv-web/scripts/build-platform.mjs apps/webos
//
// The family's folder holds `src/platform.ts`, whose default export is its `TvWebPlatformAdapter`
// (`apps/tv-web/src/platform/adapter.ts`). The build is written to `<folder>/dist`; packaging it
// (an `.ipk`, a `.wgt`, an Xbox web app) is the family's own step.
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const folder = process.argv[2];
if (!folder) {
  console.error('usage: build-platform.mjs <family app folder>');
  process.exit(2);
}
const family = path.resolve(folder);
if (!existsSync(path.join(family, 'src/platform.ts'))) {
  console.error(`build-platform: ${path.join(family, 'src/platform.ts')} does not exist`);
  process.exit(2);
}
const vite = path.join(app, 'node_modules/vite/bin/vite.js');
const result = spawnSync(process.execPath, [vite, 'build', ...process.argv.slice(3)], {cwd: app, stdio: 'inherit', env: {...process.env, PORTICO_TV_PLATFORM: family}});
process.exit(result.status ?? 1);
