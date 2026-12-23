// @fabric-react
import * as porticoServicesNative from '../../../packages/client-core/src/portico-services-native';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import {FormError} from './helpers/form-error.mjs';
import {HttpLocalApi} from '../../../packages/client-core/src';
import {selectDirectProfile, type ProfileAPI} from '../../../packages/client-core/src/profile-management';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import * as accountWork from '../src-next/platform/account-work';
import * as tvApprovalCredentials from '../src-next/screens/accounts/tv-approval-credentials';
import * as tvApprovalFinalization from '../src-next/screens/accounts/tv-approval-finalization';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as qrScanner from '../src-next/platform/qr-scanner';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {routeOrigin} from '../../../packages/client-core/src/route-identity';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const theme = createTheme({isTV: false, width: 390});
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
// The picker draws in its layout's beforeActions; the PIN screen is one shared piece whose slots hold the rest.
const parts = (tree: any): any[] => tree?.type === 'PhoneWhosWatching' ? [...nodes(tree.props.picker), ...nodes(tree.props.children)] : tree?.type === 'PhoneProfilePIN' ? [tree, ...nodes(tree.props.remember), ...nodes(tree.props.status)] : nodes(tree?.props.beforeActions);
function backOwner() {
  const listeners = new Set<() => boolean>();
  return {listeners, api: {addEventListener: (_: string, handler: () => boolean) => {listeners.add(handler); return {remove: () => listeners.delete(handler)};}}};
}


const afterEntryLog: string[] = [];
const open = {id: 'open', name: 'Open profile', art: 'blue', primary: true, pinRequired: false};
const locked = {id: 'locked', name: 'Locked profile', art: 'mint', primary: false, pinRequired: true};

