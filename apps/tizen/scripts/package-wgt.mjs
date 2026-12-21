#!/usr/bin/env node
// Packages the Samsung app: the production build (`dist/`, from `npm run build`) with the widget
// configuration and icon, as an unsigned `.wgt`, checked before it is written (`wgt.mjs`).
//
//   node scripts/package-wgt.mjs                     # build/Portico.wgt, and its files in build/wgt/
//   node scripts/package-wgt.mjs --check some.wgt    # checks a package (a signed one included)
//
// Options: `--dist <dir>` (default `dist`), `--out <file>` (default `build/Portico.wgt`).
//
// The start page gains Samsung's product API script (`$WEBAPIS/webapis/webapis.js`), which a set
// resolves itself; source maps stay out of the package. Samsung's tools sign the result
// (`tizen package -t wgt -s <profile>`, README).
import {mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {packageProblems, withWebapis, writeZip} from './wgt.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = name => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const version = JSON.parse(readFileSync(path.join(app, 'package.json'), 'utf8')).version;

function report(file, archive) {
  const {problems, files, signed} = packageProblems(archive, {version});
  if (problems.length) {
    console.error(`${file} is not a valid Portico package:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`${file}: ${files.size} files, ${(archive.length / 1048576).toFixed(1)} MB, ${signed ? 'signed' : 'unsigned'}`);
}

const checking = option('--check');
if (checking) {
  report(checking, readFileSync(checking));
  process.exit(0);
}

const dist = path.resolve(option('--dist') ?? path.join(app, 'dist'));
const out = path.resolve(option('--out') ?? path.join(app, 'build/Portico.wgt'));
try {
  if (!statSync(path.join(dist, 'index.html')).isFile()) throw new Error();
} catch {
  console.error(`package-wgt: ${path.join(dist, 'index.html')} does not exist; run \`npm run build\` first.`);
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
