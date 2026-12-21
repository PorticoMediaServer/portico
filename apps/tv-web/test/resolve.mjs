// Node test loader for the TV browser core's own modules. The core is bundled by Vite, so its
// relative imports omit extensions and `@portico/design` is an alias (`vite/config.ts`); both are
// resolved here the same way, and the code under test runs unmodified. Shared code outside this
// app (the Fire TV app's bridge, the shared packages) gets its packages from this app's install, as
// in the bundle, even where the repository root has an install of its own with other versions.
import {fileURLToPath, pathToFileURL} from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const aliases = {
  '@portico/design': pathToFileURL(path.join(here, '../../../packages/design/src/index.ts')).href,
};
const candidates = ['.ts', '.tsx', '/index.ts', '.mjs', '.js'];
const app = pathToFileURL(path.join(here, '../package.json')).href;
const appRoot = pathToFileURL(path.join(here, '..')).href + '/';
/** Modules with no Node build (JSX, a television SDK), by what imports them: stand-ins in `stand-ins/`. */
const standIns = {
  '@amazon-devices/react-native-w3cmedia': 'w3cmedia.ts',
  [pathToFileURL(path.join(here, '../../vega/src/debug.tsx')).href]: 'vega-debug.ts',
};
const standIn = name => ({url: pathToFileURL(path.join(here, 'stand-ins', name)).href, shortCircuit: true});
const bare = specifier => !specifier.startsWith('.') && !specifier.startsWith('/') && !/^[a-z]+:/i.test(specifier);

export async function resolve(specifier, context, next) {
  if (aliases[specifier]) return next(aliases[specifier], context);
  if (standIns[specifier]) return standIn(standIns[specifier]);
  if (bare(specifier) && context.parentURL && !context.parentURL.startsWith(appRoot)) {
    try {
      return await next(specifier, {...context, parentURL: app});
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    }
  }
  try {
    const found = await next(specifier, context);
    return standIns[found.url] ? standIn(standIns[found.url]) : found;
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error;
    for (const suffix of candidates) {
      try {
        const found = await next(specifier + suffix, context);
        return standIns[found.url] ? standIn(standIns[found.url]) : found;
      } catch (retry) {
        if (retry?.code !== 'ERR_MODULE_NOT_FOUND') throw retry;
      }
    }
    throw error;
  }
}
