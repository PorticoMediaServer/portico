import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {configProblems, crc32, DEBUG_HOOK, entryNameProblem, packageProblems, pageReferences, parseXml, PRELAUNCH_KEY, readZip, REQUIRED_PRIVILEGES, WEBAPIS_SCRIPT, withWebapis, writeZip} from '../../scripts/wgt.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const config = readFileSync(path.join(app, 'config.xml'), 'utf8');
const icon = readFileSync(path.join(app, 'icon.png'));
const version = JSON.parse(readFileSync(path.join(app, 'package.json'), 'utf8')).version as string;
const PAGE = '<!doctype html><html><head><title>Portico</title><script defer src="./assets/index-abc.js"></script><link rel="stylesheet" href="./assets/index-abc.css"></head><body><div id="root"></div></body></html>';

function files(extra: Record<string, string | Buffer> = {}): {name: string; data: Buffer}[] {
  const all: Record<string, string | Buffer> = {
    'config.xml': config, 'icon.png': icon, 'index.html': withWebapis(PAGE),
    'assets/index-abc.js': 'console.log(1)', 'assets/index-abc.css': 'body{}', ...extra,
  };
  return Object.entries(all).map(([name, data]) => ({name, data: Buffer.from(data)}));
}

test('the app\'s config.xml is a Tizen TV widget with everything Portico needs', () => {
  assert.deepEqual(configProblems(config, {version}), []);
  const widget = parseXml(config);
  const named = (name: string) => widget.children.filter(child => child.name === name);
  assert.equal(widget.attributes.xmlns, 'http://www.w3.org/ns/widgets');
  assert.equal(widget.attributes['xmlns:tizen'], 'http://tizen.org/ns/widgets');
  assert.equal(widget.attributes.version, version, 'the widget carries the app\'s version');
  const application = named('tizen:application')[0]!.attributes;
  assert.match(application.package!, /^[0-9A-Za-z]{10}$/);
  assert.equal(application.id, `${application.package}.Portico`);
  assert.deepEqual(named('tizen:profile').map(profile => profile.attributes.name), ['tv-samsung']);
  assert.deepEqual(named('tizen:privilege').map(privilege => privilege.attributes.name).sort(), [...REQUIRED_PRIVILEGES].sort());
  assert.equal(named('tizen:metadata').find(metadata => metadata.attributes.key === PRELAUNCH_KEY)?.attributes.value, 'true');
  const setting = named('tizen:setting')[0]!.attributes;
  assert.equal(setting['screen-orientation'], 'landscape');
  assert.equal(setting['hwkey-event'], 'enable');
  assert.equal(named('content')[0]?.attributes.src, 'index.html');
  assert.equal(named('icon')[0]?.attributes.src, 'icon.png');
  assert.equal(named('name')[0]?.text, 'Portico');
});

