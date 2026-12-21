import path from 'node:path';
import {defineConfig} from 'vite';
import {tvWebConfig} from './vite/config.ts';

// `PORTICO_TV_PLATFORM` names a family's app folder (`scripts/build-platform.mjs` sets it): the
// build then runs with that family's adapter (`<folder>/src/platform.ts`) and is written to
// `<folder>/dist`. Without it, the generic adapter and this app's own `dist`.
const family = process.env.PORTICO_TV_PLATFORM ? path.resolve(process.env.PORTICO_TV_PLATFORM) : undefined;

export default defineConfig(({mode}) => tvWebConfig({
  mode,
  ...(family ? {adapter: path.join(family, 'src/platform.ts'), outDir: path.join(family, 'dist')} : {}),
}));
