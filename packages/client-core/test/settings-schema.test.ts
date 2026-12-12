import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '../../i18n/src/index.ts';
import {enUS} from '../../i18n/src/catalog/en-US.ts';
import {indexSettingsSpec, settingsRowIndex, settingsSpec, type SettingsAction, type SettingsHolder, type SettingsRow, type SettingsSection, type SettingsOperatingSystem} from '../src/presentation/settings-spec.ts';

const label = 'action.save' as const;
const child: SettingsRow = {id: 'child', label, control: {type: 'text'}, os: ['android'], shapes: ['phone']};
const parent: SettingsRow = {id: 'parent', label, control: {type: 'toggle'}, children: [child]};
const section: SettingsSection = {
  id: 'schema-test', scope: 'account', title: label, navGroup: 'test', icon: 'user', kind: 'settings', configOnly: [],
  groups: [{rows: [parent]}],
  panels: {edit: {tabs: [{id: 'advanced', title: label, groups: [{rows: [{id: 'panel', label, control: {type: 'table'}}]}]}]}},
};

test('Settings schema retains each ancestor and panel location without leaking page ancestry', () => {
  const locations = indexSettingsSpec([section]);
  assert.deepEqual(locations.get('parent')?.ancestors, []);
  assert.deepEqual(locations.get('child')?.ancestors, [parent]);
  assert.equal(locations.get('child')?.row, child);
  const panel = locations.get('panel');
  assert.deepEqual(panel?.ancestors, []);
  assert.equal(panel?.panelId, 'edit');
  assert.equal(panel?.tabId, 'advanced');
  assert.equal(panel?.advanced, true);
  const os: SettingsOperatingSystem = 'android';
  assert.deepEqual(child.os, [os]);
});

test('Settings schema rejects ambiguous row identity across page and panel locations', () => {
  assert.throws(() => indexSettingsSpec([{...section, panels: {edit: {groups: [{rows: [child]}]}}}]), /Duplicate Settings row: child/);
});


test('Sign-in offers the sign-in lifetime as the default alongside the existing PIN choices', () => {
  const control = settingsRowIndex.get('signin.pinRemember')?.row.control;
  assert.equal(control?.default, '-1');
  assert.deepEqual(control?.options?.map(option => option.value), ['0', '7', '30', '90', '-1']);
  assert.equal(defaultI18n.t(control!.options!.at(-1)!.label), 'As long as this device stays signed in');
});

