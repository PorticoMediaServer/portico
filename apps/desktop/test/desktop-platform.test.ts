import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {desktopInstallationIdentity, desktopSettingsPlatform, detectDesktopOs, withDesktopIdentity, type StorageLike} from '../src/desktop-platform.ts';
import {withDesktopMpv} from '../src/mpv-player.ts';
import {rewriteDesktopIndexHtml} from '../scripts/csp-html.mjs';

function memoryStorage(): StorageLike & {data: Map<string, string>} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

test('detectDesktopOs identifies Windows, macOS, and Linux accurately', () => {
  assert.deepEqual(detectDesktopOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32'), {os: 'windows', label: 'Windows'});
  assert.deepEqual(detectDesktopOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel'), {os: 'macos', label: 'macOS'});
  assert.deepEqual(detectDesktopOs('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64'), {os: 'linux', label: 'Linux'});
});

test('desktopInstallationIdentity reports Portico Desktop, real OS, app version, and refuses corrupt IDs', () => {
  const storage = memoryStorage();
  const id = desktopInstallationIdentity('0.0.42', {
    storage,
    system: {os: 'macos', label: 'macOS'},
    makeId: () => '12345678-1234-4123-8123-1234567890ab',
  });
  assert.equal(id.app, 'Portico Desktop');
  assert.equal(id.platform, 'macos');
  assert.equal(id.name, 'Portico Desktop on macOS');
  assert.equal(id.appVersion, '0.0.42');
  assert.equal(id.installationId, '12345678-1234-4123-8123-1234567890ab');

  // Reuses persisted installation ID on subsequent launches.
  const second = desktopInstallationIdentity('0.0.43', {
    storage,
    system: {os: 'macos', label: 'macOS'},
    makeId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
  assert.equal(second.installationId, id.installationId);

  // Refuses damaged persisted installation ID.
  storage.data.set('portico.profile-installation.v1', 'bad');
  assert.throws(() => desktopInstallationIdentity('0.0.43', {storage, system: {os: 'macos', label: 'macOS'}}));
});

test('desktopSettingsPlatform exposes desktop environment, local device settings, and downloads folder door', async () => {
  const storage = memoryStorage();
  const calls: string[] = [];
  const invoke = async <T,>(cmd: string) => {
    calls.push(cmd);
    if (cmd === 'downloads_storage') return {freeBytes: 123_456} as T;
    return undefined as T;
  };
  const identity = {
    installationId: '12345678-1234-4123-8123-1234567890ab',
    name: 'Portico Desktop on Linux',
    platform: 'linux',
    app: 'Portico Desktop',
    appVersion: '0.0.7',
  };
  const platform = desktopSettingsPlatform(invoke, 'linux', {storage, getIdentity: () => identity});
  assert.deepEqual(platform.environment, {platform: 'desktop', os: 'linux'});
  assert.deepEqual(platform.device?.getSnapshot().facts, {
    name: {value: 'Portico Desktop on Linux', readOnly: true},
    appVersion: '0.0.7',
  });
  await platform.device?.apply?.('1', {lossNotices: false}, new AbortController().signal);
  assert.equal(platform.device?.getSnapshot().document?.values.lossNotices, false);
  assert.equal(platform.device?.getSnapshot().document?.revision, '2');

  const dl = platform.bindDownloads!({authority: 'local', serverId: 'srv_1', accountId: 'acc_1', profileId: 'prf_1', sessionFamilyId: 'fam_1'}, () => true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dl.getSnapshot().freeBytes, 123_456);
  await dl.open(new AbortController().signal);
  assert.ok(calls.includes('downloads_open_folder'));
  dl.dispose();
});

test('withDesktopIdentity stamps desktop form and app onto capability documents and survives withDesktopMpv', () => {
  const base = {version: 2, client: {family: 'chromium', form: 'browser', platform: 'web', os: 'linux', app: 'Portico Web', appVersion: ''}, engines: {native: {evidence: 'probed'}}} as never;
  const stamped = withDesktopIdentity(base, 'windows', '0.0.9');
  assert.equal(stamped.client.form, 'desktop');
  assert.equal(stamped.client.platform, 'windows');
  assert.equal(stamped.client.os, 'windows');
  assert.equal(stamped.client.app, 'Portico Desktop');
  assert.equal(stamped.client.appVersion, '0.0.9');
  const withMpv = withDesktopMpv(stamped);
  assert.equal(withMpv.client.app, 'Portico Desktop', 'withDesktopMpv preserves desktop identity app name');
  assert.equal(withMpv.client.platform, 'windows');
  assert.equal(withMpv.client.os, 'windows');
  assert.equal(withMpv.client.appVersion, '0.0.9');
});

test('rewriteDesktopIndexHtml rewrites only <style nonce> and preserves <meta name="portico-style-nonce">', () => {
  const input = [
    '<meta name="portico-style-nonce" content="__PORTICO_STYLE_NONCE__" />',
    '<style nonce="__PORTICO_STYLE_NONCE__">body { margin: 0; }</style>',
  ].join('\n');
  const output = rewriteDesktopIndexHtml(input);
  assert.ok(output.includes('<meta name="portico-style-nonce" content="__PORTICO_STYLE_NONCE__" />'), 'meta tag must keep original placeholder');
  assert.ok(output.includes('<style nonce="__TAURI_STYLE_NONCE__">'), 'style nonce attribute becomes Tauri token');
});

test('Tauri CSP allows style-src-attr unsafe-inline and capabilities/default.json is configured', () => {
  const conf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const csp: string = conf.app.security.csp;
  assert.ok(csp.includes("style-src 'self'"), 'keeps strict style-src for <style> elements');
  assert.ok(csp.includes("style-src-attr 'unsafe-inline'"), 'allows React inline style attributes');

  const cap = JSON.parse(readFileSync(new URL('../src-tauri/capabilities/default.json', import.meta.url), 'utf8'));
  assert.equal(cap.identifier, 'default');
  assert.deepEqual(cap.windows, ['main']);
  assert.ok(cap.permissions.includes('core:default'));

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(typeof pkg.scripts['build:release'] === 'string' && pkg.scripts['build:release'].includes('--release'));
});

test('desktopSettingsPlatform rejects prototype keys and ignores corrupt prototype properties in storage', async () => {
  const storage = memoryStorage();
  storage.data.set('portico.desktop.device-settings.v1', '{"revision":2,"values":{"toString":"bad","lossNotices":false}}');
  const invoke = async <T,>() => undefined as T;
  const platform = desktopSettingsPlatform(invoke, 'linux', {storage, getIdentity: () => undefined});
  const snap = platform.device!.getSnapshot();
  assert.equal(snap.document?.values.lossNotices, false);
  assert.equal(Object.hasOwn(snap.document!.values, 'toString'), false);
  await assert.rejects(
    () => platform.device!.apply!('2', {toString: 'evil'} as never, new AbortController().signal),
    /Unknown device setting/,
  );
});
