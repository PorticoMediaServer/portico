#!/usr/bin/env node
// Packages the LG webOS app as an `.ipk`, the package webOS installs (`ares-install`, the LG
// Content Store), and checks a package the way the set reads it.
//
//   node scripts/package-ipk.mjs                 # dist/ + appinfo.json + icons/ -> build/<id>_<version>_all.ipk
//   node scripts/package-ipk.mjs --check <file>  # reads a package back and reports every problem
//
// An `.ipk` is a Debian-style `ar` archive of three members, in this order: `debian-binary`
// ("2.0"), `control.tar.gz` (the package's `control` fields) and `data.tar.gz` (the files, laid out
// as the set installs them: the app under `usr/palm/applications/<id>/`, and its package record
// under `usr/palm/packages/<id>/`). This writes that layout itself, with no dependency and the same
// bytes for the same input, so a build machine needs neither LG's SDK nor network access; LG's own
// packager (`ares-package build/app`) takes the same staged folder.
//
// Source maps are left out: they are several times the app's size, a set has no use for them, and
// flash space on a television is small.
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync, gzipSync} from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_FOLDER = path.resolve(here, '..');

/** What LG's launcher reads from `appinfo.json`, and the sizes it expects of each picture. */
export const PICTURES = Object.freeze({icon: [80, 80], largeIcon: [130, 130], splashBackground: [1920, 1080]});
const RESERVED_ID_PREFIXES = ['com.palm', 'com.webos', 'com.lge', 'com.palmdts'];

/** Why an `appinfo.json` would be refused (empty when none), by LG's published rules for each field. */
export function appinfoProblems(appinfo) {
  const problems = [];
  if (!appinfo || typeof appinfo !== 'object' || Array.isArray(appinfo)) return ['appinfo.json is not an object'];
  const {id, version} = appinfo;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]+$/.test(id)) problems.push('id: lowercase letters, digits, "-" and "." only, starting with a letter or digit, at least two characters');
  else if (RESERVED_ID_PREFIXES.some(prefix => id.startsWith(prefix))) problems.push(`id: ${id} uses a prefix reserved for the system`);
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)) problems.push('version: three whole numbers without leading zeros ("1.2.0")');
  if (appinfo.type !== 'web') problems.push('type: must be "web"');
  for (const field of ['main', 'title', 'icon']) if (typeof appinfo[field] !== 'string' || !appinfo[field].trim()) problems.push(`${field}: required`);
  for (const field of ['largeIcon', 'splashBackground', 'vendor', 'iconColor']) if (appinfo[field] !== undefined && typeof appinfo[field] !== 'string') problems.push(`${field}: must be a string`);
  if (appinfo.resolution !== undefined && !['1920x1080', '1280x720'].includes(appinfo.resolution)) problems.push('resolution: "1920x1080" or "1280x720"');
  for (const field of ['disableBackHistoryAPI', 'handlesRelaunch', 'transparent']) if (appinfo[field] !== undefined && typeof appinfo[field] !== 'boolean') problems.push(`${field}: must be true or false`);
  if (appinfo.appDescription !== undefined && (typeof appinfo.appDescription !== 'string' || appinfo.appDescription.length > 60)) problems.push('appDescription: at most 60 characters');
  for (const field of ['main', ...Object.keys(PICTURES)]) {
    const file = appinfo[field];
    if (typeof file === 'string' && (path.posix.isAbsolute(file) || file.split('/').includes('..'))) problems.push(`${field}: must be a path inside the app`);
  }
  return problems;
}