test('the icon is a 512×423 PNG, the size Samsung\'s store lists', () => {
  assert.ok(icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  assert.deepEqual([icon.readUInt32BE(16), icon.readUInt32BE(20)], [512, 423]);
});

test('a configuration missing what Portico needs is refused with the reasons', () => {
  const broken = (from: string, to: string) => configProblems(config.replace(from, to), {version});
  assert.deepEqual(broken('<tizen:privilege name="http://tizen.org/privilege/tv.inputdevice"/>', ''), ['privilege http://tizen.org/privilege/tv.inputdevice is missing']);
  assert.deepEqual(broken('name="tv-samsung"', 'name="mobile"'), ['the profile is not tv-samsung']);
  assert.deepEqual(broken('hwkey-event="enable"', 'hwkey-event="disable"'), ['hwkey-event is not enable: the remote\'s keys would not reach the app']);
  assert.deepEqual(broken('screen-orientation="landscape"', 'screen-orientation="portrait"'), ['screen-orientation is not landscape']);
  assert.deepEqual(broken('value="true"', 'value="false"'), [`metadata ${PRELAUNCH_KEY} is not "true"`]);
  assert.deepEqual(broken('id="PorticoTV1.Portico"', 'id="Other00000.Portico"'), ['application id "Other00000.Portico" is not "<package>.<name>"']);
  assert.deepEqual(broken('package="PorticoTV1"', 'package="Portico"'), ['package "Portico" is not ten letters and digits', 'application id "PorticoTV1.Portico" is not "<package>.<name>"']);
  assert.deepEqual(broken(`version="${version}"`, 'version="0.0.9"'), [`version 0.0.9 is not the app's version ${version}`]);
  assert.deepEqual(broken(`version="${version}"`, 'version="1.2"'), ['version "1.2" is not a Tizen version (x.y.z, at most 255.255.65535)']);
  assert.deepEqual(broken('<access origin="*" subdomains="true"/>', ''), ['<access origin="*"> is missing: the app could not reach a server']);
  assert.deepEqual(broken('xmlns:tizen="http://tizen.org/ns/widgets"', 'xmlns:t="http://tizen.org/ns/widgets"').length > 0, true, 'Tizen elements under an undeclared prefix are not Tizen\'s');
  assert.match(broken('<name>Portico</name>', '<name>Portico</nam>')[0]!, /Malformed XML: <\/nam> closes <name>/);
});

test('the XML reader takes well-formed configuration and refuses the rest', () => {
  const root = parseXml('\ufeff<?xml version="1.0"?>\n<!-- note --><a x="1" y=\'&lt;2&gt;\'><b/><c>one &amp; two &#65;&#x42;<![CDATA[<raw>]]></c><!-- inside --></a>\n');
  assert.equal(root.name, 'a');
  assert.deepEqual(root.attributes, {x: '1', y: '<2>'});
  assert.deepEqual(root.children.map(child => child.name), ['b', 'c']);
  assert.equal(root.children[1]!.text, 'one & two AB<raw>');
  for (const [bad, reason] of [
    ['<a><b></a></b>', /closes <b>/],
    ['<a x=1/>', /not quoted/],
    ['<a x="1" x="2"/>', /repeated/],
    ['<!DOCTYPE a><a/>', /document type/],
    ['<a/><b/>', /after the root/],
    ['<a>1 < 2</a>', /missing name|stray </],
    ['<a>fish & chips</a>', /stray &/],
    ['<a>&nbsp;</a>', /unknown entity/],
    ['<a>', /unclosed/],
    ['text', /no root/],
    ['<a x="1"y="2"/>', /run together/],
  ] as const) assert.throws(() => parseXml(bad), reason, bad);
});

test('ZIP archives are written deterministically, read back checked, and read by a standard tool', () => {
  const entries = files();
  const first = writeZip(entries), second = writeZip([...entries].reverse());
  assert.ok(first.equals(second), 'the same files give the same bytes, whatever their order');
  const read = readZip(first);
  assert.equal(read[0]!.name, 'config.xml', 'the configuration comes first');
  assert.deepEqual(read.map(entry => entry.name).slice(1), entries.map(entry => entry.name).filter(name => name !== 'config.xml').sort());
  for (const entry of entries) assert.ok(read.find(found => found.name === entry.name)!.data.equals(entry.data), entry.name);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926, 'the standard CRC-32 check value');

  const damaged = Buffer.from(first);
  const at = damaged.indexOf(Buffer.from('config.xml')) + 'config.xml'.length + 10;
  damaged[at] = damaged[at]! ^ 0xff;
  assert.throws(() => readZip(damaged), /checksum|damaged|invalid|incorrect/i);
  assert.throws(() => readZip(Buffer.from('not a zip')), /no end of central directory/);
  assert.throws(() => writeZip([{name: '../escape', data: Buffer.from('x')}]), /unsafe path/);
  assert.throws(() => writeZip([{name: 'a', data: Buffer.from('x')}, {name: 'a', data: Buffer.from('y')}]), /twice/);

  if (existsSync('/usr/bin/unzip')) {
    const scratch = mkdtempSync(path.join(tmpdir(), 'portico-wgt-'));
    try {
      const file = path.join(scratch, 'Portico.wgt');
      writeFileSync(file, first);
      execFileSync('/usr/bin/unzip', ['-tq', file]);
      const listed = execFileSync('/usr/bin/unzip', ['-Z1', file], {encoding: 'utf8'}).trim().split('\n');
      assert.deepEqual(listed, read.map(entry => entry.name));
    } finally {
      rmSync(scratch, {recursive: true, force: true});
    }
  }
});

