import test from 'node:test';
import assert from 'node:assert/strict';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (tree: any): any[] => Array.isArray(tree) ? tree.flatMap(nodes) : tree?.type?.name === 'DeviceRowBlock' ? [tree, ...nodes(tree.type(tree.props))]
  : tree?.props ? [tree, ...nodes(tree.props.children), ...nodes(tree.props.control)] : [];

async function fixture({hosted = true, tv = false}: {hosted?: boolean; tv?: boolean} = {}) {
  const host = hooks();
  const context: any = {account: {account: {id: 'member', ...(hosted ? {hostedAccountId: 'portico-account'} : {})}}, current: () => true,
    api: {request: () => {throw new Error('Hosted notices must not use the server transport');}}};
  const lifetime: any = {current: () => true, signal: new AbortController().signal};
  const {NativeServerOfflineNoticeRow} = await screenModule(new URL('../src-next/pages/shared/settings/ServerOfflineNoticeRow.tsx', import.meta.url), {
    react: host.react, 'react-native': {View: 'View'},
    '../../../kit/controls': {Switch: 'Switch'}, '../../../kit/shell': {SettingsRow: 'SettingsRow'}, '../../../kit/states': {StateView: 'StateView'},
    '../../../kit/theme': {useTheme: () => ({isTV: tv})},
  });
  const runtime: any = {text: {t: (key: string) => key}, error: (error: unknown, dismiss: () => void) => ({error, dismiss})};
  const tree = host.render(() => NativeServerOfflineNoticeRow({context, runtime, lifetime}));
  return {find: (type: string) => nodes(tree).find(node => node.type === type), tree};
}

test('Server offline notice row stays hidden without calling retired /v1/account/notification-preferences', async () => {
  for (const options of [{hosted: true, tv: false}, {hosted: false, tv: false}, {hosted: true, tv: true}]) {
    const f = await fixture(options);
    assert.equal(f.find('SettingsRow'), undefined);
    assert.equal(f.tree, null);
  }
});
