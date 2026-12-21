// Node test loader for the TV browser core's own modules. The core is bundled by Vite, so its
// relative imports omit extensions and `@portico/design` is an alias (`vite/config.ts`); both are
// resolved here the same way, and the code under test runs unmodified.
import {fileURLToPath, pathToFileURL} from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const aliases = {
  '@portico/design': pathToFileURL(path.join(here, '../../../packages/design/src/index.ts')).href,
};
const candidates = ['.ts', '.tsx', '/index.ts', '.mjs', '.js'];

export async function resolve(specifier, context, next) {
  if (aliases[specifier]) return next(aliases[specifier], context);
  try {
    return await next(specifier, context);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error;
    for (const suffix of candidates) {
      try {
        return await next(specifier + suffix, context);
      } catch (retry) {
        if (retry?.code !== 'ERR_MODULE_NOT_FOUND') throw retry;
      }
    }
    throw error;
  }
}
