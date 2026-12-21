/**
 * What the browser tests run against: the packaged debugging build's files (`build/debug/wgt`,
 * built and packaged first when absent), whose `globalThis.porticoPlayer` lets the tests drive the
 * Tizen player directly (the release build has no such hook); a real Portico server on a seeded
 * data folder; and one local address that serves both, as a television app sees its server. The shared core's helpers start the server and the address
 * (`apps/tv-web/test/e2e`); the address and the owner's sign-in reach the tests through the
 * environment, and the returned function stops everything and removes its files.
 *
 * - `PORTICO_SERVER_BIN`, `PORTICO_SEED_BIN`: the server and seeding tool. When unset they are
 *   built from `server/` with Go.
 * - `TIZEN_SCRATCH`: where the server's data folder goes (default `test/.scratch`).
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
  const packaged = path.join(app, 'build/debug/wgt');
  if (!existsSync(path.join(packaged, 'index.html'))) {
    if (!existsSync(path.join(app, 'debug/dist/index.html'))) execFileSync('npm', ['run', 'build:debug'], {cwd: app, stdio: 'inherit'});
    execFileSync('npm', ['run', 'package:debug'], {cwd: app, stdio: 'inherit'});
  }
  const scratch = path.resolve(process.env.TIZEN_SCRATCH ?? path.join(app, 'test/.scratch'));
  const portico = await startPorticoServer({...serverTools(scratch), scratch, log: console.log});
  let page: Awaited<ReturnType<typeof startStaticServer>>;
  try {
    page = await startStaticServer({dist: packaged, api: portico.origin});
  } catch (error) {
    await portico.stop();
    throw error;
  }
  Object.assign(process.env, {TIZEN_ORIGIN: page.origin, TIZEN_USERNAME: portico.username, TIZEN_PASSWORD: portico.password});
  return async () => {
    await page.stop();
    await portico.stop();
  };
}
