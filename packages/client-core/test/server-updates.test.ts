import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkServerUpdates,
  installServerUpdate,
  isUpdateApplyActive,
  latestVersionLine,
  parseServerUpdates,
  readServerUpdates,
  updateApplyStatusText,
  updatePillShown,
  updatePlatformHintKey,
} from '../src/server-admin/server-updates.ts';
import {SettingsUpdatesSource} from '../src/server-admin/updates-source.ts';
import {createManualScheduler} from '../src/timer.ts';

test('the Update pill reads the rebuilt server\'s answer and is on only when a newer build is out', async () => {
  const paths: string[] = [];
  const api = {request: async <T,>(path: string, method = 'GET'): Promise<T> => {paths.push(`${method} ${path}`); return {version: '3.0.0', newer: true, install: 'docker', channel: 'stable', canSelfUpdate: false, apply: {phase: 'idle'}} as T;}};
  const parsed = await readServerUpdates(api);
  assert.equal(updatePillShown(parsed), true);
  assert.equal(parsed.channel, 'stable');
  assert.equal(parsed.canSelfUpdate, false);
  assert.deepEqual(parsed.apply, {phase: 'idle'});
  assert.deepEqual(paths, ['GET /v1/admin/updates']);
  assert.equal(updatePillShown({version: '3.0.0', newer: false, install: 'docker'}), false);
  // Unknown shapes leave the pill off rather than failing.
  for (const other of [{channel: 'stable', updateAvailable: true}, null, 'newer', {newer: 'yes'}]) assert.equal(updatePillShown(other), false);
});

test('the Latest version line says the server\'s own words for a failed check, the newer build when one is out, else up to date', async () => {
  const t = (id: string, values?: Record<string, string>) => values ? `${id}:${values.version}` : id;
  assert.equal(latestVersionLine({version: '3.0.0', newer: false, install: 'docker', error: 'The release feed did not answer.'}, t), 'The release feed did not answer.');
  assert.equal(latestVersionLine({version: '3.0.0', newer: true, install: 'docker', newest: {version: '3.1.0'}}, t), 'next.dashboard.updateAvailable:3.1.0');
  assert.equal(latestVersionLine({version: '3.0.0', newer: true, install: 'docker'}, t), 'web.maintenance.updateAvailable');
  assert.equal(latestVersionLine({version: '3.0.0', newer: false, install: 'docker'}, t), '');
  assert.equal(latestVersionLine({version: '3.0.0', newer: false, install: 'docker', checkedAt: '2026-11-13T15:00:00Z'}, t), 'web.maintenance.upToDate');
  // Check now and install each hit their own admin routes.
  const sent: string[] = [];
  const api = {request: async <T,>(path: string, method = 'GET'): Promise<T> => {sent.push(`${method} ${path}`); return {version: '3.0.0', newer: true, install: 'macos', channel: 'nightly', canSelfUpdate: true, apply: {phase: 'downloading', progress: 12, targetVersion: '3.1.0'}} as T;}};
  await checkServerUpdates(api);
  const started = await installServerUpdate(api);
  assert.deepEqual(sent, ['POST /v1/admin/updates/check', 'POST /v1/admin/updates/install']);
  assert.equal(started.channel, 'nightly');
  assert.equal(started.canSelfUpdate, true);
  assert.deepEqual(started.apply, {phase: 'downloading', progress: 12, targetVersion: '3.1.0'});
});

test('parseServerUpdates, platform hints, and apply status formatting cover every apply phase', () => {
  const parsed = parseServerUpdates({
    version: '1.0.0',
    newer: true,
    install: 'windows',
    channel: 'nightly',
    canSelfUpdate: true,
    apply: {phase: 'downloading', progress: 142.6, targetVersion: '1.1.0-nightly.1'},
  });
  assert.equal(parsed.channel, 'nightly');
  assert.equal(parsed.canSelfUpdate, true);
  assert.deepEqual(parsed.apply, {phase: 'downloading', progress: 100, targetVersion: '1.1.0-nightly.1'});
  assert.equal(isUpdateApplyActive(parsed.apply), true);
  assert.equal(isUpdateApplyActive({phase: 'idle'}), false);
  assert.equal(isUpdateApplyActive({phase: 'failed', error: 'bad signature'}), false);

  assert.equal(updatePlatformHintKey('docker'), 'server.updates.hintDocker');
  assert.equal(updatePlatformHintKey('systemd'), 'server.updates.hintSystemd');
  assert.equal(updatePlatformHintKey('macos'), undefined);

  const t = (id: string, values?: Record<string, string>) => values ? `${id}:${JSON.stringify(values)}` : id;
  assert.equal(updateApplyStatusText({phase: 'downloading', progress: 45}, t), 'server.updates.downloadingProgress:{"percent":"45"}');
  assert.equal(updateApplyStatusText({phase: 'downloading', progress: 0}, t), 'server.updates.downloading');
  assert.equal(updateApplyStatusText({phase: 'verifying'}, t), 'server.updates.verifying');
  assert.equal(updateApplyStatusText({phase: 'installing'}, t), 'server.updates.installing');
  assert.equal(updateApplyStatusText({phase: 'restarting'}, t), 'server.updates.restarting');
  assert.equal(updateApplyStatusText({phase: 'failed', error: 'Checksum mismatch'}, t), 'Checksum mismatch');
  assert.equal(updateApplyStatusText({phase: 'failed'}, t), 'server.updates.failed');
  assert.equal(updateApplyStatusText({phase: 'idle'}, t), '');
});

