// Generates the TV-web app's open-source licence list (Settings › About › Open-source licences):
//
//   node --experimental-strip-types apps/tv-web/scripts/licences.ts           # write the inventory
//   node --experimental-strip-types apps/tv-web/scripts/licences.ts --check   # fail if it differs from a fresh run
//
// What it lists, from the real inventories:
//   * Portico itself (LICENSE, MIT).
//   * The npm packages the bundle is built from: the production packages of apps/tv-web's
//     package-lock.json. Every bare import in the shared screens resolves to this app's own
//     node_modules (vite/config.ts), so this lockfile is the bundle's whole npm inventory. Texts come
//     from node_modules (the installed version must be the locked one) and, for the patched hls.js,
//     from third_party/hls.js.
//   * The fonts and icons the shared screens carry (apps/native/licences/assets.json).
//
// Every repository file read is recorded with its SHA-256 in `inputs`, so `--check` fails when any of
// them changes without the file being generated again. Needs `npm ci` in apps/tv-web; no network.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildLicenceData, licenceFiles, lockPackages, productionPackages, serialiseLicenceData, type CollectedComponent} from '../../../packages/client-core/src/licences/inventory.ts';
import {standardLicenceText} from '../../../packages/client-core/src/licences/standard-texts.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const OUTPUT = 'apps/tv-web/src/generated/licences.json';
const PORTICO_SOURCE = 'https://github.com/PorticoMediaServer/portico';

function reader() {
  const inputs: Record<string, string> = {};
  const read = (rel: string): string => {
    const bytes = readFileSync(path.join(root, rel));
    inputs[rel] = createHash('sha256').update(bytes).digest('hex');
    return bytes.toString('utf8');
  };
  return {inputs, read};
}

/** A file in node_modules: pinned by the lockfile already. */
const readOutside = (file: string) => readFileSync(file, 'utf8');

function folderLicence(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const names = licenceFiles(readdirSync(dir));
  const main = names.filter(name => !/^NOTICE/i.test(name)).slice(0, 2);
  const extra = [...names.filter(name => /^NOTICE/i.test(name)), ...readdirSync(dir).filter(name => /^PATENTS$/i.test(name))];
  const parts = [...main, ...extra].map(name => readOutside(path.join(dir, name)).trim());
  return parts.length ? parts.join('\n\n') : undefined;
}

function npmComponents(read: (rel: string) => string): CollectedComponent[] {
  const lock = JSON.parse(read('apps/tv-web/package-lock.json'));
  const out: CollectedComponent[] = [];
  for (const entry of productionPackages(lockPackages(lock))) {
    const dir = path.join(root, 'apps/tv-web', entry.path);
    const manifest = path.join(dir, 'package.json');
    if (!existsSync(manifest)) throw new Error(`licences: ${entry.path} is not installed (run npm ci in apps/tv-web)`);
    const installed = JSON.parse(readOutside(manifest));
    if (installed.version !== entry.version) throw new Error(`licences: ${entry.path} is ${installed.version}, the lockfile says ${entry.version} (run npm ci)`);
    const vendored = entry.resolved?.startsWith('file:') && entry.name === 'hls.js';
    const own = vendored ? read('third_party/hls.js/LICENSE') : folderLicence(dir);
    const declared = entry.license ?? installed.license;
    const text = own ?? (declared ? standardLicenceText(declared) : undefined);
    if (!text) throw new Error(`licences: ${entry.name} ${entry.version} has no licence file and no standard text for "${declared}"`);
    const author = typeof installed.author === 'string' ? installed.author.replace(/\s*[<(].*$/, '') : installed.author?.name;
    const repo = typeof installed.repository === 'string' ? installed.repository : installed.repository?.url;
    const url = installed.homepage ?? (repo ? String(repo).replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://') : `https://www.npmjs.com/package/${entry.name}`);
    out.push({id: `npm:${entry.path.replace(/^node_modules\//, '')}@${entry.version}`, name: entry.name, version: entry.version, licence: declared ?? 'See text', group: 'packages', text, url, ...(!own && author ? {copyright: [`Copyright (c) ${author}`]} : {})});
  }
  return out;
}

function assetComponents(read: (rel: string) => string): CollectedComponent[] {
  const assets = JSON.parse(read('apps/native/licences/assets.json')) as {assets: {id: string; name: string; licence: string; licenceFile: string; url: string}[]};
  return assets.assets.map(asset => ({id: asset.id, name: asset.name, licence: asset.licence, group: 'fonts' as const, text: read(asset.licenceFile), url: asset.url}));
}

export function generate() {
  const {inputs, read} = reader();
  const components: CollectedComponent[] = [
    {id: 'portico', name: 'Portico apps', licence: 'MIT', group: 'portico', text: read('LICENSE'), url: PORTICO_SOURCE},
    ...npmComponents(read),
    ...assetComponents(read),
  ];
  return buildLicenceData({client: 'tv-web', sources: [{id: 'portico-apps', url: PORTICO_SOURCE}], components, inputs});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const text = serialiseLicenceData(generate());
  const file = path.join(root, OUTPUT);
  if (process.argv.includes('--check')) {
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current !== text) {
      console.error(`licences: ${OUTPUT} is out of date. Run: node --experimental-strip-types apps/tv-web/scripts/licences.ts`);
      process.exit(1);
    }
    console.log(`licences: ${OUTPUT} is up to date`);
  } else {
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, text);
    const data = JSON.parse(text);
    console.log(`licences: wrote ${OUTPUT} (${data.components.length} components, ${data.texts.length} distinct texts, ${Math.round(text.length / 1024)} KB)`);
  }
}
