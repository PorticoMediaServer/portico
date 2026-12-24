import test from 'node:test';
import assert from 'node:assert/strict';
import {tvAccountSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {screenModule} from './helpers/screen-harness.mjs';
import {tvFocusKit} from './helpers/tv-focus-kit.mjs';
import * as destinationEntry from '../src-next/kit/focus/destination-entry.ts';

const src = (path: string) => new URL(`../src-next/${path}`, import.meta.url);
const ready = {origin: 'http://192.168.1.20:32500', name: 'Living room', host: '192.168.1.20:32500', setupRequired: false};
const fresh = {origin: 'http://192.168.1.21:32500', name: 'New server', host: '192.168.1.21:32500', setupRequired: true};
const server = (value: {origin: string}) => `server:${value.origin}`;

/** Mounts the real page, regions and entry focus on the fake native focus engine, with the form on the left and the
 * card for this network on the right, where the frame puts them on a 1920x1080 TV. */
async function mountPage(platform: 'android' | 'ios', initial: Record<string, any> = {}) {
  const kit = await tvFocusKit({platform});
  const {engine, React, e, focus, Focusable} = kit, react = {...React, default: React}, {View, Text} = engine.native;
  const calls: string[] = [], refused = new Map<string, {from: any; move: () => boolean}>(), fields: Record<string, any> = {}, buttons: Record<string, any> = {}, rows: any[] = [];
  const {useDestinationEntryFocus} = await screenModule(src('kit/focus/useDestinationEntryFocus.ts'), {react, './FocusRegion': focus, './destination-entry': destinationEntry});
  const {useTVBusyEntryRevision} = await screenModule(src('tv/auth/entry-revision.ts'), {react});
  const {useKeyboardMove} = await screenModule(src('kit/focus/useKeyboardMove.ts'), {react, 'react-native': engine.native});
  const stop = (props: any, style: any) => e(Focusable, {focusId: props.focusId, testID: props.focusId, disabled: props.disabled || props.editable === false,
    focusableWhenDisabled: props.focusableWhenDisabled, onPress: props.onPress, onFocus: props.onFocus, style}, null);
  const {TVFindServerPage} = await screenModule(src('pages/tv/accounts/FindServerPage.tsx'), {
    react, 'react-native': engine.native, '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/accounts/TVNearbyServers': {
      TVNearbyServers: ({title, searching: _searching, children, ...region}: any) => e(focus.FocusRegion, {...region, style: {alignSelf: 'stretch', gap: 22}}, e(Text, {style: {height: 30}}, title), children),
      TVNearbyServerList: ({children}: any) => e(View, {style: {alignSelf: 'stretch', gap: 12}}, children),
      TVNearbyServersNote: ({children, alert}: any) => e(Text, {testID: alert ? 'nearby-alert' : 'nearby-line', style: {height: 30}}, children),
    },
    '../../../kit/controls': {
      TextField: (props: any) => {fields[props.focusId] = props; return stop(props, {alignSelf: 'stretch', height: 84});},
      Button: (props: any) => {buttons[props.focusId] = props; return stop(props, {width: props.focusId === 'code' ? 460 : 180, height: 72});},
    },
    '../../../kit/controls/TVAccountRow': {TVAccountRow: (props: any) => {rows.push(props); return stop(props, {alignSelf: 'stretch', height: 96});}},
    '../../../kit/focus': {...focus, useRefusedMove: (key: string, from: any, move: () => boolean) => {refused.set(`${key}:${from?.childId ?? ''}`, {from, move});}},
    '../../../kit/focus/useKeyboardMove': {useKeyboardMove},
    '../../../kit/frames/TVAuthLayout': {
      TVAccountActions: (props: any) => e(focus.FocusRegion, {...props, style: {flexDirection: 'row', gap: tvAccountSpec.actionGap, width: tvAccountSpec.column}}),
      TVAccountFields: ({children}: any) => e(View, {style: {width: tvAccountSpec.fieldsWidth, gap: tvAccountSpec.fieldGap, marginBottom: tvAccountSpec.beforeActionsGap}}, children),
      TVAuthLayout: ({title, aside, children}: any) => e(View, {style: {width: 1920, height: 1080}},
        e(View, {style: {position: 'absolute', left: 120, top: 240, width: tvAccountSpec.column}}, e(Text, {testID: 'title', style: {height: 60}}, title), children), aside),
    },
    '../../../screens/destinations/useEntryFocus': {useDestinationEntryFocus}, '../../../tv/auth/entry-revision': {useTVBusyEntryRevision},
    '../../../tv/auth/TVCodePresenter': {TVCodeCard: ({children}: any) => e(View, {style: {position: 'absolute', left: 1060, top: 260, width: 720, paddingHorizontal: 56}}, children)},
  });
  let props: Record<string, any> = {
    address: '', username: '', password: '', busy: false, found: [], searching: false, failed: false,
    onAddressChange: (value: string) => calls.push('address:' + value), onUsernameChange() {}, onPasswordChange() {},
    onSignIn: () => calls.push('sign-in'), onCode: () => calls.push('code'), onChoose: (origin: string) => calls.push('choose:' + origin),
    onSearchAgain: () => calls.push('search'), onBack: () => calls.push('back'), ...initial,
  };
  const draw = async (next: Record<string, any> = {}) => {props = {...props, ...next}; rows.length = 0; await engine.render(e(TVFindServerPage, props));};
  await draw();
  const at = () => {
    const focused = engine.focused as string | undefined;
    return focused?.startsWith('portico.focus.') ? decodeURIComponent(focused.split('.').slice(3).join('.')) : focused;
  };
  const walk = async (...keys: string[]) => {const seen: (string | undefined)[] = []; for (const key of keys) {await engine.press(key); seen.push(at());} return seen;};
  return {engine, calls, refused, fields, buttons, rows, draw, at, walk};
}
const filled = {address: '192.168.1.20', username: 'person', password: 'secret'};

for (const platform of ['android', 'ios'] as const) {
  test(`${platform}: the direct sign-in form opens on its address and the D-pad reaches every field, action and server in order`, async () => {
    const h = await mountPage(platform, {...filled, found: [ready, fresh]});
    try {
      assert.equal(h.at(), 'address');
      assert.deepEqual(await h.walk('up', 'left'), ['address', 'address'], 'nothing is above or left of the first field');
      assert.deepEqual(await h.walk('down', 'down', 'down'), ['username', 'password', 'sign-in']);
      assert.deepEqual(await h.walk('left', 'down'), ['sign-in', 'sign-in'], 'the row keeps the focus at its outer edges');
      assert.deepEqual(await h.walk('right', 'right', 'right'), ['code', 'back', server(ready)]);
      assert.deepEqual(await h.walk('up', 'right', 'down', 'down', 'down'), [server(ready), server(ready), server(fresh), 'search-again', 'search-again']);
      await h.walk('left');
      assert.ok(['address', 'username', 'password'].includes(h.at()!), `Left from the network card returns to the form, not ${h.at()}`);
      assert.deepEqual(await h.walk('right'), [server(ready)], 'Right from a field enters the card at its first server');
    } finally {await h.engine.unmount();}
  });

  test(`${platform}: Down from the password always lands on something that can be pressed`, async () => {
    for (const [typed, action] of [[{}, 'back'], [{address: '192.168.1.20'}, 'code'], [{address: '192.168.1.20', username: 'person'}, 'code'], [filled, 'sign-in']] as const) {
      const h = await mountPage(platform, typed);
      try {
        await h.engine.focus('password');
        assert.deepEqual(await h.walk('down'), [action]);
        assert.equal(h.buttons['sign-in'].disabled, action !== 'sign-in'); assert.equal(h.buttons.code.disabled, action === 'back');
        assert.deepEqual(await h.walk('up'), ['password'], 'Up goes back to the field it came from');
      } finally {await h.engine.unmount();}
    }
  });

  test(`${platform}: choosing a server that is ready moves on to Username; Set up leaves the focus to the setup`, async () => {
    const h = await mountPage(platform, {found: [ready, fresh]});
    try {
      await h.engine.focus(server(ready)); await h.engine.press('select');
      assert.deepEqual(h.calls, ['choose:' + ready.origin]); assert.equal(h.at(), 'username');
      await h.engine.focus(server(fresh)); await h.engine.press('select');
      assert.deepEqual(h.calls, ['choose:' + ready.origin, 'choose:' + fresh.origin]); assert.equal(h.at(), server(fresh));
    } finally {await h.engine.unmount();}
  });

  test(`${platform}: a refused password returns the focus to the password, any other failure to the address`, async () => {
    for (const [answer, field] of [[{passwordInvalid: true}, 'password'], [{error: 'offline'}, 'address']] as const) {
      const h = await mountPage(platform, filled);
      try {
        await h.engine.focus('sign-in'); await h.engine.press('select'); assert.deepEqual(h.calls, ['sign-in']);
        await h.draw({busy: true}); assert.equal(h.buttons['sign-in'].loading, true); assert.equal(h.fields.address.editable, false);
        await h.draw({busy: false, ...answer});
        assert.equal(h.at(), field); assert.equal(h.fields.password.invalid, field === 'password');
      } finally {await h.engine.unmount();}
    }
  });
}

test('the keyboard\'s Next and Done walk the form, and Done never signs in by itself', async () => {
  const h = await mountPage('android', filled);
  try {
    assert.deepEqual([h.fields.address, h.fields.username, h.fields.password].map(field => field.returnKeyType), ['next', 'next', 'done']);
    h.fields.address.onSubmitEditing(); await h.draw(); assert.equal(h.at(), 'username');
    h.fields.username.onSubmitEditing(); await h.draw(); assert.equal(h.at(), 'password');
    h.fields.password.onSubmitEditing(); await h.draw(); assert.equal(h.at(), 'sign-in'); assert.deepEqual(h.calls, []);
    await h.draw({username: ''}); await h.engine.focus('password');
    h.fields.password.onSubmitEditing(); await h.draw(); assert.equal(h.at(), 'username', 'Done goes to the field that is still empty');
  } finally {await h.engine.unmount();}
});

// Fire TV drops a move aimed at a control that only just became able to take focus; the page asks for it again.
test('a refused press moves to the same place the focus engine would have gone', async () => {
  const h = await mountPage('android', {...filled, found: [ready]});
  try {
    assert.deepEqual(h.refused.get('down:password')?.from, {regionId: 'accounts.address', childId: 'password'});
    h.refused.get('down:password')!.move(); await h.draw(); assert.equal(h.at(), 'sign-in');
    for (const field of ['address', 'username', 'password']) {
      await h.engine.focus(field); h.refused.get('right:' + field)!.move(); await h.draw(); assert.equal(h.at(), server(ready));
    }
    h.refused.clear(); await h.draw({busy: true});
    assert.equal([...h.refused.values()].some(value => value.from), false, 'nothing moves while a request is running');
  } finally {await h.engine.unmount();}
});

test('the card for this network says what the search is doing and always offers another one', async () => {
  const h = await mountPage('android', {searching: true});
  try {
    assert.equal(h.buttons['search-again'].disabled, true); assert.equal(h.buttons['search-again'].focusableWhenDisabled, true, 'a new search never drops the focus of the button that began it');
    await h.engine.focus('search-again');
    await h.draw({searching: false, failed: true}); assert.equal(h.at(), 'search-again'); assert.equal(h.buttons['search-again'].disabled, false);
    await h.engine.press('select'); assert.deepEqual(h.calls, ['search']);
    await h.draw({failed: false, found: [ready, fresh]});
    assert.deepEqual(h.rows.map(row => [row.title, row.detail, row.badge]), [['Living room', ready.host, undefined],
      ['New server', defaultI18n.t('accounts.find.newServer'), defaultI18n.t('accounts.find.setUp')]]);
  } finally {await h.engine.unmount();}
});
