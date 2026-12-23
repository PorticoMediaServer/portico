import test from 'node:test';
import assert from 'node:assert/strict';
import {tvAccountSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

test('Use a local server on TV: Down from the address is aimed at Continue, and the keyboard\'s Done submits', async () => {
  const h = hooks(), focused: any[] = [], calls: string[] = [], refused: {key: string; from: any; move: () => boolean}[] = [];
  const {useAimedButton} = await screenModule(new URL('../src-next/kit/accounts/AimedActions.tsx', import.meta.url), {
    react: h.react, 'react-native': {TVFocusGuideView: 'Guide', findNodeHandle: (host: any) => host.handle}, '@portico/design': {tvAccountSpec},
  });
  const {TVFindServerPage} = await screenModule(new URL('../src-next/pages/tv/accounts/FindServerPage.tsx', import.meta.url), {
    react: h.react, 'react-native': {}, '../../../kit/accounts/AimedActions': {AimedActions: 'Actions', useAimedButton},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/accounts/AccountEntryParts': {AccountEntryNearby: 'Nearby', AccountEntryNearbyLine: 'Line', AccountEntryNearbyServer: 'Server'},
    '../../../kit/controls': {Button: 'Button', TextField: 'Field'}, '../../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region', useRefusedMove: (key: string, from: any, move: () => boolean) => {refused.push({key, from, move});}, useFocusRegistry: () => ({focus: (target: any) => focused.push(target)})},
    '../../../kit/frames/TVAuthLayout': {TVAccountFields: 'Fields', TVAuthLayout: 'Layout'}, '../../../screens/destinations/useEntryFocus': {useDestinationEntryFocus() {}},
    '../../../tv/auth/entry-revision': {useTVBusyEntryRevision: () => 0},
  });
  const draw = (address: string) => {
    const shell = TVFindServerPage({address, onAddressChange() {}, busy: false, found: [], searching: false, failed: false,
      onContinue: () => calls.push('continue'), onChoose() {}, onSearchAgain() {}, onBack() {}});
    const inner = nodes(shell).find(node => typeof node.type === 'function');
    const all = () => nodes(h.render(() => inner.type(inner.props)));
    const host = {handle: 41}; all().find(node => node.props.testID === 'accounts-entry-inspect').props.ref(host);
    const tree = all();
    return {host, field: tree.find(node => node.type === 'Field').props, guide: tree.find(node => node.type === 'Actions').props, go: tree.find(node => node.props.testID === 'accounts-entry-inspect').props, region: tree.find(node => node.type === 'Region').props};
  };
  const typed = draw('192.168.1.20');
  assert.equal(typed.field.nextFocusDown, 41); assert.deepEqual(typed.guide.aim, [typed.host]); assert.equal(typed.go.disabled, false);
  assert.deepEqual(typed.region.order.slice(0, 3), ['address', 'inspect', 'back']);
  // Fire TV drops the link to a button that was only just enabled, so a refused Down asks for Continue itself.
  assert.deepEqual({key: refused.at(-1)?.key, from: refused.at(-1)?.from}, {key: 'down', from: {regionId: 'accounts.address', childId: 'address'}});
  refused.at(-1)?.move(); assert.deepEqual(focused.splice(0), [{regionId: 'accounts.address', childId: 'inspect'}]);
  assert.equal(typed.field.returnKeyType, 'go'); typed.field.onSubmitEditing(); assert.deepEqual(calls, ['continue']);
  const empty = draw('  ');
  assert.equal(empty.go.disabled, true); assert.equal(empty.field.nextFocusDown, undefined, 'nothing is aimed at a button that can\'t be pressed');
  assert.equal(refused.at(-1)?.from, undefined, 'a refused Down has nowhere to go while Continue is disabled');
  empty.field.onSubmitEditing(); assert.deepEqual(calls, ['continue']); assert.deepEqual(focused, [{regionId: 'accounts.address', childId: 'address'}], 'an empty address keeps the focus on the field');
});
