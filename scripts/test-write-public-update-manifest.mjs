#!/usr/bin/env node
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

const script = resolve(new URL('./write-public-update-manifest.mjs', import.meta.url).pathname);

function run(args, dir) {
  const out = join(dir, 'portico-update-manifest.json');
  execFileSync(process.execPath, [script, ...args], {
    env: {...process.env, PORTICO_UPDATE_MANIFEST_OUT: out},
    stdio: 'pipe',
  });
  return JSON.parse(readFileSync(out, 'utf8'));
}

test('sealed 0.1.0 manifest has signed=true, clean filenames, and no dead windowsArm64 assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portico-update-manifest-'));
  try {
    const manifest = run(['0.1.0', 'PorticoMediaServer/portico'], dir);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.channel, 'stable');
    assert.equal(manifest.version, '0.1.0');
    assert.equal(manifest.tag, 'v0.1.0');
    assert.equal(manifest.signed, true);
    assert.equal(manifest.automaticInstallationAllowed, true);
    assert.equal('warning' in manifest, false);
    assert.deepEqual(manifest.channels, {
      stable: [{version: '0.1.0', channel: 'stable', url: 'https://github.com/PorticoMediaServer/portico/releases/tag/v0.1.0'}],
    });
    assert.equal('windowsArm64' in manifest.assets, false);
    assert.equal('windowsArm64Portable' in manifest.assets, false);
    assert.equal(manifest.assets.windowsX64.name, 'Portico-Media-Server-Windows-x64-Setup.exe');
    assert.equal(manifest.assets.windowsX64Portable.name, 'Portico-Media-Server-Windows-x64-Portable.zip');
    assert.equal(manifest.assets.macosArm64.name, 'Portico-Media-Server-macOS-arm64.pkg');
    assert.equal(manifest.assets.macosArm64DiskImage.name, 'Portico-Media-Server-macOS-arm64.dmg');
    for (const entry of Object.values(manifest.assets)) {
      assert.equal(entry.name.includes('UNSEALED-NOT-FOR-USE'), false, entry.name);
      assert.ok(entry.url.startsWith('https://github.com/PorticoMediaServer/portico/releases/download/v0.1.0/'));
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('sealed prerelease uses beta channel and signed=true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portico-update-manifest-'));
  try {
    const manifest = run(['0.1.0-beta.1', 'PorticoMediaServer/portico', 'sealed'], dir);
    assert.equal(manifest.channel, 'beta');
    assert.equal(manifest.signed, true);
    assert.equal(manifest.automaticInstallationAllowed, true);
    assert.equal(manifest.channels.beta.length, 1);
    assert.equal(manifest.channels.beta[0].version, '0.1.0-beta.1');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('sealed nightly prerelease uses nightly channel, signed=true, and automaticInstallationAllowed=true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portico-update-manifest-'));
  try {
    const manifest = run(['0.1.0-nightly.1', 'PorticoMediaServer/portico', 'sealed'], dir);
    assert.equal(manifest.channel, 'nightly');
    assert.equal(manifest.signed, true);
    assert.equal(manifest.automaticInstallationAllowed, true);
    assert.equal(manifest.channels.nightly.length, 1);
    assert.equal(manifest.channels.nightly[0].version, '0.1.0-nightly.1');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('unsealed 0.0.x manifest lists no channel builds, signed=false, and UNSEALED suffix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portico-update-manifest-'));
  try {
    const manifest = run(['0.0.2', 'PorticoMediaServer/portico', 'unsealed'], dir);
    assert.equal(manifest.signed, false);
    assert.equal(manifest.automaticInstallationAllowed, false);
    assert.deepEqual(manifest.channels, {stable: []});
    assert.match(manifest.warning, /NOT FOR USE/);
    assert.equal(manifest.assets.windowsX64.name, 'Portico-Media-Server-Windows-x64-Setup-UNSEALED-NOT-FOR-USE.exe');
    assert.equal('windowsArm64' in manifest.assets, false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('refuses sealed mode for 0.0.x internal/proof versions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portico-update-manifest-'));
  try {
    assert.throws(() => run(['0.0.1', 'PorticoMediaServer/portico'], dir));
    assert.throws(() => run(['0.0.0', 'PorticoMediaServer/portico', 'sealed'], dir));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
