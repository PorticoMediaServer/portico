#!/usr/bin/env node
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';

// Machine-readable release asset and channel manifest attached to each GitHub Release.
// The server's built-in update checker (server/internal/updates) queries GitHub's
// /releases/latest API directly; this manifest is the stable index of release assets.
// unsealed: an internal NOT-FOR-USE build. Its channels list no build and signed is false.
const [version, repository = 'PorticoMediaServer/portico', mode = ''] = process.argv.slice(2);
if (mode !== '' && mode !== 'sealed' && mode !== 'unsealed') {
  throw new Error('The third argument must be sealed, unsealed, or omitted.');
}
const unsealed = mode === 'unsealed', suffix = unsealed ? '-UNSEALED-NOT-FOR-USE' : '';
const semverRe = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
if (!semverRe.test(version ?? '')) throw new Error('A semantic version is required.');
if (!unsealed && /^0\.0\./.test(version)) {
  throw new Error('0.0.x internal and proof builds must use unsealed mode.');
}
const tag = `v${version}`;
const base = `https://github.com/${repository}/releases/download/${tag}`;
const assets = {
  windowsX64: `Portico-Media-Server-Windows-x64-Setup${suffix}.exe`,
  windowsX64Portable: `Portico-Media-Server-Windows-x64-Portable${suffix}.zip`,
  macosArm64: `Portico-Media-Server-macOS-arm64${suffix}.pkg`,
  macosArm64DiskImage: `Portico-Media-Server-macOS-arm64${suffix}.dmg`,
  linuxX64Archive: `portico-media-server-linux-x64${suffix}.tar.gz`,
  linuxArm64Archive: `portico-media-server-linux-arm64${suffix}.tar.gz`,
  linuxX64Deb: `portico-media-server-linux-x64${suffix}.deb`,
  linuxArm64Deb: `portico-media-server-linux-arm64${suffix}.deb`,
  linuxX64Rpm: `portico-media-server-linux-x64${suffix}.rpm`,
  linuxArm64Rpm: `portico-media-server-linux-arm64${suffix}.rpm`,
};
const prerelease = version.includes('-') ? version.slice(version.indexOf('-') + 1).toLowerCase() : '';
const channel = !prerelease ? 'stable' : prerelease.includes('nightly') ? 'nightly' : 'beta';
const manifest = {
  schemaVersion: 1,
  channel,
  version,
  tag,
  channels: {[channel]: unsealed ? [] : [{version, channel, url: `https://github.com/${repository}/releases/tag/${tag}`}]},
  signed: !unsealed,
  automaticInstallationAllowed: !unsealed,
  ...(unsealed ? {warning: 'Internal build, NOT FOR USE: unsealed. Never offered as an update.'} : {}),
  assets: Object.fromEntries(Object.entries(assets).map(([key, name]) => [key, {name, url: `${base}/${name}`}])),
};
const outputPath = process.env.PORTICO_UPDATE_MANIFEST_OUT || 'dist/portico-update-manifest.json';
mkdirSync(dirname(outputPath), {recursive: true});
writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
