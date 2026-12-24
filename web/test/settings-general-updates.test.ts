import test from 'node:test';
import assert from 'node:assert/strict';
import {SettingsUpdatesSource} from '@core/server-admin/updates-source.ts';
import * as serverUpdates from '@core/server-admin/server-updates.ts';
import * as generalSettings from '@core/server-admin/general-settings.ts';
import * as settingsDocument from '@core/settings-document.ts';
import {createManualScheduler} from '@core/timer.ts';
import {defaultI18n} from '@i18n';
import * as controller from '../src/screens/settings/controller.ts';
import * as pinManage from '../src/screens/settings/pin-manage.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer, tree, all, textOf} from './helpers/interaction-harness.mjs';

const flush = async () => {for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));};

async function loadModule(react: any) {
  return componentModule(new URL('../src/screens/settings/server/GeneralUpdates.tsx', import.meta.url), {
    react,
    '@i18n': {defaultI18n},
    '@core/server-admin/server-updates.ts': serverUpdates,
    '@core/server-admin/general-settings.ts': generalSettings,
    '@core/settings-document.ts': settingsDocument,
    '../../../kit/controls': {Button: 'Button', Switch: 'Switch'},
    '../../../kit/controls/Choices': {Segmented: 'Segmented'},
    '../../../kit/shell/SettingsSurfaces': {SettingsRow: 'SettingsRow'},
    '../controller': controller,
    '../pin-manage': pinManage,
    './server.module.css': {default: new Proxy({}, {get: (_t, key) => String(key)})},
  });
}

test('UpdatesCheckNow shows primary Install update button when newer and canSelfUpdate, with live progress and restart recovery', async () => {
  const scheduler = createManualScheduler();
  const base = {version: '1.0.0', newer: true, newest: {version: '1.1.0'}, install: 'macos', channel: 'stable', canSelfUpdate: true};
  const responses: Array<Record<string, unknown>> = [
    {...base, apply: {phase: 'verifying', targetVersion: '1.1.0'}},
    {...base, apply: {phase: 'restarting', targetVersion: '1.1.0'}},
    {version: '1.1.0', newer: false, install: 'macos', channel: 'stable', canSelfUpdate: true, apply: {phase: 'idle'}},
  ];
  let idx = 0;
  let initialRead = false;
  const api = {
    request: async <T,>(path: string, method = 'GET'): Promise<T> => {
      if (method === 'POST' && path === '/v1/admin/updates/install') {
        return {...base, apply: {phase: 'downloading', progress: 42, targetVersion: '1.1.0'}} as T;
      }
      if (!initialRead) {initialRead = true; return {...base, apply: {phase: 'idle'}} as T;}
      return responses[idx++] as T;
    },
  };
  const source = new SettingsUpdatesSource(api, () => true, () => {}, {scheduler, pollMs: 1_000, restartPollMs: 1_000});
  await source.load();

  const renderer = createRenderer();
  const {UpdatesCheckNow, UpdatesCurrent} = await loadModule(renderer.react);
  const draw = () => tree(renderer.render(() => renderer.react.createElement('div', null,
    renderer.react.createElement(UpdatesCurrent, {source}),
    renderer.react.createElement(UpdatesCheckNow, {source, label: 'Check now'}),
  )));
  try {
    let nodes = draw();
    assert.ok(nodes.some(n => n.type === 'span' && textOf(n).includes('1.0.0')));
    const installButton = all(nodes, 'Button').find(n => textOf(n) === defaultI18n.t('server.updates.install'));
    assert.ok(installButton);
    assert.equal(installButton.props.variant, 'primary');
    installButton.props.onClick();
    await flush();

    nodes = draw();
    assert.ok(nodes.some(n => n.props?.role === 'status' && textOf(n) === defaultI18n.t('server.updates.downloadingProgress', {percent: '42'})));
    assert.ok(nodes.some(n => n.props?.role === 'progressbar' && n.props['aria-valuenow'] === 42));

    await scheduler.advance(1_000);
    nodes = draw();
    assert.ok(nodes.some(n => n.props?.role === 'status' && textOf(n) === defaultI18n.t('server.updates.verifying')));

    await scheduler.advance(1_000);
    nodes = draw();
    assert.ok(nodes.some(n => n.props?.role === 'status' && textOf(n) === defaultI18n.t('server.updates.restarting')));

    await scheduler.advance(1_000);
    nodes = draw();
    assert.ok(nodes.some(n => n.type === 'span' && textOf(n).includes('1.1.0')));
    assert.equal(all(nodes, 'Button').filter(n => textOf(n) === defaultI18n.t('server.updates.install')).length, 0);
  } finally {
    renderer.dispose();
    source.dispose();
  }
});

