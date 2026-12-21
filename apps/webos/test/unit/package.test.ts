import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {APP_FOLDER, appFilesProblems, appinfoProblems, arArchive, buildIpk, buildTime, collectApp, controlFields, ipkProblems, packageApp, pngSize, readAr, readTarGz, tarGz, type AppInfo} from '../../scripts/package-ipk.mjs';
import adapter from '../../src/platform.ts';

const appinfo = JSON.parse(readFileSync(path.join(APP_FOLDER, 'appinfo.json'), 'utf8')) as AppInfo & Record<string, unknown>;
const ownVersion = (JSON.parse(readFileSync(path.join(APP_FOLDER, 'package.json'), 'utf8')) as {version: string}).version;
const icon = (name: string) => readFileSync(path.join(APP_FOLDER, 'icons', name));

/** A small app: the real appinfo.json and pictures, and a stand-in build. */
function smallApp(): Map<string, Buffer> {
  return new Map([
    ['index.html', Buffer.from('<!doctype html><title>Portico</title>')],
    ['assets/index.js', Buffer.from('void 0;')],
    ['appinfo.json', Buffer.from(JSON.stringify(appinfo))],
    ['icons/icon.png', icon('icon.png')],
    ['icons/largeIcon.png', icon('largeIcon.png')],
    ['icons/splash.png', icon('splash.png')],
  ]);
}

test('appinfo.json meets LG\'s rules and says what this app needs', () => {
  assert.deepEqual(appinfoProblems(appinfo), []);
  assert.equal(appinfo.id, 'tv.getportico.webos');
  // The core records the device's bundle as tv.getportico.<platform> (apps/tv-web bridge modules).
  assert.equal(appinfo.id, `tv.getportico.${adapter.platformId}`);
  assert.equal(appinfo.version, ownVersion);
  assert.equal(appinfo.type, 'web');
  assert.equal(appinfo.main, 'index.html');
  assert.equal(appinfo.resolution, '1920x1080');
  assert.equal(appinfo.disableBackHistoryAPI, true, 'the app receives Back (461) itself');
  assert.equal(appinfo.handlesRelaunch, true, 'a second launch reaches the running app (webOSRelaunch)');
});

test('the launcher\'s pictures are PNGs of the sizes LG asks for', () => {
  assert.deepEqual(appFilesProblems(appinfo, smallApp()), []);
  assert.deepEqual(pngSize(icon('icon.png')), [80, 80]);
  assert.deepEqual(pngSize(icon('largeIcon.png')), [130, 130]);
  assert.deepEqual(pngSize(icon('splash.png')), [1920, 1080]);
  const files = smallApp();
  files.set('icons/icon.png', icon('largeIcon.png'));
  files.delete('icons/splash.png');
  assert.deepEqual(appFilesProblems(appinfo, files), ['icon: icons/icon.png is 130×130, not 80×80', 'splashBackground: icons/splash.png is not in the app']);
});

test('appinfo.json rules: id, version, type, flags', () => {
  const problems = (change: Record<string, unknown>) => appinfoProblems({...appinfo, ...change});
  assert.match(problems({id: 'Tv.Portico'}).join(), /^id:/);
  assert.match(problems({id: 'com.webos.portico'}).join(), /reserved/);
  assert.match(problems({version: '1.02.0'}).join(), /^version:/);
  assert.match(problems({version: '1.0'}).join(), /^version:/);
  assert.deepEqual(problems({version: '999999999.0.0'}), []);
  assert.match(problems({type: 'native'}).join(), /^type:/);
  assert.match(problems({resolution: '3840x2160'}).join(), /^resolution:/);
  assert.match(problems({disableBackHistoryAPI: 'yes'}).join(), /disableBackHistoryAPI/);
  assert.match(problems({icon: '../icon.png'}).join(), /inside the app/);
  assert.match(problems({appDescription: 'x'.repeat(61)}).join(), /appDescription/);
  assert.deepEqual(appinfoProblems([]), ['appinfo.json is not an object']);
});