test('package paths stay inside the package', () => {
  assert.equal(entryNameProblem('assets/index.js'), undefined);
  for (const name of ['', '/etc/passwd', 'C:/x', '../x', 'a/../b', 'a//b', './a', 'a\\b']) assert.ok(entryNameProblem(name), name);
});

test('the start page loads Samsung\'s product API before the app\'s own scripts', () => {
  const page = withWebapis(PAGE);
  assert.ok(page.indexOf(WEBAPIS_SCRIPT) < page.indexOf('index-abc.js'));
  assert.equal(withWebapis(page), page, 'once');
  assert.match(withWebapis('<html><head><title>x</title></head><body></body></html>'), new RegExp(`<script src="\\${WEBAPIS_SCRIPT}"></script>\\s*</head>`));
  assert.throws(() => withWebapis('<p>no head</p>'), /no <head>/);
  assert.deepEqual(pageReferences(page), ['assets/index-abc.js', 'assets/index-abc.css']);
  assert.deepEqual(pageReferences('<img src="data:,"><a href="https://x"></a><link href="#a"><script src="$WEBAPIS/webapis/webapis.js"></script><img src=\'./a.png?v=1\'>'), ['a.png']);
});

test('a package is checked whole: configuration, start page, its files, source maps and signatures', () => {
  const good = packageProblems(writeZip(files()), {version});
  assert.deepEqual(good.problems, []);
  assert.equal(good.signed, false);
  assert.equal(good.files.size, 5);

  const problems = (entries: {name: string; data: Buffer}[]) => packageProblems(writeZip(entries), {version}).problems;
  assert.deepEqual(problems(files().filter(entry => entry.name !== 'assets/index-abc.js')), ['index.html loads assets/index-abc.js, which is not in the package']);
  assert.deepEqual(problems(files({'index.html': PAGE})), [`index.html does not load ${WEBAPIS_SCRIPT}: webapis (AVPlay, product information) would be missing`]);
  assert.deepEqual(problems(files({'assets/index-abc.js.map': '{}'})), ['assets/index-abc.js.map: source maps stay out of the package']);
  assert.deepEqual(problems(files().filter(entry => entry.name !== 'icon.png')), ['the icon icon.png is not in the package']);
  assert.deepEqual(problems(files({'icon.png': 'GIF89a'})), ['the icon icon.png is not a PNG']);
  assert.deepEqual(problems(files().filter(entry => entry.name !== 'config.xml')), ['config.xml is not at the package root']);
  assert.deepEqual(problems(files({'author-signature.xml': '<x/>'})), ['only author-signature.xml is present: a signed package has both signatures']);
  const signed = packageProblems(writeZip(files({'author-signature.xml': '<x/>', 'signature1.xml': '<x/>'})), {version});
  assert.deepEqual(signed.problems, []);
  assert.equal(signed.signed, true);
  assert.deepEqual(packageProblems(Buffer.from('nope')).problems, ['Not a ZIP archive: no end of central directory.']);
});

test('a release package never carries the debugging hook, and a debugging package always does', () => {
  const hooked = {'assets/index-abc.js': `globalThis.${DEBUG_HOOK}=Object.freeze({create:a});`};
  assert.deepEqual(packageProblems(writeZip(files()), {version}).problems, []);
  assert.deepEqual(packageProblems(writeZip(files(hooked)), {version}).problems,
    [`a script carries the debugging hook (${DEBUG_HOOK}): package a release build (npm run build), or a debugging package with --debug`]);
  assert.deepEqual(packageProblems(writeZip(files(hooked)), {version, debug: true}).problems, []);
  assert.deepEqual(packageProblems(writeZip(files()), {version, debug: true}).problems,
    [`no script carries the debugging hook (${DEBUG_HOOK}): this is not a debugging build (npm run build:debug)`]);
  assert.deepEqual(packageProblems(writeZip(files({'assets/notes.txt': DEBUG_HOOK})), {version}).problems, [], 'only scripts count');
});

