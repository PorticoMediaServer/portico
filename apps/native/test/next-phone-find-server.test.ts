import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme} from '../src-next/kit/theme';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const t = defaultI18n.t;
const slots = ['children', 'beforeActions', 'details', 'control', 'trailing'];
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...slots.flatMap(slot => nodes(node.props[slot]))] : [];
const label = (node: any) => [node.props.children].flat().join('');
const ready = {origin: 'http://192.168.1.20:32500', name: 'Living room', host: '192.168.1.20:32500', setupRequired: false};
const fresh = {origin: 'http://192.168.1.21:32500', name: 'New server', host: '192.168.1.21:32500', setupRequired: true};

async function form(initial: Record<string, any> = {}) {
  const h = hooks(), calls: string[] = [], focused: string[] = [];
  const {PhoneFindServer} = await screenModule(new URL('../src-next/kit/accounts/PhoneFindServer.tsx', import.meta.url), {
    react: h.react, 'react-native': {Text: 'Text', View: 'View'}, '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {Button: 'Button', TextField: 'Field'}, '../shell': {SettingsGroup: 'Group', SettingsRow: 'Row', SettingsSectionLabel: 'Label'},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 390})}, './AccountEntryParts': {AccountEntryPasswordToggle: 'Toggle'},
    './AccountForm': {AccountForm: 'Form'}, './AccountParts': {AccountFields: 'Fields', AccountLinks: 'Links'},
  });
  let props: Record<string, any> = {
    busy: false, address: '', username: '', password: '', found: [], searching: false, failed: false, localNetworkNote: false,
    onAddressChange: (value: string) => calls.push('address:' + value), onUsernameChange() {}, onPasswordChange() {},
    ...Object.fromEntries(['SignIn', 'Code', 'Forgot', 'SearchAgain', 'Portico', 'Invitation', 'Back'].map(name => ['on' + name, () => calls.push(name)])),
    onChoose: (origin: string) => calls.push('choose:' + origin), ...initial,
  };
  const draw = (next: Record<string, any> = {}) => {
    props = {...props, ...next};
    const tree = h.render(() => PhoneFindServer(props as any)) as any, all = nodes(tree);
    const id = (name: string) => all.find(node => node.props.testID === 'accounts-find-' + name)?.props;
    for (const node of all) if (node.type === 'Field') {
      const ref = node.props.ref ?? node.ref; if (ref) ref.current = {focus: () => focused.push(node.props.testID.replace('accounts-find-', ''))};
    }
    return {tree, all, id, primary: tree.props.primaryAction};
  };
  return {draw, calls, focused};
}

test('the direct sign-in form asks for the address, username and password together and signs in only with all three', async () => {
  const f = await form(); let page = f.draw();
  assert.equal(page.tree.props.title, t('auth.signInDirectly'));
  assert.deepEqual(page.all.filter(node => node.type === 'Field').map(node => node.props.label), [t('accounts.signIn.address'), t('auth.username'), t('auth.password')]);
  assert.equal(page.primary.label, t('auth.signIn'));
  for (const typed of [{}, {address: 'a', username: 'b'}, {address: 'a', password: 'c'}, {username: 'b', password: 'c'}, {address: ' ', username: 'b', password: 'c'}]) {
    page = f.draw({address: '', username: '', password: '', ...typed}); assert.equal(page.primary.disabled, true);
    page.primary.onPress(); page.id('password').onSubmitEditing();
  }
  assert.deepEqual(f.calls, []);
  page = f.draw({address: 'a', username: 'b', password: 'c'}); assert.equal(page.primary.disabled, false);
  page.primary.onPress(); page.id('password').onSubmitEditing(); assert.deepEqual(f.calls, ['SignIn', 'SignIn']);
  page.id('address').onSubmitEditing(); page.id('username').onSubmitEditing(); assert.deepEqual(f.focused, ['username', 'password']);
});

test('the password can be shown, and a refused one is marked under the reason', async () => {
  const f = await form({address: 'a', username: 'b', password: 'c'}); let page = f.draw();
  assert.equal(page.id('password').secureTextEntry, true); assert.equal(page.id('password').invalid, false);
  page.all.find(node => node.type === 'Toggle')!.props.onPress(); page = f.draw();
  assert.equal(page.id('password').secureTextEntry, false);
  page = f.draw({passwordInvalid: true, error: 'refused'});
  assert.equal(page.id('password').invalid, true); assert.equal(page.tree.props.beforeActions.props.children[0], 'refused', 'the reason is above the form');
});

test('a server on this network fills the address in and moves on to Username; a new one offers its setup', async () => {
  const f = await form({found: [ready, fresh]}), page = f.draw();
  page.id(ready.host).onPress(); assert.deepEqual(f.calls, ['choose:' + ready.origin]); assert.deepEqual(f.focused, ['username']);
  assert.equal(page.id(fresh.host).onPress, undefined, 'only its button acts');
  assert.equal(label(page.id(fresh.host).control), t('accounts.find.setUp'));
  page.id(fresh.host).control.props.onPress(); assert.deepEqual(f.calls, ['choose:' + ready.origin, 'choose:' + fresh.origin]); assert.deepEqual(f.focused, ['username']);
});

test('the search shows that it is running, and offers another one only when it found nothing', async () => {
  const f = await form({searching: true}); let page = f.draw();
  assert.equal(page.all.find(node => node.type === 'Label')!.props.busy, true); assert.equal(page.id('again'), undefined);
  for (const failed of [false, true]) {
    page = f.draw({searching: false, failed}); page.id('again').onPress();
    assert.ok(page.all.some(node => label(node) === t(failed ? 'connection.discovery.failed' : 'connection.discovery.empty')));
  }
  assert.deepEqual(f.calls, ['SearchAgain', 'SearchAgain']);
  assert.equal(f.draw({failed: false, found: [ready]}).id('again'), undefined);
});

test('the links under the form ask for the address first when they are about a server', async () => {
  const f = await form(); let page = f.draw();
  page.id('forgot').onPress(); page.id('code').onPress(); page = f.draw();
  assert.deepEqual(f.calls, []); assert.deepEqual(f.focused, ['address', 'address']); assert.equal(page.id('address').error, t('accounts.signIn.addressNeeded'));
  page.id('address').onChangeText('a'); page = f.draw({address: 'a'}); assert.equal(page.id('address').error, undefined);
  page.id('forgot').onPress(); page.id('code').onPress(); page.id('invitation').onPress(); page.id('portico').onPress(); page.tree.props.detailsAction.onPress();
  assert.deepEqual(f.calls, ['address:a', 'Forgot', 'Code', 'Invitation', 'Portico', 'Back']);
});