test('SettingsUpdatesSource.install polls through download, verify, install, restart disconnect, and recovery', async () => {
  const scheduler = createManualScheduler();
  const base = {version: '1.0.0', newer: true, newest: {version: '1.1.0'}, install: 'macos', channel: 'stable', canSelfUpdate: true};
  const pollResponses: Array<Record<string, unknown> | Error> = [
    {...base, apply: {phase: 'downloading', progress: 60, targetVersion: '1.1.0'}},
    {...base, apply: {phase: 'verifying', targetVersion: '1.1.0'}},
    {...base, apply: {phase: 'installing', targetVersion: '1.1.0'}},
    {...base, apply: {phase: 'restarting', targetVersion: '1.1.0'}},
    new Error('socket hang up'),
    new Error('ECONNREFUSED'),
    {version: '1.1.0', newer: false, install: 'macos', channel: 'stable', canSelfUpdate: true, apply: {phase: 'idle'}},
  ];
  let pollIndex = 0;
  const requests: string[] = [];
  const reported: unknown[] = [];
  const api = {
    request: async <T,>(path: string, method = 'GET'): Promise<T> => {
      requests.push(`${method} ${path}`);
      if (method === 'POST' && path === '/v1/admin/updates/install') {
        return {...base, apply: {phase: 'downloading', progress: 5, targetVersion: '1.1.0'}} as T;
      }
      if (requests.length === 1) return {...base, apply: {phase: 'idle'}} as T;
      const next = pollResponses[pollIndex++];
      if (next instanceof Error) throw next;
      return next as T;
    },
  };
  const source = new SettingsUpdatesSource(api, () => true, error => reported.push(error), {scheduler, pollMs: 1_000, restartPollMs: 2_000});
  await source.load();
  assert.equal(source.getSnapshot().installing, false);

  await source.install();
  assert.equal(source.getSnapshot().installing, true);
  assert.equal(source.getSnapshot().report?.apply?.phase, 'downloading');
  assert.equal(source.getSnapshot().report?.apply?.progress, 5);

  await scheduler.advance(1_000);
  assert.equal(source.getSnapshot().report?.apply?.progress, 60);

  await scheduler.advance(1_000);
  assert.equal(source.getSnapshot().report?.apply?.phase, 'verifying');

  await scheduler.advance(1_000);
  assert.equal(source.getSnapshot().report?.apply?.phase, 'installing');

  await scheduler.advance(2_000);
  assert.equal(source.getSnapshot().report?.apply?.phase, 'restarting');
  assert.equal(source.getSnapshot().restarting, true);

  // Two transient disconnects during restart stay cleanly in restarting without surfacing an error.
  await scheduler.advance(2_000);
  assert.equal(source.getSnapshot().restarting, true);
  assert.equal(source.getSnapshot().installing, true);
  assert.equal(source.getSnapshot().error, undefined);
  assert.equal(source.getSnapshot().report?.apply?.phase, 'restarting');

  await scheduler.advance(2_000);
  assert.equal(source.getSnapshot().restarting, true);
  assert.equal(source.getSnapshot().error, undefined);

  // Server comes back on the new version.
  await scheduler.advance(2_000);
  assert.equal(source.getSnapshot().installing, false);
  assert.equal(source.getSnapshot().restarting, false);
  assert.equal(source.getSnapshot().report?.version, '1.1.0');
  assert.equal(source.getSnapshot().report?.newer, false);
  assert.equal(scheduler.pending(), 0, 'polling stops once idle');
  assert.deepEqual(reported, []);
  source.dispose();
});

test('SettingsUpdatesSource keeps state on owner PIN refusal and stops polling cleanly on dispose', async () => {
  const scheduler = createManualScheduler();
  const base = {version: '1.0.0', newer: true, newest: {version: '1.1.0'}, install: 'windows', channel: 'stable', canSelfUpdate: true, apply: {phase: 'idle'}};
  let pinRequired = true;
  const pinSeen: unknown[] = [];
  const reported: unknown[] = [];
  const api = {
    request: async <T,>(path: string, method = 'GET'): Promise<T> => {
      if (method === 'POST' && path === '/v1/admin/updates/install') {
        if (pinRequired) throw Object.assign(new Error('Enter PIN'), {status: 403, code: 'profile_pin_manage'});
        return {...base, apply: {phase: 'downloading', progress: 10, targetVersion: '1.1.0'}} as T;
      }
      return base as T;
    },
  };
  const source = new SettingsUpdatesSource(api, () => true, error => reported.push(error), {
    scheduler,
    pollMs: 1_000,
    onPinManage: error => pinSeen.push(error),
  });
  await source.load();
  await source.install();
  assert.equal(pinSeen.length, 1);
  assert.equal(reported.length, 0, 'PIN refusal is not a terminal authority failure');
  assert.equal(source.getSnapshot().report?.version, '1.0.0', 'existing update report remains visible');
  assert.equal(source.getSnapshot().error, undefined);
  assert.equal(source.getSnapshot().installing, false);

  // After PIN unlock succeeds, install proceeds and polling cleans up on dispose.
  pinRequired = false;
  await source.install();
  assert.equal(source.getSnapshot().installing, true);
  assert.equal(scheduler.pending(), 1);
  source.dispose();
  assert.equal(scheduler.pending(), 0, 'dispose cancels active poll timers');
});