test('a package is debian-binary, control.tar.gz and data.tar.gz, laid out as webOS installs it', () => {
  const ipk = buildIpk(appinfo, smallApp(), {mtime: 1_700_000_000});
  assert.deepEqual(ipkProblems(ipk), []);
  const members = readAr(ipk);
  assert.deepEqual(members.map(member => member.name), ['debian-binary', 'control.tar.gz', 'data.tar.gz']);
  assert.equal(members[0]!.data.toString(), '2.0\n');
  const control = controlFields(readTarGz(members[1]!.data).find(entry => entry.name === './control')!.data.toString());
  assert.equal(control.Package, 'tv.getportico.webos');
  assert.equal(control.Version, appinfo.version);
  assert.equal(control.Architecture, 'all');
  const data = readTarGz(members[2]!.data);
  const names = data.map(entry => entry.name);
  for (const name of ['./usr/palm/applications/tv.getportico.webos/appinfo.json', './usr/palm/applications/tv.getportico.webos/index.html',
    './usr/palm/applications/tv.getportico.webos/icons/icon.png', './usr/palm/packages/tv.getportico.webos/packageinfo.json']) assert.ok(names.includes(name), name);
  // Folders come before what is in them, and nothing is owned by anyone but root.
  assert.ok(names.indexOf('./usr/palm/applications/tv.getportico.webos/assets/') < names.indexOf('./usr/palm/applications/tv.getportico.webos/assets/index.js'));
  assert.ok(data.every(entry => (entry.type === 'directory' ? entry.mode === 0o755 : entry.mode === 0o644)));
  const record = JSON.parse(data.find(entry => entry.name.endsWith('packageinfo.json'))!.data.toString());
  assert.deepEqual(record, {app: 'tv.getportico.webos', id: 'tv.getportico.webos', loc_name: 'Portico', package_format_version: 2, vendor: 'Portico', version: appinfo.version});
});

test('the same app always makes the same package', () => {
  assert.ok(buildIpk(appinfo, smallApp(), {mtime: 5}).equals(buildIpk(appinfo, smallApp(), {mtime: 5})));
});

test('long paths survive the archive (ustar prefix)', () => {
  const deep = `assets/${'nested-folder/'.repeat(10)}file.js`;
  const files = smallApp().set(deep, Buffer.from('ok'));
  const data = readTarGz(readAr(buildIpk(appinfo, files))[2]!.data);
  assert.equal(data.find(entry => entry.name.endsWith('/file.js'))?.name, `./usr/palm/applications/tv.getportico.webos/${deep}`);
});

test('an app that would not start is never packaged', () => {
  const files = smallApp();
  files.delete('index.html');
  assert.throws(() => buildIpk(appinfo, files), /main: index.html is not in the app/);
  assert.throws(() => buildIpk({...appinfo, version: 'one'}, smallApp()), /version/);
});