test('decoupled settings-spec data satisfies all schema enums and resolves every MessageId in enUS', () => {
  const platforms = new Set(['web', 'phone', 'tv', 'desktop']);
  const osValues = new Set(['android', 'ios', 'ipados', 'tvos', 'androidtv', 'firetv', 'roku', 'webos', 'tizen', 'windows', 'macos', 'linux', 'browser']);
  const controlTypes = new Set(['toggle', 'select', 'segmented', 'matrix', 'number', 'text', 'folder', 'action', 'status', 'link', 'list', 'readonly', 'preview', 'table']);
  const actionStyles = new Set(['glass', 'primary', 'danger']);
  const rowScopes = new Set(['server', 'account', 'profile', 'device']);
  const sectionScopes = new Set(['account', 'server']);
  let checkedKeys = 0;

  const checkKey = (key: unknown, path: string) => {
    assert.equal(typeof key, 'string', `${path} must be a MessageId string`);
    assert.ok(Object.hasOwn(enUS, key as string), `unknown MessageId at ${path}: ${String(key)}`);
    checkedKeys++;
  };
  const checkOptionalKey = (key: unknown, path: string) => { if (key !== undefined) checkKey(key, path); };
  const checkAction = (action: SettingsAction | undefined, path: string) => {
    if (!action) return;
    checkKey(action.label, `${path}.label`);
    checkOptionalKey(action.confirm, `${path}.confirm`);
    if (action.style !== undefined) assert.ok(actionStyles.has(action.style), `${path}.style: ${action.style}`);
  };
  const checkRow = (row: SettingsRow, path: string) => {
    assert.equal(typeof row.id, 'string', `${path}.id`);
    checkKey(row.label, `${path}.label`);
    checkOptionalKey(row.help, `${path}.help`);
    if (row.scope !== undefined) assert.ok(rowScopes.has(row.scope), `${path}.scope: ${row.scope}`);
    for (const p of row.platforms ?? []) assert.ok(platforms.has(p), `${path}.platforms: ${p}`);
    for (const o of row.os ?? []) assert.ok(osValues.has(o), `${path}.os: ${o}`);
    const c = row.control;
    assert.ok(controlTypes.has(c.type), `${path}.control.type: ${c.type}`);
    checkOptionalKey(c.label, `${path}.control.label`);
    checkOptionalKey(c.placeholder, `${path}.control.placeholder`);
    checkOptionalKey(c.unit, `${path}.control.unit`);
    checkOptionalKey(c.addLabel, `${path}.control.addLabel`);
    checkOptionalKey(c.empty, `${path}.control.empty`);
    checkOptionalKey(c.confirm, `${path}.control.confirm`);
    checkOptionalKey(c.text, `${path}.control.text`);
    checkOptionalKey(c.search, `${path}.control.search`);
    for (const [i, n] of (c.noun ?? []).entries()) checkKey(n, `${path}.control.noun[${i}]`);
    for (const [i, o] of (c.options ?? []).entries()) {
      checkKey(o.label, `${path}.control.options[${i}].label`);
      checkOptionalKey(o.hint, `${path}.control.options[${i}].hint`);
    }
    for (const [i, col] of (c.columns ?? []).entries()) {
      checkKey(col.label, `${path}.control.columns[${i}].label`);
      checkOptionalKey(col.hint, `${path}.control.columns[${i}].hint`);
    }
    for (const [i, item] of (c.items ?? []).entries()) checkKey(item.label, `${path}.control.items[${i}].label`);
    for (const [i, item] of (c.addMenu ?? []).entries()) checkKey(item.label, `${path}.control.addMenu[${i}].label`);
    for (const [i, f] of (c.filters ?? []).entries()) {
      checkKey(f.label, `${path}.control.filters[${i}].label`);
      for (const [j, o] of f.options.entries()) checkKey(o.label, `${path}.control.filters[${i}].options[${j}].label`);
    }
    checkAction(c.itemAction, `${path}.control.itemAction`);
    for (const [i, a] of (c.itemActions ?? []).entries()) checkAction(a, `${path}.control.itemActions[${i}]`);
    checkAction(c.second, `${path}.control.second`);
    checkAction(c.rowAction, `${path}.control.rowAction`);
    for (const [i, a] of (c.rowActions ?? []).entries()) checkAction(a, `${path}.control.rowActions[${i}]`);
    for (const [i, a] of (c.select?.bulk ?? []).entries()) checkAction(a, `${path}.control.select.bulk[${i}]`);
    if (c.sort !== undefined) assert.ok(c.sort.dir === 'asc' || c.sort.dir === 'desc', `${path}.control.sort.dir`);
    for (const child of row.children ?? []) checkRow(child, `${path}.children.${child.id}`);
  };
  const checkHolder = (holder: SettingsHolder, path: string) => {
    for (const [i, g] of (holder.groups ?? []).entries()) {
      checkOptionalKey(g.title, `${path}.groups[${i}].title`);
      checkOptionalKey(g.description, `${path}.groups[${i}].description`);
      for (const p of g.platforms ?? []) assert.ok(platforms.has(p), `${path}.groups[${i}].platforms: ${p}`);
      for (const row of g.rows) checkRow(row, `${path}.groups[${i}].${row.id}`);
    }
    for (const [i, g] of (holder.advanced?.groups ?? []).entries()) {
      checkOptionalKey(g.title, `${path}.advanced.groups[${i}].title`);
      checkOptionalKey(g.description, `${path}.advanced.groups[${i}].description`);
      for (const p of g.platforms ?? []) assert.ok(platforms.has(p), `${path}.advanced.groups[${i}].platforms: ${p}`);
      for (const row of g.rows) checkRow(row, `${path}.advanced.groups[${i}].${row.id}`);
    }
  };

  for (const s of settingsSpec) {
    assert.ok(sectionScopes.has(s.scope), `${s.id}.scope`);
    checkKey(s.title, `${s.id}.title`);
    for (const p of s.platforms ?? []) assert.ok(platforms.has(p), `${s.id}.platforms: ${p}`);
    checkHolder(s, s.id);
    for (const [panelId, panel] of Object.entries(s.panels ?? {})) {
      const pPath = `${s.id}.panels.${panelId}`;
      checkOptionalKey(panel.title, `${pPath}.title`);
      checkOptionalKey(panel.newTitle, `${pPath}.newTitle`);
      checkOptionalKey(panel.searchName, `${pPath}.searchName`);
      if (panel.footer) {
        checkKey(panel.footer.primary, `${pPath}.footer.primary`);
        checkOptionalKey(panel.footer.secondary, `${pPath}.footer.secondary`);
      }
      checkHolder(panel, pPath);
      for (const tab of panel.tabs ?? []) {
        checkKey(tab.title, `${pPath}.tabs.${tab.id}.title`);
        checkHolder(tab, `${pPath}.tabs.${tab.id}`);
      }
    }
    for (const [i, entry] of s.configOnly.entries()) checkKey(entry.label, `${s.id}.configOnly[${i}].label`);
    for (const tab of s.tabs ?? []) checkKey(tab.title, `${s.id}.tabs.${tab.id}.title`);
  }
  assert.ok(checkedKeys > 2500, `expected >2500 validated MessageId keys, got ${checkedKeys}`);
});
