import {headerWordmark} from '../src-next/kit/shell/brand';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import type {DirectSnapshot} from '../../../packages/client-core/src/profile-management';
import {defaultI18n} from '../../../packages/i18n/src';
import {nativeAccountMenu} from '../src-next/shell/account';
import {phoneTabs} from '../src-next/shell/model';
import {createTheme} from '../src-next/kit/theme';
import {screenModule} from './helpers/screen-harness.mjs';

const elements = (node: any): React.ReactElement<any>[] => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement<any>(node) ? [node, ...elements(node.props.children)] : [];

test('UX-34 omits the Dashboard/Activity button from the phone Home header and tightens top-right control spacing', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'require');
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (path: string) => {assert.equal(path, '../../assets/wordmark.png'); return 1;}});
  try {
    const theme = createTheme({isTV: false, width: 390});
    const {PhoneHomeHeader} = await screenModule(new URL('../src-next/shell/PhoneHomeHeader.tsx', import.meta.url), {
      react: {...React, default: React}, 'react-native': {Image: 'Image', View: 'View'},
      'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 24})},
      '../../../../packages/i18n/src': {defaultI18n}, '../kit/shell': {ProfileAvatar: 'ProfileAvatar'},
      '../kit/shell/brand': {headerWordmark}, '../kit/theme': {useTheme: () => theme}, '../platform/native-blur': {BlurView: 'BlurView'},
      'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
      './model': {phoneHeaderGeometry: () => ({top: 54, height: 104})},
    });
    const castControl = React.createElement('View', {testID: 'cast-control'});
    for (const role of ['owner', 'admin', 'member'] as const) {
      const opened: unknown[] = [];
      const account = nativeAccountMenu({
        serverId: 'server',
        account: {id: 'account', role, username: 'verified-user', primaryProfileId: 'main', disabled: false, allowedLibraries: []},
        canManage: true,
        capabilities: {manageAccount: true, managePeople: role !== 'member', manageServer: role !== 'member', manageSignIn: role === 'owner'},
        profiles: [],
      } as unknown as DirectSnapshot, route => opened.push(route));
      assert.equal(!!account.serverAction, role !== 'member', 'owners and administrators retain Dashboard access outside the mobile Home header');
      const activity = {getSnapshot: () => ({known: true, count: 2, busy: true, update: false}), subscribe: () => () => {}, hold: () => () => {}, dispose() {}};
      for (const withActivity of [false, true]) {
        const tree = PhoneHomeHeader({profile: {}, unread: false, avatarRef: {current: null}, onProfile() {}, castControl, ...(withActivity ? {activity} : {}), ...account});
        const all = elements(tree);
        assert.equal(all.filter(node => node.props?.testID === 'phone-home-activity').length, 0, `${role}: no Dashboard/Activity button on mobile Home header`);
        assert.equal(all.filter(node => node.type === 'Focusable' || node.type === 'Icon').length, 0, `${role}: no extra activity focusable or icon`);
        assert.equal(all.filter(node => node.type === 'ProfileAvatar').length, 1);
        const actions = all.find(node => node.type === 'View' && node.props.style?.marginLeft === 'auto');
        assert.ok(actions, 'renders top-right controls container');
        assert.equal(actions.props.style.gap, 10, 'matches phone-app.html spacing between Cast and ProfileAvatar');
        assert.equal(elements(actions).filter(node => node.props?.testID === 'cast-control').length, 1);
      }
      assert.deepEqual(opened, []);
    }
    assert.equal(defaultI18n.t(phoneTabs(true).find(tab => tab.id === 'libraries')!.message), 'Libraries', 'G56 retains the plural phone label');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'require', previous); else Reflect.deleteProperty(globalThis, 'require');
  }
});
