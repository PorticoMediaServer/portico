/**
 * What the Xbox browser tests run against: the staged web payload (`packaging/uwp/web`, built and
 * staged first when absent), which the tests serve at the packaged app's own origin as its host
 * does, and a real Portico server on a seeded data folder (the TV-web core's
 * `portico-server.mjs`) at its own address. The app signs in to that address, so every API call
 * crosses origins exactly as it does on a console. The server's address and the owner's sign-in
 * reach the tests through the environment; the returned function stops the server and removes
 * its files.
 *
 * - `PORTICO_SERVER_BIN`, `PORTICO_SEED_BIN`: the server and seeding tool. When unset they are
 *   built from `server/` with Go.
 * - `XBOX_SCRATCH`: where the server's data folder goes (default `test/.scratch`).
 */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startPorticoServer} from '../../../tv-web/test/e2e/portico-server.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.resolve(app, '../..');
export const staged = path.join(app, 'packaging/uwp/web');

function serverTools(scratch: string): {serverBin: string; seedBin: string} {
  const given = {serverBin: process.env.PORTICO_SERVER_BIN, seedBin: process.env.PORTICO_SEED_BIN};
  if (given.serverBin && given.seedBin) return {serverBin: given.serverBin, seedBin: given.seedBin};
  const bin = path.join(scratch, 'bin');
  mkdirSync(bin, {recursive: true});
  execFileSync('go', ['build', '-o', bin + path.sep, './cmd/portico-server', './cmd/portico-seed'], {cwd: path.join(repo, 'server'), stdio: 'inherit'});
  return {serverBin: path.join(bin, 'portico-server'), seedBin: path.join(bin, 'portico-seed')};
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (!existsSync(path.join(app, 'dist/index.html'))) execFileSync(process.execPath, [path.join(repo, 'apps/tv-web/scripts/build-platform.mjs'), app], {stdio: 'inherit'});
  if (!existsSync(path.join(staged, 'index.html'))) execFileSync(process.execPath, [path.join(app, 'packaging/stage-web.mjs')], {stdio: 'inherit'});
  const scratch = path.resolve(process.env.XBOX_SCRATCH ?? path.join(app, 'test/.scratch'));
  const portico = await startPorticoServer({...serverTools(scratch), scratch, log: console.log});
  Object.assign(process.env, {XBOX_SERVER: portico.origin, XBOX_USERNAME: portico.username, XBOX_PASSWORD: portico.password, XBOX_STAGED: staged});
  return () => portico.stop();
}
