#!/usr/bin/env node
// Packages the Samsung app: the production build with the widget configuration and icon, as an
// unsigned `.wgt`, checked before it is written (`wgt.mjs`).
//
//   node scripts/package-wgt.mjs                     # dist/ → build/Portico.wgt, and its files in build/wgt/
//   node scripts/package-wgt.mjs --debug             # debug/dist/ → build/debug/Portico.wgt (and build/debug/wgt/)
//   node scripts/package-wgt.mjs --check some.wgt    # checks a package (a signed one included)
//
// Options: `--dist <dir>`, `--out <file>`; `--debug` packages the debugging build
// (`npm run build:debug`), which alone may carry the debugging hook, and checks for it with `--check`.
//
// The start page gains Samsung's product API script (`$WEBAPIS/webapis/webapis.js`), which a set
// resolves itself; source maps stay out of the package. Samsung's tools sign the result
// (`tizen package -t wgt -s <profile>`, README).
import {mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {packageProblems, withWebapis, writeZip} from './wgt.mjs';

const USAGE = 'usage: package-wgt.mjs [--debug] [--dist <dir>] [--out <file>] | --check <file.wgt> [--debug]';
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The command line, or exit 2 with the usage: every option known, every value given. */
function parse(argv) {
  const options = {debug: false};
  const valued = new Set(['--check', '--dist', '--out']);
  for (let at = 0; at < argv.length; at++) {
    const name = argv[at];
    if (name === '--debug') { options.debug = true; continue; }
    const value = argv[at + 1];
    if (!valued.has(name) || value === undefined || value.startsWith('--')) {
      console.error(valued.has(name) ? `package-wgt: ${name} needs a path\n${USAGE}` : `package-wgt: unknown argument ${name}\n${USAGE}`);
      process.exit(2);
    }
    options[name.slice(2)] = value;
    at++;
  }
  return options;
}

const options = parse(process.argv.slice(2));
const version = JSON.parse(readFileSync(path.join(app, 'package.json'), 'utf8')).version;

function report(file, archive) {
  const {problems, files, signed} = packageProblems(archive, {version, debug: options.debug});
  if (problems.length) {
    console.error(`${file} is not a valid Portico ${options.debug ? 'debugging ' : ''}package:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`${file}: ${files.size} files, ${(archive.length / 1048576).toFixed(1)} MB, ${signed ? 'signed' : 'unsigned'}${options.debug ? ', debugging build' : ''}`);
}

if (options.check !== undefined) {
  let archive;
  try {
    archive = readFileSync(options.check);
  } catch (error) {
    console.error(`package-wgt: cannot read ${options.check}: ${error.message}`);
    process.exit(2);
  }
  report(options.check, archive);
  process.exit(0);
}

const dist = path.resolve(options.dist ?? path.join(app, options.debug ? 'debug/dist' : 'dist'));
const out = path.resolve(options.out ?? path.join(app, options.debug ? 'build/debug/Portico.wgt' : 'build/Portico.wgt'));
try {
  if (!statSync(path.join(dist, 'index.html')).isFile()) throw new Error();
} catch {
  console.error(`package-wgt: ${path.join(dist, 'index.html')} does not exist; run \`npm run ${options.debug ? 'build:debug' : 'build'}\` first.`);
  process.exit(2);
}

/** Every file under `dir`, as package paths. */
function files(dir, prefix = '') {
  const found = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...files(path.join(dir, entry.name), name));
    else if (entry.isFile() && !entry.name.endsWith('.map')) found.push(name);
  }
  return found;
}

const entries = files(dist).map(name => {
  const data = readFileSync(path.join(dist, name));
  return {name, data: name === 'index.html' ? Buffer.from(withWebapis(data.toString('utf8'))) : data};
});
for (const name of ['config.xml', 'icon.png']) {
  if (entries.some(entry => entry.name === name)) {
    console.error(`package-wgt: the build has its own ${name}; it would hide the app's.`);
    process.exit(1);
  }
  entries.push({name, data: readFileSync(path.join(app, name))});
}

const archive = writeZip(entries);
report(path.relative(process.cwd(), out) || out, archive);
mkdirSync(path.dirname(out), {recursive: true});
writeFileSync(out, archive);
// The same files, unpacked: what the set runs, for serving in the browser tests or inspecting.
const unpacked = path.join(path.dirname(out), 'wgt');
rmSync(unpacked, {recursive: true, force: true});
for (const {name, data} of entries) {
  mkdirSync(path.dirname(path.join(unpacked, name)), {recursive: true});
  writeFileSync(path.join(unpacked, name), data);
}
