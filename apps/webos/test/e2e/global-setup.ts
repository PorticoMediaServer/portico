/**
 * What the browser tests run against: the LG build (`dist/`, built first when absent), a real
 * Portico server on a seeded data folder, and one local address that serves both, as a set reaches
 * its server. The server and page helpers are the TV-web core's own (`apps/tv-web/test/e2e`), so
 * every family is tested against the same server.
 *
 * - `PORTICO_SERVER_BIN`, `PORTICO_SEED_BIN`: the server and seeding tool. When unset they are
 *   built from `server/` with Go.
 * - `WEBOS_SCRATCH`: where the server's data folder goes (default `test/.scratch`).
 */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startPorticoServer} from '../../../tv-web/test/e2e/portico-server.mjs';
import {startStaticServer} from '../../../tv-web/test/e2e/static-server.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.resolve(app, '../..');

function serverTools(scratch: string): {serverBin: string; seedBin: string} {
  const given = {serverBin: process.env.PORTICO_SERVER_BIN, seedBin: process.env.PORTICO_SEED_BIN};
  if (given.serverBin && given.seedBin) return {serverBin: given.serverBin, seedBin: given.seedBin};
  const bin = path.join(scratch, 'bin');
  mkdirSync(bin, {recursive: true});
  execFileSync('go', ['build', '-o', bin + path.sep, './cmd/portico-server', './cmd/portico-seed'], {cwd: path.join(repo, 'server'), stdio: 'inherit'});
  return {serverBin: path.join(bin, 'portico-server'), seedBin: path.join(bin, 'portico-seed')};
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const dist = path.join(app, 'dist');
  if (!existsSync(path.join(dist, 'index.html'))) execFileSync('npm', ['run', 'build'], {cwd: app, stdio: 'inherit'});
  const scratch = path.resolve(process.env.WEBOS_SCRATCH ?? path.join(app, 'test/.scratch'));
  const portico = await startPorticoServer({...serverTools(scratch), scratch, log: console.log});
  let page: Awaited<ReturnType<typeof startStaticServer>>;
  try {
    page = await startStaticServer({dist, api: portico.origin});
  } catch (error) {
    await portico.stop();
    throw error;
  }
  Object.assign(process.env, {WEBOS_ORIGIN: page.origin, WEBOS_USERNAME: portico.username, WEBOS_PASSWORD: portico.password});
  return async () => {
    await page.stop();
    await portico.stop();
  };
}