/** The phone sign-in picker (Who's watching after a password), against a server that does or doesn't let a device remember a profile. */
async function entry(canRemember: boolean, api?: ProfileAPI) {
  const back = backOwner(), calls: string[] = [], contexts: string[] = [];
  let complete = 0;
  class SignIn {
    constructor() {calls.push('create');}
    async inspect() {return {id: 'server', name: 'Verified server', signIn: 'local'};}
    needsIdentityCode() {return false;}
    async inspectLocalIdentity() {return {};}
    async confirmLocal() {}
    serverDescriptor() {return {id: 'server', name: 'Verified server', signIn: 'local'};}
    async signInLocal() {return {kind: 'profiles', profiles: [open, locked], canRemember};}
    async chooseProfile(id: string, pin?: string, remember?: boolean) {
      calls.push(`select:${id}:${pin ?? ''}:${remember === true}`);
      if (api) await selectDirectProfile(api, {authority: 'local', serverId: 'server', accountId: 'account'}, id, {pin, remember});
      else if (pin !== undefined && pin !== '1234') throw new Error('profile_pin_invalid');
    }
    profileRecovery() {throw new Error('not used');}
    dispose() {}
  }
  const {AccountEntryPage: AccountEntry} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), {'../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'}, '../../../platform/negotiation': {negotiationRefusal: () => undefined}, '../../../shell/StartupBoot': {BootWaitLine: 'BootWaitLine'}, 
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    // The real TV approval and invitation modules are loaded, so an unexpected
    // call cannot manufacture a successful opening or parse.
    '../../../screens/accounts/tv-approval-credentials': tvApprovalCredentials,
    '../../../screens/accounts/tv-approval-finalization': tvApprovalFinalization,
    '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../platform/qr-scanner': qrScanner,
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'}, '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'}, '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'}, '../../touch/accounts/SignInPage': {SignInPage: 'PhoneAccountSignIn'},
    react: {...React, default: React},
    'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}, BackHandler: back.api, Platform: {isTV: false}, Dimensions: {get: () => ({width: 390, height: 844})}, NativeModules: {}, View: 'View', Text: 'Text', ScrollView: 'ScrollView'},
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src': {},
    '../../../../../../packages/client-core/src/sign-in': {},
    '../../../../../../packages/client-core/src/route-identity': {routeOrigin},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError: class extends Error {}},
    '../../../../../../packages/client-core/src/server-messages': serverMessages, '../../../../../../packages/client-core/src/portico-services-native': porticoServicesNative,
    '../../../kit/accounts/AccountBackdrop': {AccountBackdrop: 'AccountBackdrop'}, '../../../kit/accounts/PorticoAccountSignOutConfirm': {PorticoAccountSignOutConfirm: 'AccountSignOutConfirm'},
    '../../tv/accounts/FindServerPage': {TVFindServerPage: 'TVFindServer'},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError: (_: unknown, context: string) => {contexts.push(context); return presentError(_, context as 'profiles' | 'sign-in');}},
    '../../../kit/theme': {useTheme: () => theme}, '../../../kit/states': {StateLayout: 'Layout'},
    '../../../kit/controls': {FormError, Button: 'Button', Focusable: 'Focusable', TextField: 'Field'}, '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfilePicker: 'Picker'},
    '../../../kit/Icon': {Icon: 'Icon'},
    '../../../platform/account-work': accountWork, '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {}}, '../../../platform/server-sign-in': {NativeServerSignIn: SignIn},
    '../../../platform/portico-sign-in': {}, '../../../platform/server-connections': {browseNearby: async () => []},
    '../../../platform/tv-sign-in': {}, '../../../platform/account-authority': {}, '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../tv/auth': {},
    '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'},
    '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}}, '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false}, '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'}, '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'}, '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'}, '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'}, '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'}, '../../../platform/account-workspace': {NativeAccountWorkspace: class {constructor() {throw new Error('unexpected_account_workspace');}}}, '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'},
    '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, '../../../shell/after-entry': {afterEntry: {request: (route: {kind: string}, profileId: string) => {afterEntryLog.push(`request:${route.kind}:${profileId}`);}, clear: () => {afterEntryLog.push('clear');}, take() {}}}, '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'},
    '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/accounts/PhoneOwnerReset': {PhoneOwnerReset: 'PhoneOwnerReset'},
    '../../touch/accounts/SetupPage': {SetupPage: 'NativeSetup'},
    '../../../screens/accounts/directory-chooser': {directoryRows: () => [], directoryFailure: () => 'other', directoryOfflineBody: () => ({key: 'web.chooser.unreachableBodyNever'})},
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = AccountEntry({onComplete: () => {complete++;}});});
  await act(() => host.mount());
  await act(() => tree.props.onLocal());
  await act(() => tree.props.onAddressChange('https://verified.example'));
  await act(() => tree.props.onContinue());
  await act(() => {tree.props.onUsernameChange('person'); tree.props.onPasswordChange('test password');});
  await act(() => tree.props.onSignIn());
  const remember = () => parts(tree).find(n => n.type === 'Remember');
  const picker = () => parts(tree).find(n => n.type === 'Picker');
  return {calls, host, tree: () => tree, remember, picker, complete: () => complete};
}

test('the sign-in picker offers Remember this profile on this device under the faces only where the server allows it', async () => {
  for (const allowed of [true, false]) {
    const f = await entry(allowed);
    try {
      assert.equal(!!f.remember(), allowed);
      if (allowed) assert.equal(f.remember().props.checked, true, 'checked by default');
    } finally {await f.host.unmount();}
  }
});

test('a ticked no-PIN profile is remembered when chosen; unticked it is not', async () => {
  for (const ticked of [true, false]) {
    const f = await entry(true);
    try {
      if (!ticked) await act(() => f.remember().props.onChange(false));
      await act(() => f.picker().props.onSelect('open'));
      assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), [`select:open::${ticked}`]);
      assert.equal(f.complete(), 1);
    } finally {await f.host.unmount();}
  }
});

test('a ticked PIN profile sends nothing until its PIN: the tick carries to the PIN page and goes with a correct PIN only', async () => {
  const f = await entry(true);
  try {
    await act(() => f.picker().props.onSelect('locked'));
    assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), [], 'choosing a PIN profile sends nothing');
    assert.equal(f.remember().props.checked, true, 'the PIN page arrives ticked');
    const pin = parts(f.tree()).find(n => n.type === 'PhoneProfilePIN');
    await act(() => pin.props.onSubmit('0000'));
    assert.equal(f.complete(), 0, 'a wrong PIN opens nothing');
    await act(() => pin.props.onSubmit('1234'));
    assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), ['select:locked:0000:true', 'select:locked:1234:true']);
    assert.equal(f.complete(), 1);
  } finally {await f.host.unmount();}
});

