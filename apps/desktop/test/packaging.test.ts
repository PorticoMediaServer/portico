import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const DESKTOP_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REPO_ROOT = resolve(DESKTOP_ROOT, '../..');
const TAURI_ROOT = join(DESKTOP_ROOT, 'src-tauri');
const PACKAGER = join(REPO_ROOT, 'scripts/package-desktop.py');
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

function readPngSize(path: string): [number, number] {
  const buf = readFileSync(path);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${path} PNG magic`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${path} IHDR`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test('desktop package metadata, Cargo.toml, tauri.conf.json, and entitlements are release-ready', () => {
  const pkg = JSON.parse(readFileSync(join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@portico/desktop');
  assert.equal(pkg.license, 'MIT');
  assert.equal(typeof pkg.scripts.build, 'string');
  assert.equal(typeof pkg.scripts.test, 'string');
  assert.equal(typeof pkg.scripts['build:release'], 'string');

  const cargoToml = readFileSync(join(TAURI_ROOT, 'Cargo.toml'), 'utf8');
  assert.match(cargoToml, /^license = "MIT"$/m);

  const conf = JSON.parse(readFileSync(join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'));
  assert.equal(conf.version, '0.0.0', 'source placeholder preserved for scripts/release-version.py');
  assert.equal(conf.bundle.active, true);
  assert.equal(conf.bundle.license, 'MIT');
  for (const target of ['nsis', 'dmg', 'app', 'deb', 'rpm']) {
    assert.ok(conf.bundle.targets.includes(target), `bundle.targets includes ${target}`);
  }
  assert.equal(conf.bundle.windows.nsis.installMode, 'currentUser');
  assert.equal(conf.bundle.macOS.hardenedRuntime, true);
  assert.equal(conf.bundle.macOS.entitlements, 'entitlements.plist');
  assert.ok(conf.bundle.linux.deb.depends.includes('mpv'));
  assert.ok(conf.bundle.linux.deb.depends.includes('zenity | kdialog'));
  // WebKitGTK decodes H.264 and AAC only through these GStreamer plugins, which it merely suggests.
  for (const plugins of ['good', 'bad']) assert.ok(conf.bundle.linux.deb.depends.includes(`gstreamer1.0-plugins-${plugins}`));
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-libav'));
  assert.ok(conf.bundle.linux.deb.depends.includes('gstreamer1.0-gl'));
  // Fedora and openSUSE name the packages differently but provide the same plugin libraries.
  assert.deepEqual(conf.bundle.linux.rpm.depends, ['mpv', 'libgstisomp4.so()(64bit)', 'libgstvideoparsersbad.so()(64bit)', 'libgstlibav.so()(64bit)']);

  for (const relIcon of conf.bundle.icon as string[]) {
    assert.ok(existsSync(join(TAURI_ROOT, relIcon)), `configured icon exists: ${relIcon}`);
  }

  const entitlements = readFileSync(join(TAURI_ROOT, 'entitlements.plist'), 'utf8');
  for (const key of [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.network.client',
    'com.apple.security.network.server',
  ]) {
    assert.ok(entitlements.includes(`<key>${key}</key>`), `entitlements.plist contains ${key}`);
  }
  assert.ok(!entitlements.includes('com.apple.security.get-task-allow'), 'must not include debug get-task-allow');
  // The folder picker asks nothing of another app, so controlling other apps is not requested.
  assert.ok(!entitlements.includes('com.apple.security.automation.apple-events'), 'must not ask to control other apps');
  assert.ok(!entitlements.includes('com.apple.security.app-sandbox'), 'must not enable Mac App Store sandbox');
});

test('desktop icons have valid PNG, ICO, and macOS ICNS binary formats', () => {
  const iconsDir = join(TAURI_ROOT, 'icons');
  assert.deepEqual(readPngSize(join(iconsDir, '32x32.png')), [32, 32]);
  assert.deepEqual(readPngSize(join(iconsDir, '128x128.png')), [128, 128]);
  assert.deepEqual(readPngSize(join(iconsDir, '128x128@2x.png')), [256, 256]);
  assert.deepEqual(readPngSize(join(iconsDir, 'icon.png')), [512, 512]);

  const ico = readFileSync(join(iconsDir, 'icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 4, 'icon.ico contains multiple sizes');

  const icns = readFileSync(join(iconsDir, 'icon.icns'));
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  const seen = new Map<string, [number, number] | number>();
  let off = 8;
  while (off < icns.length) {
    const tag = icns.subarray(off, off + 4).toString('ascii');
    const size = icns.readUInt32BE(off + 4);
    assert.ok(size >= 8 && off + size <= icns.length, `valid chunk ${tag}`);
    const payload = icns.subarray(off + 8, off + size);
    if (tag === 'TOC ') {
      seen.set(tag, payload.length / 8);
    } else {
      assert.deepEqual([...payload.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${tag} PNG`);
      seen.set(tag, [payload.readUInt32BE(16), payload.readUInt32BE(20)]);
    }
    off += size;
  }
  assert.equal(off, icns.length);
  assert.deepEqual(seen.get('ic07'), [128, 128]);
  assert.deepEqual(seen.get('ic08'), [256, 256]);
  assert.deepEqual(seen.get('ic09'), [512, 512]);
  assert.deepEqual(seen.get('ic10'), [1024, 1024]);
  assert.ok((seen.get('TOC ') as number) >= 10);
});

test('mpv.lock.json pins valid SHA-256 digests and GPL/MoltenVK license files are present', () => {
  const lock = JSON.parse(readFileSync(join(DESKTOP_ROOT, 'mpv.lock.json'), 'utf8'));
  assert.equal(lock.schemaVersion, 1);
  assert.equal(lock.mpv.license, 'GPL-2.0-or-later');
  assert.equal(lock.moltenvk.license, 'Apache-2.0');
  const hex64 = /^[a-f0-9]{64}$/;
  for (const entry of [
    lock.mpv.source,
    lock.mpv.platforms['windows-x64'],
    lock.mpv.platforms['macos-arm64'],
    lock.moltenvk.source,
    lock.moltenvk.macos,
  ]) {
    assert.match(entry.url, /^https:\/\//);
    assert.match(entry.sha256, hex64);
    assert.ok(Number.isSafeInteger(entry.size) && entry.size > 0);
  }

  const licDir = join(TAURI_ROOT, 'licenses');
  assert.ok(readFileSync(join(licDir, 'GPL-2.0.txt'), 'utf8').includes('GNU GENERAL PUBLIC LICENSE'));
  assert.ok(readFileSync(join(licDir, 'MPV-Copyright.txt'), 'utf8').includes('mpv'));
  assert.ok(readFileSync(join(licDir, 'MoltenVK-LICENSE.txt'), 'utf8').includes('Apache License'));
  const notice = readFileSync(join(licDir, 'NOTICE.md'), 'utf8');
  assert.ok(notice.includes('GPL-2.0-or-later') && notice.includes('MoltenVK'));
});

test('scripts/package-desktop.py overlays, signing hooks, staging, verification, and source-offer work offline', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'portico-desktop-pkg-test-'));
  try {
    // 1. Tauri config overlays (with and without Azure Trusted Signing configured)
    const winUnsigned = join(tmp, 'win-unsigned.json');
    execFileSync(PYTHON, [PACKAGER, 'tauri-config-overlay', '--platform', 'windows-x64', '--out', winUnsigned], {
      env: {...process.env, AZURE_SIGNING_ENDPOINT: '', AZURE_SIGNING_ACCOUNT: '', AZURE_SIGNING_CERT_PROFILE: ''},
    });
    assert.deepEqual(JSON.parse(readFileSync(winUnsigned, 'utf8')), {bundle: {resources: {'mpv/': 'mpv/'}}});

    const winSigned = join(tmp, 'win-signed.json');
    execFileSync(PYTHON, [PACKAGER, 'tauri-config-overlay', '--platform', 'windows-x64', '--out', winSigned], {
      env: {
        ...process.env,
        AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net/',
        AZURE_SIGNING_ACCOUNT: 'portico-signing',
        AZURE_SIGNING_CERT_PROFILE: 'portico-desktop',
      },
    });
    const signedCfg = JSON.parse(readFileSync(winSigned, 'utf8'));
    assert.deepEqual(signedCfg.bundle.resources, {'mpv/': 'mpv/'});
    assert.ok(signedCfg.bundle.windows.signCommand.args.includes('%1'));

    const linuxOverlay = join(tmp, 'linux.json');
    execFileSync(PYTHON, [PACKAGER, 'tauri-config-overlay', '--platform', 'linux-x64', '--out', linuxOverlay]);
    assert.deepEqual(JSON.parse(readFileSync(linuxOverlay, 'utf8')), {});

    // 2. Graceful unsigned skips & configured dry-run hooks
    const fakeExe = join(tmp, 'Portico.exe');
    writeFileSync(fakeExe, 'stub');
    execFileSync(PYTHON, [PACKAGER, 'sign-windows', '--paths', fakeExe], {
      env: {...process.env, AZURE_SIGNING_ENDPOINT: '', AZURE_SIGNING_ACCOUNT: '', AZURE_SIGNING_CERT_PROFILE: ''},
    });
    const winDryOidc = execFileSync(PYTHON, [PACKAGER, 'sign-windows', '--dry-run', '--paths', fakeExe], {
      env: {
        ...process.env,
        AZURE_CLIENT_SECRET: '',
        AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net/',
        AZURE_SIGNING_ACCOUNT: 'portico-signing',
        AZURE_SIGNING_CERT_PROFILE: 'portico-desktop',
      },
      encoding: 'utf8',
    });
    const oidcMatch = winDryOidc.match(/metadata=(\{.*\}) targets=/);
    assert.ok(oidcMatch, `expected dry-run metadata JSON in: ${winDryOidc}`);
    const oidcMeta = JSON.parse(oidcMatch[1]);
    assert.equal(oidcMeta.Endpoint, 'https://eus.codesigning.azure.net');
    assert.equal(oidcMeta.CodeSigningAccountName, 'portico-signing');
    assert.equal(oidcMeta.CertificateProfileName, 'portico-desktop');
    assert.deepEqual(oidcMeta.ExcludeCredentials, [
      'ManagedIdentityCredential',
      'WorkloadIdentityCredential',
      'InteractiveBrowserCredential',
      'VisualStudioCredential',
      'VisualStudioCodeCredential',
      'SharedTokenCacheCredential',
      'AzurePowerShellCredential',
      'AzureDeveloperCliCredential',
    ]);

    // Verify locate_azure_dlib prefers Microsoft.ArtifactSigning.Client* over legacy Microsoft.Trusted.Signing.Client*
    const dlibRoot = join(tmp, 'dlib-search');
    const legacyDlib = join(dlibRoot, 'Microsoft.Trusted.Signing.Client.1.0.50/bin/x64/Azure.CodeSigning.Dlib.dll');
    const artifactDlib = join(dlibRoot, 'Microsoft.ArtifactSigning.Client.1.0.151/bin/x64/Azure.CodeSigning.Dlib.dll');
    mkdirSync(join(dlibRoot, 'Microsoft.Trusted.Signing.Client.1.0.50/bin/x64'), {recursive: true});
    writeFileSync(legacyDlib, 'legacy');
    const locateCheck = `
import importlib.util, pathlib
spec = importlib.util.spec_from_file_location('pkg_desktop', ${JSON.stringify(PACKAGER)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert pathlib.Path(mod.locate_azure_dlib({}, search_roots=[${JSON.stringify(dlibRoot)}])) == pathlib.Path(${JSON.stringify(legacyDlib)})
art = pathlib.Path(${JSON.stringify(artifactDlib)})
art.parent.mkdir(parents=True, exist_ok=True)
art.write_text('artifact')
assert pathlib.Path(mod.locate_azure_dlib({}, search_roots=[${JSON.stringify(dlibRoot)}])) == art
try:
    mod.locate_azure_dlib({}, search_roots=[${JSON.stringify(join(tmp, 'empty-dlib'))}])
    raise AssertionError('expected SystemExit')
except SystemExit as exc:
    assert 'Microsoft.ArtifactSigning.Client' in str(exc), str(exc)
`;
    execFileSync(PYTHON, ['-c', locateCheck]);

    const winDrySecret = execFileSync(PYTHON, [PACKAGER, 'sign-windows', '--dry-run', '--paths', fakeExe], {
      env: {
        ...process.env,
        AZURE_CLIENT_SECRET: 'test-client-secret',
        AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net/',
        AZURE_SIGNING_ACCOUNT: 'portico-signing',
        AZURE_SIGNING_CERT_PROFILE: 'portico-desktop',
      },
      encoding: 'utf8',
    });
    const secretMatch = winDrySecret.match(/metadata=(\{.*\}) targets=/);
    assert.ok(secretMatch, `expected dry-run metadata JSON in: ${winDrySecret}`);
    const secretMeta = JSON.parse(secretMatch[1]);
    assert.equal(secretMeta.Endpoint, 'https://eus.codesigning.azure.net');
    assert.equal('ExcludeCredentials' in secretMeta, false);

    const fakeApp = join(tmp, 'Portico.app');
    mkdirSync(join(fakeApp, 'Contents/Resources/mpv/lib'), {recursive: true});
    writeFileSync(join(fakeApp, 'Contents/Resources/mpv/mpv'), 'stub');
    writeFileSync(join(fakeApp, 'Contents/Resources/mpv/lib/libMoltenVK.dylib'), 'stub');
    execFileSync(PYTHON, [PACKAGER, 'sign-macos', '--app', fakeApp, '--dry-run'], {
      env: {...process.env, PORTICO_MACOS_SIGNING_IDENTITY: ''},
    });
    const macDry = execFileSync(PYTHON, [PACKAGER, 'sign-macos', '--app', fakeApp, '--dry-run'], {
      env: {...process.env, PORTICO_MACOS_SIGNING_IDENTITY: 'Developer ID Application: Test (TEAM)'},
      encoding: 'utf8',
    });
    assert.ok(macDry.includes('dylibs=1') && macDry.includes('mpv=True'));

    // 3. Offline stage-mpv + verify-staged + tamper detection + source-offer using synthetic cache fixtures
    const cacheDir = join(tmp, 'cache');
    mkdirSync(cacheDir, {recursive: true});
    const gplBytes = readFileSync(join(TAURI_ROOT, 'licenses/GPL-2.0.txt'));
    const mvkLicBytes = readFileSync(join(TAURI_ROOT, 'licenses/MoltenVK-LICENSE.txt'));
    const fixtureScript = `
import io, json, pathlib, tarfile, zipfile, hashlib
cache = pathlib.Path(${JSON.stringify(cacheDir)})
gpl = pathlib.Path(${JSON.stringify(join(TAURI_ROOT, 'licenses/GPL-2.0.txt'))}).read_bytes()
mvk_lic = pathlib.Path(${JSON.stringify(join(TAURI_ROOT, 'licenses/MoltenVK-LICENSE.txt'))}).read_bytes()

def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()

win_zip = cache / 'mpv-win.zip'
with zipfile.ZipFile(win_zip, 'w') as z:
    z.writestr('mpv.exe', b'MZfake-mpv-exe')
    z.writestr('LICENSE.GPL', gpl)

inner = io.BytesIO()
with tarfile.open(fileobj=inner, mode='w:gz') as tf:
    for name, data in [
        ('mpv.app/Contents/MacOS/mpv', b'fake-mac-mpv'),
        ('mpv.app/Contents/MacOS/lib/libavcodec.63.dylib', b'fake-avcodec'),
        ('mpv.app/Contents/MacOS/lib/.gitkeep', b''),
    ]:
        info = tarfile.TarInfo(name); info.size = len(data)
        tf.addfile(info, io.BytesIO(data))
mac_zip = cache / 'mpv-mac.zip'
with zipfile.ZipFile(mac_zip, 'w') as z:
    z.writestr('mpv.tar.gz', inner.getvalue())

mvk_tar = cache / 'mvk.tar'
with tarfile.open(mvk_tar, 'w') as tf:
    for name, data in [
        ('MoltenVK/MoltenVK/dynamic/dylib/macOS/libMoltenVK.dylib', b'fake-moltenvk'),
        ('MoltenVK/LICENSE', mvk_lic),
    ]:
        info = tarfile.TarInfo(name); info.size = len(data)
        tf.addfile(info, io.BytesIO(data))

mpv_src = cache / 'mpv-0.42.0.tar.gz'
mpv_src.write_bytes(b'fake-mpv-source-tarball')
mvk_src = cache / 'MoltenVK-1.4.2.tar.gz'
mvk_src.write_bytes(b'fake-moltenvk-source-tarball')

lock = {
  'schemaVersion': 1,
  'mpv': {
    'version': '0.42.0',
    'tag': 'v0.42.0',
    'license': 'GPL-2.0-or-later',
    'source': {'file': mpv_src.name, 'url': 'https://example.invalid/mpv.tar.gz', 'sha256': sha(mpv_src), 'size': mpv_src.stat().st_size},
    'platforms': {
      'windows-x64': {'file': win_zip.name, 'url': 'https://example.invalid/win.zip', 'sha256': sha(win_zip), 'size': win_zip.stat().st_size, 'binaryMember': 'mpv.exe', 'licenseMember': 'LICENSE.GPL'},
      'macos-arm64': {'file': mac_zip.name, 'url': 'https://example.invalid/mac.zip', 'sha256': sha(mac_zip), 'size': mac_zip.stat().st_size, 'innerTarMember': 'mpv.tar.gz', 'binaryMember': 'mpv.app/Contents/MacOS/mpv', 'libPrefix': 'mpv.app/Contents/MacOS/lib/'},
    },
  },
  'moltenvk': {
    'version': '1.4.2',
    'tag': 'v1.4.2',
    'license': 'Apache-2.0',
    'source': {'file': mvk_src.name, 'url': 'https://example.invalid/mvk-src.tar.gz', 'sha256': sha(mvk_src), 'size': mvk_src.stat().st_size},
    'macos': {'file': mvk_tar.name, 'url': 'https://example.invalid/mvk.tar', 'sha256': sha(mvk_tar), 'size': mvk_tar.stat().st_size, 'dylibMember': 'MoltenVK/MoltenVK/dynamic/dylib/macOS/libMoltenVK.dylib', 'licenseMember': 'MoltenVK/LICENSE'},
  },
}
(cache / 'lock.json').write_text(json.dumps(lock))
`;
    execFileSync(PYTHON, ['-c', fixtureScript]);
    const lockFile = join(cacheDir, 'lock.json');

    const stageWin = join(tmp, 'stage-win');
    execFileSync(PYTHON, [PACKAGER, 'stage-mpv', '--platform', 'windows-x64', '--dest', stageWin, '--lock', lockFile, '--cache-dir', cacheDir]);
    execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin]);
    assert.deepEqual(readFileSync(join(stageWin, 'LICENSES/GPL-2.0.txt')), gplBytes);

    // Tampering with a staged file must fail verify-staged.
    writeFileSync(join(stageWin, 'mpv.exe'), 'tampered');
    assert.throws(() =>
      execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin], {stdio: 'pipe'}),
    );

    const stageMac = join(tmp, 'stage-mac');
    execFileSync(PYTHON, [PACKAGER, 'stage-mpv', '--platform', 'macos-arm64', '--dest', stageMac, '--lock', lockFile, '--cache-dir', cacheDir, '--skip-macos-tools']);
    execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'macos-arm64', '--dest', stageMac]);
    assert.deepEqual(readFileSync(join(stageMac, 'LICENSES/MoltenVK-LICENSE.txt')), mvkLicBytes);
    assert.ok(!existsSync(join(stageMac, 'lib/.gitkeep')), 'skips dotfiles when staging dylibs');

    const srcOut = join(tmp, 'source-out');
    execFileSync(PYTHON, [PACKAGER, 'source-offer', '--platform', 'macos-arm64', '--out-dir', srcOut, '--lock', lockFile, '--cache-dir', cacheDir]);
    const tarFile = join(srcOut, 'portico-desktop-mpv-macos-arm64-source-v0.42.0.tar');
    assert.ok(existsSync(tarFile));
    const expectedHash = createHash('sha256').update(readFileSync(tarFile)).digest('hex');
    assert.equal(readFileSync(`${tarFile}.sha256`, 'utf8').trim(), `${expectedHash}  portico-desktop-mpv-macos-arm64-source-v0.42.0.tar`);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});

test('refresh_staged_mpv_manifest updates post-signing windows-x64 manifest and ignores non-manifest dirs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'portico-desktop-refresh-test-'));
  try {
    const cacheDir = join(tmp, 'cache');
    mkdirSync(cacheDir, {recursive: true});
    const fixtureScript = `
import hashlib, json, pathlib, zipfile
cache = pathlib.Path(${JSON.stringify(cacheDir)})
gpl = pathlib.Path(${JSON.stringify(join(TAURI_ROOT, 'licenses/GPL-2.0.txt'))}).read_bytes()
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
win_zip = cache / 'mpv-win.zip'
with zipfile.ZipFile(win_zip, 'w') as z:
    z.writestr('mpv.exe', b'MZunsigned-mpv-exe')
    z.writestr('LICENSE.GPL', gpl)
mpv_src = cache / 'mpv-0.42.0.tar.gz'
mpv_src.write_bytes(b'fake-mpv-source-tarball')
lock = {
  'schemaVersion': 1,
  'mpv': {
    'version': '0.42.0',
    'tag': 'v0.42.0',
    'license': 'GPL-2.0-or-later',
    'source': {'file': mpv_src.name, 'url': 'https://example.invalid/mpv.tar.gz', 'sha256': sha(mpv_src), 'size': mpv_src.stat().st_size},
    'platforms': {
      'windows-x64': {'file': win_zip.name, 'url': 'https://example.invalid/win.zip', 'sha256': sha(win_zip), 'size': win_zip.stat().st_size, 'binaryMember': 'mpv.exe', 'licenseMember': 'LICENSE.GPL'},
    },
  },
}
(cache / 'lock.json').write_text(json.dumps(lock))
`;
    execFileSync(PYTHON, ['-c', fixtureScript]);

    const stageWin = join(tmp, 'stage-win');
    execFileSync(PYTHON, [
      PACKAGER,
      'stage-mpv',
      '--platform',
      'windows-x64',
      '--dest',
      stageWin,
      '--lock',
      join(cacheDir, 'lock.json'),
      '--cache-dir',
      cacheDir,
    ]);
    execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin]);

    const manifestPath = join(stageWin, 'manifest.json');
    const beforeManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(beforeManifest.signed, undefined);
    const beforeMpv = beforeManifest.files.find((f: {path: string}) => f.path === 'mpv.exe');
    assert.ok(beforeMpv);

    // Simulate in-place Authenticode signing modifying mpv.exe bytes and size.
    const signedBytes = Buffer.from('MZunsigned-mpv-exe-plus-authenticode-pkcs7-signature-blob');
    writeFileSync(join(stageWin, 'mpv.exe'), signedBytes);
    assert.throws(() =>
      execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin], {stdio: 'pipe'}),
    );

    // Non-manifest and unrelated-manifest directories must be left completely untouched.
    const noManifestDir = join(tmp, 'no-manifest');
    mkdirSync(noManifestDir, {recursive: true});
    writeFileSync(join(noManifestDir, 'portico-desktop.exe'), 'exe');

    const unrelatedDir = join(tmp, 'unrelated-manifest');
    mkdirSync(unrelatedDir, {recursive: true});
    const unrelatedContent = '{"name":"unrelated","schemaVersion":1,"platform":"linux-x64"}\n';
    writeFileSync(join(unrelatedDir, 'manifest.json'), unrelatedContent);

    const invalidJsonDir = join(tmp, 'invalid-manifest');
    mkdirSync(invalidJsonDir, {recursive: true});
    const invalidContent = 'not-json';
    writeFileSync(join(invalidJsonDir, 'manifest.json'), invalidContent);

    const refreshScript = `
import importlib.util, pathlib
spec = importlib.util.spec_from_file_location('pkg_desktop', ${JSON.stringify(PACKAGER)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.refresh_staged_mpv_manifest(pathlib.Path(${JSON.stringify(stageWin)})) is True
assert mod.refresh_staged_mpv_manifest(pathlib.Path(${JSON.stringify(noManifestDir)})) is False
assert mod.refresh_staged_mpv_manifest(pathlib.Path(${JSON.stringify(unrelatedDir)})) is False
assert mod.refresh_staged_mpv_manifest(pathlib.Path(${JSON.stringify(invalidJsonDir)})) is False
`;
    const refreshOut = execFileSync(PYTHON, ['-c', refreshScript], {encoding: 'utf8'});
    assert.ok(refreshOut.includes('[package-desktop] refreshed signed manifest '), `expected refresh log in: ${refreshOut}`);

    const afterManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(afterManifest.signed, true);
    const afterMpv = afterManifest.files.find((f: {path: string}) => f.path === 'mpv.exe');
    assert.ok(afterMpv);
    assert.equal(afterMpv.size, signedBytes.length);
    assert.equal(afterMpv.sha256, createHash('sha256').update(signedBytes).digest('hex'));
    assert.notEqual(afterMpv.sha256, beforeMpv.sha256);
    assert.notEqual(afterMpv.size, beforeMpv.size);

    execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin]);

    assert.equal(existsSync(join(noManifestDir, 'manifest.json')), false);
    assert.equal(readFileSync(join(unrelatedDir, 'manifest.json'), 'utf8'), unrelatedContent);
    assert.equal(readFileSync(join(invalidJsonDir, 'manifest.json'), 'utf8'), invalidContent);

    // Also verify sign_windows invokes refresh_staged_mpv_manifest after verifying a signed file.
    const resignedBytes = Buffer.from('MZunsigned-mpv-exe-plus-second-authenticode-signature');
    const signWindowsScript = `
import importlib.util, pathlib
spec = importlib.util.spec_from_file_location('pkg_desktop', ${JSON.stringify(PACKAGER)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.locate_signtool = lambda: 'signtool.exe'
mod.locate_azure_dlib = lambda: 'Azure.CodeSigning.Dlib.dll'
calls = []
def fake_run_cmd(cmd, cwd=None, env=None):
    calls.append(cmd)
    if cmd[1] == 'sign':
        pathlib.Path(cmd[-1]).write_bytes(${JSON.stringify(resignedBytes.toString('utf8'))}.encode('utf-8'))
mod.run_cmd = fake_run_cmd
rc = mod.sign_windows([pathlib.Path(${JSON.stringify(join(stageWin, 'mpv.exe'))})])
assert rc == 0
assert [c[1] for c in calls] == ['sign', 'verify']
`;
    execFileSync(PYTHON, ['-c', signWindowsScript], {
      env: {
        ...process.env,
        AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net/',
        AZURE_SIGNING_ACCOUNT_NAME: 'portico-signing',
        AZURE_SIGNING_CERT_PROFILE: 'portico-desktop',
      },
    });
    const resignedManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(resignedManifest.signed, true);
    const resignedMpv = resignedManifest.files.find((f: {path: string}) => f.path === 'mpv.exe');
    assert.equal(resignedMpv.size, resignedBytes.length);
    assert.equal(resignedMpv.sha256, createHash('sha256').update(resignedBytes).digest('hex'));
    execFileSync(PYTHON, [PACKAGER, 'verify-staged', '--platform', 'windows-x64', '--dest', stageWin]);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});