/** A PNG's width and height, or undefined when `data` is not a PNG. */
export function pngSize(data) {
  if (!data || data.length < 24 || data.readUInt32BE(0) !== 0x89504e47 || data.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return [data.readUInt32BE(16), data.readUInt32BE(20)];
}

/** Why the app's own files would not start (empty when none): the launch file and every picture. */
export function appFilesProblems(appinfo, files) {
  const problems = [];
  if (typeof appinfo.main === 'string' && !files.has(appinfo.main)) problems.push(`main: ${appinfo.main} is not in the app`);
  for (const [field, [width, height]] of Object.entries(PICTURES)) {
    const name = appinfo[field];
    if (typeof name !== 'string') continue;
    const data = files.get(name);
    if (!data) { problems.push(`${field}: ${name} is not in the app`); continue; }
    const size = pngSize(data);
    if (!size) problems.push(`${field}: ${name} is not a PNG`);
    else if (size[0] !== width || size[1] !== height) problems.push(`${field}: ${name} is ${size[0]}×${size[1]}, not ${width}×${height}`);
  }
  return problems;
}

// --- tar (ustar) -------------------------------------------------------------------------------

const BLOCK = 512;

function field(header, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) throw new Error(`tar field too long: ${value}`);
  bytes.copy(header, offset);
}
const octal = (value, length) => value.toString(8).padStart(length - 1, '0') + '\0';

/** The name and prefix fields for `name` (ustar keeps 100 bytes of name and 155 of prefix). */
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return ['', name];
  const trailing = name.endsWith('/') ? 1 : 0;
  for (let at = name.indexOf('/'); at > 0 && at < name.length - trailing; at = name.indexOf('/', at + 1)) {
    const prefix = name.slice(0, at), rest = name.slice(at + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return [prefix, rest];
  }
  throw new Error(`path too long for a tar archive: ${name}`);
}