test('the PIN page offers no checkbox where the server does not remember, and sends no remember', async () => {
  const f = await entry(false);
  try {
    await act(() => f.picker().props.onSelect('locked'));
    assert.equal(f.remember(), undefined);
    const pin = parts(f.tree()).find(n => n.type === 'PhoneProfilePIN');
    await act(() => pin.props.onSubmit('1234'));
    assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), ['select:locked:1234:false']);
  } finally {await f.host.unmount();}
});


test('AccountEntry launch PIN submission shows rebuilt-server wrong-PIN and Retry-After refusals', async () => {
  const calls: {path: string; body: unknown}[] = [];
  const api = new HttpLocalApi('https://verified.example', 'fixture-token', async (url, init) => {
    assert.equal(init?.method, 'POST');
    calls.push({path: String(url), body: JSON.parse(String(init?.body))});
    const locked = calls.length > 1;
    return new Response(JSON.stringify({error: {code: locked ? 'profile_pin_locked' : 'profile_pin_invalid',
      message: 'diagnostic only', retry: locked, ...(locked ? {retryAfterMs: 29999} : {}), requestId: 'fixture-pin'}}),
      {status: locked ? 429 : 403, headers: {'Content-Type': 'application/json', ...(locked ? {'Retry-After': '30'} : {})}});
  });
  const f = await entry(false, api);
  try {
    await act(() => f.picker().props.onSelect('locked'));
    const pin = () => parts(f.tree()).find(node => node.type === 'PhoneProfilePIN');
    const failure = () => parts(f.tree()).find(node => node.type === FormError)?.props.children;
    await act(() => pin().props.onSubmit('0000'));
    assert.equal(failure(), defaultI18n.t('accounts.profiles.pinFailed'));
    assert.ok(pin(), 'a refused PIN stays on the launch PIN page'); assert.equal(f.complete(), 0);
    await act(() => pin().props.onSubmit('0000'));
    assert.equal(failure(), defaultI18n.t('accounts.profiles.pinLocked', {seconds: 30}));
    assert.equal(f.complete(), 0);
    assert.deepEqual(calls, [
      {path: 'https://verified.example/v1/profiles/locked/select', body: {pin: '0000'}},
      {path: 'https://verified.example/v1/profiles/locked/select', body: {pin: '0000'}},
    ]);
  } finally {await f.host.unmount();}
});

test('on the phone "‹ Profiles" on the PIN screen goes back to Who\'s watching, not to the front door', async () => {
  const f = await entry(false);
  try {
    await act(() => f.picker().props.onSelect('locked'));
    assert.equal(f.tree().type, 'PhoneProfilePIN');
    await act(() => f.tree().props.onBack());
    assert.ok(f.picker(), 'the profiles are shown again');
    assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), [], 'nothing was sent');
  } finally {await f.host.unmount();}
});

test('Add profile and Manage profiles on Who\'s watching open the main profile and ask the shell for Profiles; picking another profile drops that', async () => {
  const f = await entry(false);
  try {
    const picker = f.picker();
    assert.equal(typeof picker.props.onAdd, 'function'); assert.equal(typeof picker.props.onManage, 'function');
    afterEntryLog.length = 0;
    await act(() => picker.props.onManage());
    assert.deepEqual(afterEntryLog, ['request:profiles:open'], 'bound to the main profile');
    assert.deepEqual(f.calls.filter(call => call.startsWith('select:')), ['select:open::false'], 'the main profile, which has no PIN, opens at once');
  } finally {await f.host.unmount();}
  const g = await entry(false);
  try {
    afterEntryLog.length = 0;
    await act(() => g.picker().props.onSelect('locked'));
    assert.deepEqual(afterEntryLog, ['clear'], 'choosing a profile to watch is not managing');
  } finally {await g.host.unmount();}
});
