// A real Portico server for the TV-web browser tests, on a fresh data folder:
// - a seeded library (portico-seed: films, shows with seasons and episodes, music and books, with
//   pictures), so Home has full rows to move through, and some films part-watched, so it has
//   Continue Watching;
// - one real film made here with ffmpeg (H.264 and AAC), in a library that uses local metadata
//   only, part-watched last so it is Continue Watching's first card: a card that really plays;
// - an owner set up with the setup code from the data folder, with a password made for this run.
// The server is told to look titles, updates and title data up at a closed local port: nothing
// here reaches the internet. Everything it writes goes under `scratch` and is removed by `stop`.
import {execFileSync, spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import path from 'node:path';

const nowhere = 'http://127.0.0.1:9';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => { const {port} = probe.address(); probe.close(() => resolve(port)); });
});

/** The film the tests play: a test pattern and a tone, H.264 and AAC in MP4. */
export function makeFilm(file, seconds = 60) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', 'aac', '-ac', '2', '-movflags', '+faststart', file]);
}

export async function startPorticoServer({serverBin, seedBin, scratch, seedItems = 400, log = () => {}}) {
  mkdirSync(scratch, {recursive: true});
  const root = mkdtempSync(path.join(scratch, 'server-'));
  const data = path.join(root, 'data'), media = path.join(root, 'media', 'Portico Test Pattern (2026)');
  mkdirSync(data, {recursive: true});
  mkdirSync(media, {recursive: true});
  execFileSync(seedBin, ['-db', path.join(data, 'main.db'), '-items', String(seedItems), '-phase', 'import', '-pictures', String(seedItems)], {stdio: 'ignore'});
  makeFilm(path.join(media, 'Portico Test Pattern (2026).mp4'));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(serverBin, ['-data', data, '-listen', `127.0.0.1:${port}`], {stdio: ['ignore', 'ignore', 'pipe'],
    env: {...process.env, PORTICO_TMDB_ORIGIN: nowhere, PORTICO_UPDATES_ORIGIN: nowhere, PORTICO_TITLE_DATA_ADDRESS: nowhere}});
  let stderr = '';
  server.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  const stop = async () => {
    if (server.exitCode === null) { const gone = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await gone; }
    rmSync(root, {recursive: true, force: true});
  };
  try {
    for (let n = 0; ; n++) {
      if (await fetch(origin + '/v1/system').then(answer => answer.ok, () => false)) break;
      if (server.exitCode !== null || n > 600) throw new Error(`the server did not start: ${stderr}`);
      await sleep(100);
    }
    const call = async (method, route, body, token) => {
      const answer = await fetch(origin + route, {method, headers: {'Content-Type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {})},
        body: body === undefined ? undefined : JSON.stringify(body)});
      const text = await answer.text();
      if (!answer.ok) throw new Error(`${method} ${route}: ${answer.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : undefined;
    };
    const username = 'owner', password = randomBytes(18).toString('base64url');
    const device = {installationId: 'tvweb-check-installation-0000000001', name: 'TV-web check'};
    const setupCode = readFileSync(path.join(data, 'setup-code.txt'), 'utf8').trim();
    const owner = await call('POST', '/v1/setup/owner', {setupCode, serverName: 'Portico Check', username, password, remoteAccess: 'off', device});
    const primary = owner.profiles.find(profile => profile.isPrimary) ?? owner.profiles[0];
    const token = (await call('POST', `/v1/profiles/${primary.id}/select`, {}, owner.session.accessToken)).accessToken;
    await call('POST', '/v1/admin/libraries', {name: 'Test pattern', kind: 'movies', folders: [path.dirname(media)], metadataProvider: 'local'}, token);
    const libraries = (await call('GET', '/v1/libraries', undefined, token)).items;
    const films = libraries.find(library => library.kind === 'movies' && library.name !== 'Test pattern');
    if (films) {
      const some = (await call('GET', `/v1/items?library=${encodeURIComponent(films.id)}&limit=5`, undefined, token)).items;
      for (const [index, item] of some.entries()) await call('PUT', `/v1/items/${encodeURIComponent(item.id)}/state`, {positionMs: (index + 2) * 60_000}, token);
    }
    const testPattern = libraries.find(library => library.name === 'Test pattern');
    let filmId;
    for (let n = 0; ; n++) {
      const found = (await call('GET', `/v1/items?library=${encodeURIComponent(testPattern.id)}&limit=1`, undefined, token)).items;
      if (found.length) {
        filmId = found[0].id;
        await call('PUT', `/v1/items/${encodeURIComponent(filmId)}/state`, {positionMs: 4_000}, token);
        break;
      }
      if (n > 300) throw new Error('the test film was never scanned');
      await sleep(200);
    }
    log(`portico server ${origin}, test film ${filmId}`);
    return {origin, username, password, filmId, libraries, call, token, stop};
  } catch (error) {
    await stop();
    throw error;
  }
}