function tarHeader(name, size, directory, mtime) {
  const header = Buffer.alloc(BLOCK, 0);
  const [prefix, rest] = splitName(name);
  field(header, 0, 100, rest);
  field(header, 100, 8, octal(directory ? 0o755 : 0o644, 8));
  field(header, 108, 8, octal(0, 8));
  field(header, 116, 8, octal(0, 8));
  field(header, 124, 12, octal(size, 12));
  field(header, 136, 12, octal(mtime, 12));
  header.fill(0x20, 148, 156);
  header[156] = (directory ? '5' : '0').charCodeAt(0);
  field(header, 257, 6, 'ustar\0');
  field(header, 263, 2, '00');
  field(header, 265, 32, 'root');
  field(header, 297, 32, 'root');
  field(header, 345, 155, prefix);
  let sum = 0;
  for (const byte of header) sum += byte;
  field(header, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return header;
}

/** A gzipped tar of `entries` (`{name, data}`; a name ending in "/" is a folder), in the order given. */
export function tarGz(entries, mtime) {
  const parts = [];
  for (const {name, data} of entries) {
    const directory = name.endsWith('/');
    const body = directory ? Buffer.alloc(0) : data;
    parts.push(tarHeader(name, body.length, directory, mtime), body);
    if (body.length % BLOCK) parts.push(Buffer.alloc(BLOCK - (body.length % BLOCK), 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return gzipSync(Buffer.concat(parts), {level: 9});
}

/** The entries of a gzipped tar, in order: `{name, type, data}` (type "file", "directory" or the raw flag). */
export function readTarGz(archive) {
  const data = gunzipSync(archive);
  const entries = [];
  for (let at = 0; at + BLOCK <= data.length;) {
    const header = data.subarray(at, at + BLOCK);
    if (header.every(byte => byte === 0)) break;
    const text = (offset, length) => header.toString('utf8', offset, offset + length).replace(/\0.*$/s, '');
    const prefix = text(345, 155), base = text(0, 100);
    const name = prefix ? `${prefix}/${base}` : base;
    const size = parseInt(text(124, 12).trim() || '0', 8);
    const flag = String.fromCharCode(header[156] || 0x30);
    const type = flag === '0' || flag === '\0' ? 'file' : flag === '5' ? 'directory' : flag;
    entries.push({name, type, mode: parseInt(text(100, 8).trim() || '0', 8), data: data.subarray(at + BLOCK, at + BLOCK + size)});
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return entries;
}

// --- ar -------------------------------------------------------------------------------------------

const AR_MAGIC = '!<arch>\n';

/** A Debian-style `ar` archive of `members` (`{name, data}`), as `dpkg-deb` writes one. */
export function arArchive(members, mtime) {
  const parts = [Buffer.from(AR_MAGIC, 'latin1')];
  for (const {name, data} of members) {
    const header = name.padEnd(16) + String(mtime).padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(data.length).padEnd(10) + '`\n';
    parts.push(Buffer.from(header, 'latin1'), data);
    if (data.length % 2) parts.push(Buffer.from('\n', 'latin1'));
  }
  return Buffer.concat(parts);
}

/** The members of an `ar` archive, in order; throws when it is not one, or is cut short. */
export function readAr(archive) {
  if (archive.toString('latin1', 0, 8) !== AR_MAGIC) throw new Error('not an ar archive');
  const members = [];
  let at = 8;
  while (at + 60 <= archive.length) {
    const header = archive.toString('latin1', at, at + 60);
    if (header.slice(58, 60) !== '`\n') throw new Error(`bad ar member header at byte ${at}`);
    const name = header.slice(0, 16).trim().replace(/\/$/, '');
    const sizeField = header.slice(48, 58).trim();
    const size = /^\d+$/.test(sizeField) ? Number(sizeField) : Number.NaN;
    if (!Number.isSafeInteger(size) || size < 0 || at + 60 + size > archive.length) throw new Error(`bad ar member size at byte ${at}: ${JSON.stringify(sizeField)}`);
    members.push({name, data: archive.subarray(at + 60, at + 60 + size)});
    at += 60 + size + (size % 2);
  }
  // Only the last member's padding byte may be missing; anything else left over is a cut-off header.
  if (at < archive.length) throw new Error(`truncated ar member header at byte ${at}`);
  return members;
}

// --- the package --------------------------------------------------------------------------------

/** Every folder above `files`' paths, parents first, each ending in "/". */
function foldersOf(names) {
  const folders = new Set();
  for (const name of names) {
    const parts = name.split('/');
    for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join('/') + '/');
  }
  return [...folders].sort();
}

/**
 * The `.ipk` for an app: `appinfo` (its parsed `appinfo.json`) and `files`, a map from each path
 * inside the app (`index.html`, `assets/…`, `appinfo.json` itself) to its bytes. `mtime` (seconds)
 * is every entry's date, so the same input always gives the same package.
 */
export function buildIpk(appinfo, files, {mtime = 0} = {}) {
  const problems = [...appinfoProblems(appinfo)];
  if (!problems.length) problems.push(...appFilesProblems(appinfo, files));
  if (!files.has('appinfo.json')) problems.push('appinfo.json is not in the app');
  if (problems.length) throw new Error(`cannot package the app:\n  ${problems.join('\n  ')}`);
  const {id, version} = appinfo;
  const application = `usr/palm/applications/${id}/`;
  const record = `usr/palm/packages/${id}/`;
  const packageInfo = Buffer.from(JSON.stringify({app: id, id, loc_name: appinfo.title, package_format_version: 2, vendor: appinfo.vendor ?? appinfo.title, version}, null, 2) + '\n');
  const contents = new Map([...[...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, data]) => [application + name, data]), [record + 'packageinfo.json', packageInfo]]);
  const data = tarGz([{name: './'}, ...foldersOf(contents.keys()).map(name => ({name: './' + name})), ...[...contents].map(([name, bytes]) => ({name: './' + name, data: bytes}))], mtime);
  const installedKiB = Math.ceil([...contents.values()].reduce((sum, bytes) => sum + bytes.length, 0) / 1024);
  const control = [
    `Package: ${id}`,
    `Version: ${version}`,
    'Section: misc',
    'Priority: optional',
    'Architecture: all',
    `Installed-Size: ${installedKiB}`,
    `Maintainer: ${appinfo.vendor ?? appinfo.title}`,
    `Description: ${appinfo.title}`,
    'webOS-Package-Format-Version: 2',
    '',
  ].join('\n');
  return arArchive([
    {name: 'debian-binary', data: Buffer.from('2.0\n')},
    {name: 'control.tar.gz', data: tarGz([{name: './'}, {name: './control', data: Buffer.from(control)}], mtime)},
    {name: 'data.tar.gz', data},
  ], mtime);
}

/** The `control` file's fields. */
export function controlFields(text) {
  const fields = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

/** Everything wrong with a package, read as the set reads it (empty when nothing is). */
export function ipkProblems(archive) {
  let members;
  try { members = readAr(archive); } catch (error) { return [error.message]; }
  const names = members.map(member => member.name);
  if (names.join(',') !== 'debian-binary,control.tar.gz,data.tar.gz') return [`members are ${names.join(', ')}, not debian-binary, control.tar.gz, data.tar.gz in that order`];
  const problems = [];
  if (members[0].data.toString('latin1') !== '2.0\n') problems.push('debian-binary is not "2.0"');
  let controlEntries, dataEntries;
  try { controlEntries = readTarGz(members[1].data); dataEntries = readTarGz(members[2].data); } catch (error) { return [...problems, `unreadable archive: ${error.message}`]; }
  const control = controlEntries.find(entry => entry.name === './control' || entry.name === 'control');
  if (!control) return [...problems, 'control.tar.gz has no control file'];
  const fields = controlFields(control.data.toString('utf8'));

  const files = new Map();
  const ids = new Set();
  const folders = new Set(['', 'usr/', 'usr/palm/', 'usr/palm/applications/', 'usr/palm/packages/']);
  for (const entry of dataEntries) {
    const name = entry.name.replace(/^\.\//, '');
    if (entry.type !== 'file' && entry.type !== 'directory') { problems.push(`${entry.name}: only files and folders may be packaged (type ${entry.type})`); continue; }
    if (path.posix.isAbsolute(entry.name) || name.split('/').includes('..')) { problems.push(`${entry.name}: escapes the package`); continue; }
    const app = /^usr\/palm\/applications\/([^/]+)\/(.*)$/.exec(name);
    const record = /^usr\/palm\/packages\/([^/]+)\/(.*)$/.exec(name);
    if (app) {
      ids.add(app[1]);
      if (entry.type === 'file' && app[2].endsWith('.map')) problems.push(`${entry.name}: a source map; the set has no use for it`);
      if (entry.type === 'file') files.set(app[2], entry.data);
    } else if (record) {
      ids.add(record[1]);
    } else if (!(entry.type === 'directory' && folders.has(name))) {
      problems.push(`${entry.name}: outside the app's folders`);
    }
  }
  if (ids.size > 1) problems.push(`one package holds ${ids.size} apps: ${[...ids].join(', ')}`);
  const [id] = ids;
  if (!id || !files.size) return [...problems, 'data.tar.gz has no usr/palm/applications/<id>/ files'];
  let appinfo;
  try { appinfo = JSON.parse(files.get('appinfo.json')?.toString('utf8') ?? ''); } catch { return [...problems, 'appinfo.json is missing or not JSON']; }
  problems.push(...appinfoProblems(appinfo), ...appFilesProblems(appinfo, files));
  if (appinfo.id !== id) problems.push(`appinfo.json id ${appinfo.id} is not the folder's ${id}`);
  if (fields.Package !== id) problems.push(`control Package ${fields.Package} is not ${id}`);
  if (fields.Version !== appinfo.version) problems.push(`control Version ${fields.Version} is not appinfo.json's ${appinfo.version}`);
  if (fields.Architecture !== 'all') problems.push('control Architecture is not "all"');
  const record = dataEntries.find(entry => entry.name.replace(/^\.\//, '') === `usr/palm/packages/${id}/packageinfo.json`);
  let info;
  try { info = record && JSON.parse(record.data.toString('utf8')); } catch { info = undefined; }
  if (!info) problems.push('usr/palm/packages/<id>/packageinfo.json is missing or not JSON');
  else if (info.id !== id || info.app !== id || info.version !== appinfo.version) problems.push('packageinfo.json does not name this app and version');
  return problems;
}

// --- the folder on disk -------------------------------------------------------------------------

/** Every file under `folder`, skipping hidden ones (`.DS_Store` and the like) that are no part of the app. */
function filesUnder(folder, prefix = '') {
  const found = [];
  for (const entry of readdirSync(path.join(folder, prefix), {withFileTypes: true})) {
    if (entry.name.startsWith('.')) continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...filesUnder(folder, name));
    else if (entry.isFile()) found.push(name);
    else throw new Error(`${path.join(folder, name)}: only files and folders may be packaged`);
  }
  return found;
}

/**
 * The app as the set installs it: the build (`dist/`, without source maps), `appinfo.json` and the
 * pictures it names (`icons/`). A build file with the same path as one of those is refused.
 */
export function collectApp(folder = APP_FOLDER) {
  const dist = path.join(folder, 'dist');
  if (!existsSync(path.join(dist, 'index.html'))) throw new Error(`${dist} has no build: run "npm run build" first`);
  const appinfo = JSON.parse(readFileSync(path.join(folder, 'appinfo.json'), 'utf8'));
  const files = new Map();
  for (const name of filesUnder(dist)) if (!name.endsWith('.map')) files.set(name, readFileSync(path.join(dist, name)));
  const own = ['appinfo.json', ...filesUnder(path.join(folder, 'icons')).map(name => `icons/${name}`)];
  for (const name of own) {
    if (files.has(name)) throw new Error(`the build has its own ${name}; it would replace the app's`);
    files.set(name, readFileSync(path.join(folder, name)));
  }
  return {appinfo, files};
}

/** The latest date a tar header can carry: eleven octal digits of seconds. */
const MAX_MTIME = 0o77777777777;

/**
 * The packaged files' date, in seconds: `SOURCE_DATE_EPOCH` when set (0, the epoch, included), so
 * a rebuild is byte for byte the same; otherwise now. A set value that is not a whole number of
 * seconds a tar header can carry is refused rather than quietly replaced by now.
 */
export function buildTime(env = process.env, nowMs = Date.now()) {
  const given = env.SOURCE_DATE_EPOCH;
  if (given === undefined) return Math.floor(nowMs / 1000);
  const seconds = /^\d+$/.test(given) ? Number(given) : Number.NaN;
  if (!Number.isSafeInteger(seconds) || seconds > MAX_MTIME) throw new Error(`SOURCE_DATE_EPOCH must be a whole number of seconds from 0 to ${MAX_MTIME}, not ${JSON.stringify(given)}`);
  return seconds;
}

/** Writes the staged app (`build/app/`, for `ares-package`) and the package; answers the package's path. */
export function packageApp(folder = APP_FOLDER, {mtime = buildTime()} = {}) {
  const {appinfo, files} = collectApp(folder);
  const ipk = buildIpk(appinfo, files, {mtime});
  const problems = ipkProblems(ipk);
  if (problems.length) throw new Error(`the package does not check out:\n  ${problems.join('\n  ')}`);
  const build = path.join(folder, 'build');
  const stage = path.join(build, 'app');
  rmSync(stage, {recursive: true, force: true});
  for (const [name, data] of files) {
    mkdirSync(path.dirname(path.join(stage, name)), {recursive: true});
    writeFileSync(path.join(stage, name), data);
  }
  const file = path.join(build, `${appinfo.id}_${appinfo.version}_all.ipk`);
  writeFileSync(file, ipk);
  return file;
}

function main(args) {
  if (args[0] === '--check') {
    if (!args[1]) { console.error('usage: package-ipk.mjs --check <file.ipk>'); return 2; }
    const problems = ipkProblems(readFileSync(args[1]));
    if (problems.length) { console.error(`${args[1]}:\n  ${problems.join('\n  ')}`); return 1; }
    console.log(`${args[1]}: a valid webOS package`);
    return 0;
  }
  if (args.length) { console.error('usage: package-ipk.mjs [--check <file.ipk>]'); return 2; }
  const file = packageApp();
  console.log(`${path.relative(process.cwd(), file)} (${Math.round(statSync(file).size / 1024)} KiB)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}