test('the check reports packages webOS would refuse or that reach outside the app', () => {
  const mtime = 0;
  const good = readAr(buildIpk(appinfo, smallApp()));
  const repack = (members: {name: string; data: Buffer}[]) => ipkProblems(arArchive(members, mtime));
  assert.match(repack([good[1]!, good[0]!, good[2]!]).join(), /in that order/);
  assert.match(ipkProblems(Buffer.from('not a package')).join(), /not an ar archive/);
  const data = readTarGz(good[2]!.data).map(entry => ({name: entry.name, ...(entry.type === 'file' ? {data: entry.data} : {})}));
  const withData = (entries: {name: string; data?: Buffer}[]) => repack([good[0]!, good[1]!, {name: 'data.tar.gz', data: tarGz(entries, mtime)}]);
  assert.match(withData([...data, {name: './usr/palm/applications/tv.getportico.webos/../../../../etc/profile', data: Buffer.from('x')}]).join(), /escapes the package/);
  assert.match(withData([...data, {name: './etc/profile', data: Buffer.from('x')}]).join(), /outside the app's folders/);
  assert.match(withData([...data, {name: './usr/palm/applications/other.app/index.html', data: Buffer.from('x')}]).join(), /holds 2 apps/);
  assert.match(withData(data.filter(entry => !entry.name.endsWith('icons/icon.png'))).join(), /icon: icons\/icon.png is not in the app/);
  const control = tarGz([{name: './'}, {name: './control', data: Buffer.from('Package: tv.getportico.webos\nVersion: 9.9.9\nArchitecture: all\n')}], mtime);
  assert.match(repack([good[0]!, {name: 'control.tar.gz', data: control}, good[2]!]).join(), /control Version 9.9.9/);
  const withMap = smallApp();
  withMap.set('assets/index.js.map', Buffer.from('{}'));
  assert.match(ipkProblems(buildIpk(appinfo, withMap)).join(), /index\.js\.map: a source map/);
});

test('an ar member whose size is garbled or runs past the end is refused, as is a cut-off header', () => {
  const ipk = buildIpk(appinfo, smallApp());
  const sizeAt = 8 + 48;
  const withSize = (size: string) => {
    const copy = Buffer.from(ipk);
    copy.write(size.padEnd(10), sizeAt, 'latin1');
    return copy;
  };
  assert.throws(() => readAr(withSize(String(ipk.length))), /bad ar member size at byte 8/);
  assert.throws(() => readAr(withSize('-4')), /bad ar member size/);
  assert.throws(() => readAr(withSize('0x4')), /bad ar member size/);
  assert.match(ipkProblems(withSize('99999999')).join(), /bad ar member size/);
  assert.throws(() => readAr(Buffer.concat([ipk, Buffer.from('!<arch')])), /truncated ar member header/);
  assert.equal(readAr(ipk).length, 3);
});

test('SOURCE_DATE_EPOCH dates the package, the epoch itself included; a malformed one is refused', () => {
  assert.equal(buildTime({}, 1_700_000_000_999), 1_700_000_000, 'unset: now, in whole seconds');
  assert.equal(buildTime({SOURCE_DATE_EPOCH: '0'}, 1_700_000_000_000), 0);
  assert.equal(buildTime({SOURCE_DATE_EPOCH: '1700000000'}), 1_700_000_000);
  for (const bad of ['', '-1', '1.5', '1e9', 'soon', ' 5', '99999999999']) {
    assert.throws(() => buildTime({SOURCE_DATE_EPOCH: bad}), /SOURCE_DATE_EPOCH must be a whole number/, bad);
  }
});

test('the build folder is packaged without source maps or hidden files, and a build file may not replace the app\'s own', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'portico-webos-'));
  try {
    mkdirSync(path.join(folder, 'dist/assets'), {recursive: true});
    mkdirSync(path.join(folder, 'icons'));
    writeFileSync(path.join(folder, 'dist/index.html'), '<!doctype html>');
    writeFileSync(path.join(folder, 'dist/assets/index.js'), 'void 0;');
    writeFileSync(path.join(folder, 'dist/assets/index.js.map'), '{}');
    // Hidden files a desktop leaves behind are no part of the app.
    writeFileSync(path.join(folder, 'dist/.DS_Store'), 'x');
    mkdirSync(path.join(folder, 'dist/.cache'));
    writeFileSync(path.join(folder, 'dist/.cache/state'), 'x');
    writeFileSync(path.join(folder, 'appinfo.json'), JSON.stringify(appinfo));
    for (const name of ['icon.png', 'largeIcon.png', 'splash.png']) writeFileSync(path.join(folder, 'icons', name), icon(name));
    writeFileSync(path.join(folder, 'icons/.DS_Store'), 'x');
    const {files} = collectApp(folder);
    assert.deepEqual([...files.keys()].sort(), ['appinfo.json', 'assets/index.js', 'icons/icon.png', 'icons/largeIcon.png', 'icons/splash.png', 'index.html']);
    const file = packageApp(folder, {mtime: 0});
    assert.equal(path.basename(file), `tv.getportico.webos_${appinfo.version}_all.ipk`);
    assert.deepEqual(ipkProblems(readFileSync(file)), []);
    assert.equal(readFileSync(path.join(folder, 'build/app/appinfo.json'), 'utf8'), JSON.stringify(appinfo), 'the staged folder is what LG\'s own packager would take');
    writeFileSync(path.join(folder, 'dist/appinfo.json'), '{}');
    assert.throws(() => collectApp(folder), /has its own appinfo.json/);
    rmSync(path.join(folder, 'dist/index.html'));
    assert.throws(() => collectApp(folder), /run "npm run build" first/);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