const packageScript = (...args: string[]) => spawnSync(process.execPath, [path.join(app, 'scripts/package-wgt.mjs'), ...args], {encoding: 'utf8'});

test('the packaging script refuses a command line it cannot follow, before doing anything', () => {
  for (const args of [['--check'], ['--out'], ['--dist'], ['--check', '--debug'], ['--bogus'], ['Portico.wgt']]) {
    const run = packageScript(...args);
    assert.equal(run.status, 2, args.join(' '));
    assert.match(run.stderr, /usage: package-wgt\.mjs/, args.join(' '));
    assert.equal(run.stdout, '');
  }
  assert.match(packageScript('--check').stderr, /--check needs a path/);
  const unreadable = packageScript('--check', path.join(tmpdir(), 'portico-no-such-package.wgt'));
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stderr, /cannot read/);
});

test('npm run package turns a build into a checked .wgt and its unpacked files', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'portico-package-'));
  try {
    const dist = path.join(scratch, 'dist');
    mkdirSync(path.join(dist, 'assets'), {recursive: true});
    writeFileSync(path.join(dist, 'index.html'), PAGE);
    writeFileSync(path.join(dist, 'assets/index-abc.js'), 'console.log(1)');
    writeFileSync(path.join(dist, 'assets/index-abc.js.map'), '{}');
    writeFileSync(path.join(dist, 'assets/index-abc.css'), 'body{}');
    const out = path.join(scratch, 'out/Portico.wgt');
    const run = packageScript;

    const made = run('--dist', dist, '--out', out);
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /5 files, .* MB, unsigned/);
    const {problems, files: packaged} = packageProblems(readFileSync(out), {version});
    assert.deepEqual(problems, []);
    assert.deepEqual([...packaged.keys()], ['config.xml', 'assets/index-abc.css', 'assets/index-abc.js', 'icon.png', 'index.html']);
    assert.ok(packaged.get('index.html')!.toString().includes(WEBAPIS_SCRIPT));
    assert.ok(readFileSync(path.join(scratch, 'out/wgt/index.html'), 'utf8').includes(WEBAPIS_SCRIPT), 'the unpacked files are what the package holds');
    assert.ok(readFileSync(path.join(scratch, 'out/wgt/config.xml')).equals(Buffer.from(config)));

    assert.equal(run('--check', out).status, 0);
    writeFileSync(path.join(scratch, 'bad.wgt'), writeZip(files({'index.html': PAGE})));
    const refused = run('--check', path.join(scratch, 'bad.wgt'));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /does not load \$WEBAPIS/);
    const missing = run('--dist', path.join(scratch, 'nothing'), '--out', out);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /run `npm run build` first/);

    // The debugging build packages only as one, and a release build never as one.
    writeFileSync(path.join(dist, 'assets/index-abc.js'), `globalThis.${DEBUG_HOOK}={};`);
    const release = run('--dist', dist, '--out', out);
    assert.equal(release.status, 1);
    assert.match(release.stderr, /carries the debugging hook/);
    const debugOut = path.join(scratch, 'debug/Portico.wgt');
    const debug = run('--debug', '--dist', dist, '--out', debugOut);
    assert.equal(debug.status, 0, debug.stderr);
    assert.match(debug.stdout, /debugging build/);
    assert.equal(run('--check', debugOut, '--debug').status, 0);
    assert.equal(run('--check', debugOut).status, 1, 'a debugging package is not a release one');
    assert.ok(readFileSync(path.join(scratch, 'debug/wgt/assets/index-abc.js'), 'utf8').includes(DEBUG_HOOK));
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});