test('UpdatesSettingsRows persists release channel and autoInstall, handles PIN refusal, and annotates Docker installs', async () => {
  let generalValues = {name: 'Server', backgroundSpeed: 'normal', updateCheck: 'automatic', updateChannel: 'stable', autoInstall: false, heavyWork: {hours: 'any'}};
  let etag = '"4"';
  const writes: Array<{headers: Record<string, string>; body: Record<string, unknown>}> = [];
  let changedCalls = 0;
  let pinRefuse = false;
  const reported: unknown[] = [];
  const api = {
    request: async <T,>(path: string): Promise<T> => {
      if (path === '/v1/admin/settings/general') {
        return {name: 'general', etag, values: generalValues, defaults: generalValues} as T;
      }
      return {version: '1.0.0', newer: false, install: 'macos', channel: generalValues.updateChannel, canSelfUpdate: true, apply: {phase: 'idle'}} as T;
    },
    requestRaw: async (_path: string, _method: string, options?: any) => {
      if (pinRefuse) return {status: 403, headers: {}, body: {error: {code: 'profile_pin_manage', message: 'Enter PIN'}}};
      writes.push({headers: options.headers, body: options.body});
      generalValues = {...generalValues, ...options.body};
      etag = `"${Number(etag.slice(1, -1)) + 1}"`;
      return {status: 200, headers: {}, body: {}};
    },
  };
  const source = new SettingsUpdatesSource(api, () => true, error => reported.push(error));
  await source.load();

  const renderer = createRenderer();
  const {UpdatesSettingsRows} = await loadModule(renderer.react);
  const draw = () => tree(renderer.render(() => renderer.react.createElement(UpdatesSettingsRows, {
    source,
    api,
    isCurrent: () => true,
    reportError: error => reported.push(error),
    onSettingsChanged: () => {changedCalls++;},
    updateCheck: 'auto',
    rowLabel: 'Latest version',
    checkLabel: 'Check now',
  })));
  try {
    draw();
    await flush();
    let nodes = draw();

    const segmented = all(nodes, 'Segmented')[0];
    assert.ok(segmented);
    assert.equal(segmented.props.value, 'stable');
    segmented.props.onValueChange('nightly');
    await flush();
    assert.deepEqual(writes[0]?.body, {updateChannel: 'nightly'});
    assert.equal(writes[0]?.headers['If-Match'], '"4"');

    nodes = draw();
    const toggle = all(nodes, 'Switch')[0];
    assert.ok(toggle);
    assert.equal(toggle.props.disabled, false);
    toggle.props.onCheckedChange(true);
    await flush();
    assert.deepEqual(writes[1]?.body, {autoInstall: true});
    assert.equal(writes[1]?.headers['If-Match'], '"5"');
    assert.equal(changedCalls, 2);

    // Owner PIN refusal stays clean (no fatal reportError, no generic inline alert).
    pinRefuse = true;
    nodes = draw();
    all(nodes, 'Switch')[0].props.onCheckedChange(false);
    await flush();
    nodes = draw();
    assert.deepEqual(reported, []);
    assert.equal(nodes.filter(n => n.props?.role === 'alert').length, 0);
  } finally {
    renderer.dispose();
    source.dispose();
  }

  // Docker install disables auto-install, hides Install button, and shows container hint.
  const dockerApi = {
    request: async <T,>(path: string): Promise<T> => {
      if (path === '/v1/admin/settings/general') {
        return {name: 'general', etag: '"1"', values: generalValues, defaults: generalValues} as T;
      }
      return {version: '1.0.0', newer: true, newest: {version: '1.1.0'}, install: 'docker', channel: 'stable', canSelfUpdate: false, apply: {phase: 'idle'}} as T;
    },
    requestRaw: async () => ({status: 200, headers: {}, body: {}}),
  };
  const dockerSource = new SettingsUpdatesSource(dockerApi, () => true, () => {});
  await dockerSource.load();
  const dockerRenderer = createRenderer();
  const dockerMod = await loadModule(dockerRenderer.react);
  try {
    dockerRenderer.render(() => dockerRenderer.react.createElement(dockerMod.UpdatesSettingsRows, {
      source: dockerSource,
      api: dockerApi,
      isCurrent: () => true,
      reportError: () => {},
      updateCheck: 'auto',
      rowLabel: 'Latest version',
      checkLabel: 'Check now',
    }));
    await flush();
    const nodes = tree(dockerRenderer.render(() => dockerRenderer.react.createElement(dockerMod.UpdatesSettingsRows, {
      source: dockerSource,
      api: dockerApi,
      isCurrent: () => true,
      reportError: () => {},
      updateCheck: 'auto',
      rowLabel: 'Latest version',
      checkLabel: 'Check now',
    })));
    const autoRow = all(nodes, 'SettingsRow').find(n => n.props.id === 'general.autoInstall');
    assert.equal(autoRow?.props.help, defaultI18n.t('server.updates.hintDocker'));
    assert.equal(all(nodes, 'Switch')[0].props.disabled, true);
    assert.equal(all(nodes, 'Button').filter(n => textOf(n) === defaultI18n.t('server.updates.install')).length, 0);
  } finally {
    dockerRenderer.dispose();
    dockerSource.dispose();
  }
});
