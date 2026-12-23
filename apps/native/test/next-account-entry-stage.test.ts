// @fabric-react
import * as porticoServicesNative from '../../../packages/client-core/src/portico-services-native';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import {FormError, formErrorModule} from './helpers/form-error.mjs';
import * as accountWork from '../src-next/platform/account-work';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import {routeOrigin} from '../../../packages/client-core/src/route-identity';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import {NativeLocalInvitation} from '../src-next/platform/local-invitation';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as tvApprovalCredentials from '../src-next/screens/accounts/tv-approval-credentials';
import * as tvApprovalFinalization from '../src-next/screens/accounts/tv-approval-finalization';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import * as directoryChooser from '../src-next/screens/accounts/directory-chooser';
import * as qrScanner from '../src-next/platform/qr-scanner';
import type {NativeAccountEntryStage} from '../src-next/pages/shared/accounts/AccountEntryPage';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
// The pickers and the PIN screen are shared pieces whose slots hold what layouts kept in beforeActions.
const parts = (tree: any): any[] => tree?.type === 'PhoneWhosWatching' ? [...nodes(tree.props.picker), ...nodes(tree.props.children)] : tree?.type === 'PhoneProfilePIN' ? [tree, ...nodes(tree.props.remember), ...nodes(tree.props.status), ...nodes(tree.props.hints)] : nodes(tree?.props.beforeActions);
type FixtureOptions = Readonly<{providers?: boolean; setupRequired?: boolean; providerTransaction?: any; inspectFails?: (origin: string) => boolean; tv?: boolean; requiredTwoStep?: boolean}>;

async function fixture(initialStage: 'welcome' | 'address' = 'welcome', options: FixtureOptions = {}) {
  const events: string[] = [], stages: NativeAccountEntryStage[] = [], inspected: string[] = [], back = new Set<() => boolean>();
  const opened: string[] = [];
  let tree: any, phase = 'render', complete = 0, observed = true, providerCalls = 0, prepareCalls = 0;
  const credentials = {synchronize: async () => {}, getSnapshot: () => ({session: undefined})};
  const available = {password: true, registration: false, recovery: false, providers: options.providers
    ? [{id: 'google', enabled: true, native: false, nativeClientIds: []}] : []};
  class Portico {
    async prepare() {prepareCalls++; return available;}
    async provider() {providerCalls++; return options.providerTransaction;}
    dispose() {}
  }
  class SignIn {
    static parseInvitationEntry = NativeLocalInvitation.parseEntry;
    constructor() {events.push('create-command');}
    async inspect(origin: string) {events.push('inspect'); inspected.push(origin); if (options.inspectFails?.(origin)) throw new Error('refused ' + origin); return options.setupRequired
      ? {id: 'public-server', name: 'Public fixture', signIn: 'portico', setupRequired: true, hostedConfigured: true}
      : {id: 'public-server', name: 'Public fixture', signIn: 'local'};}
    needsIdentityCode() {return false;}
    async inspectLocalIdentity() {return {};}
    async confirmLocal() {events.push('confirm-identity');}
    serverOrigin() {return 'https://public.example';}
    serverDescriptor() {return {id: 'public-server', name: 'Public fixture', signIn: 'local'};}
    async signInLocal() {
      assert.ok(options.requiredTwoStep);
      return {kind: 'required-setup', requirement: 'two-step', serverName: 'Public fixture', serverOrigin: this.serverOrigin()};
    }
    dispose() {events.push('dispose-command');}
  }
  // These adapters forward the screen's dependency lists to the real hooks.
  const {AccountEntryPage: AccountEntry} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), {'../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'}, '../../../platform/negotiation': {negotiationRefusal: () => undefined}, '../../../shell/StartupBoot': {BootWaitLine: 'BootWaitLine'}, 
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../platform/qr-scanner': qrScanner,
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'}, '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'}, '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'}, '../../touch/accounts/SignInPage': {SignInPage: 'PhoneAccountSignIn'},
    '../../../screens/accounts/tv-approval-finalization': tvApprovalFinalization, '../../../screens/accounts/tv-approval-credentials': tvApprovalCredentials,
    react: {...React, default: React,
      // The harness forwards the component’s dependency array unchanged.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      useLayoutEffect: (create: () => void | (() => void), deps: readonly unknown[]) => React.useLayoutEffect(() => {phase = 'layout'; try {return create();} finally {phase = 'render';}}, deps),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      useEffect: (create: () => void | (() => void), deps: readonly unknown[]) => React.useEffect(() => {phase = 'passive'; try {return create();} finally {phase = 'render';}}, deps)},
    'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}, BackHandler: {addEventListener: (_: string, handler: () => boolean) => {back.add(handler); return {remove: () => back.delete(handler)};}}, Platform: {isTV: options.tv === true}, NativeModules: {PorticoAccountAuth: {canOpenBrowser: options.providers === true}}, Linking: {openURL: async (url: string) => {opened.push(url);}}, View: 'View', Text: 'Text'},
    '../../../../../../packages/i18n/src': {defaultI18n}, '../../../../../../packages/client-core/src': {},
    '../../../../../../packages/client-core/src/sign-in': {}, '../../../../../../packages/client-core/src/route-identity': {routeOrigin},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError: class extends Error {}},
    '../../../../../../packages/client-core/src/server-messages': serverMessages, '../../../../../../packages/client-core/src/portico-services-native': porticoServicesNative,
    '../../../kit/accounts/AccountBackdrop': {AccountBackdrop: 'AccountBackdrop'}, '../../../kit/accounts/PorticoAccountSignOutConfirm': {PorticoAccountSignOutConfirm: 'AccountSignOutConfirm'},
    '../../tv/accounts/FindServerPage': {TVFindServerPage: 'TVFindServer'},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError}, '../../../kit/theme': {useTheme: () => createTheme({isTV: options.tv === true, width: options.tv ? 1920 : 390})},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/accounts/PhoneOwnerReset': {PhoneOwnerReset: 'PhoneOwnerReset'},
    '../../touch/accounts/SetupPage': {SetupPage: 'NativeSetup'},
    '../../../screens/accounts/directory-chooser': directoryChooser,
    '../../../kit/states': {StateLayout: 'Layout'}, '../../../kit/controls': {FormError, Button: 'Button', TextField: 'Field'}, '../../../kit/Icon': {Icon: 'Icon'}, '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfilePicker: 'Picker'},
    '../../../platform/account-work': accountWork, '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {accountCredentials: () => credentials}}, '../../../platform/server-sign-in': {NativeServerSignIn: SignIn}, '../../../platform/portico-sign-in': {NativePorticoSignIn: Portico},
    '../../../platform/server-connections': {browseNearby: async () => {events.push('discovery'); return [];}}, '../../../platform/tv-sign-in': {createNativePorticoTVSignIn: () => ({subscribe: () => () => {}, getSnapshot: () => ({phase: 'idle'}), start: async () => {}, pause() {}, cancel: async () => {}, complete: async () => true})}, '../../../platform/account-authority': {},
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../tv/auth': {TVCodePresenter: 'TVCodePresenter'}, '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'}, '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'}, '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'}, '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}}, '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false}, '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'}, '../../../platform/account-workspace': {NativeAccountWorkspace: class {constructor() {throw new Error('unexpected_account_workspace');}}}, '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'}, '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'}, '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'}, '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'}, '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'}, 'react-native-qrcode-svg': {default: 'QR'},
  });
  const onStageChange = (...args: NativeAccountEntryStage[]) => {
    assert.equal(phase, 'layout'); assert.equal(args.length, 1, 'the observer receives only the stage, never fields or authority');
    stages.push(args[0]!); events.push('stage:' + args[0]);
  };
  const host = createFabricHookHost(() => {tree = AccountEntry({initialStage, onComplete: () => {complete++;}, onStageChange: observed ? onStageChange : undefined});});
  await act(() => host.mount());
  return {host, stages, events, inspected, back, opened, tree: () => tree, complete: () => complete, providerCalls: () => providerCalls, prepareCalls: () => prepareCalls,
    omitObserver: async () => {observed = false; await host.rerender();}};
}

test('required two-step opens the verified server’s existing web sign-in without entering profiles', async () => {
  const f = await fixture('address', {requiredTwoStep: true});
  try {
    await act(() => f.tree().props.onAddressChange('https://public.example'));
    await act(() => f.tree().props.onContinue());
    assert.equal(f.tree().type, 'PhoneServerSignIn');
    await act(() => f.tree().props.onSignIn());
    assert.deepEqual(f.opened, ['https://public.example/sign-in']);
    assert.equal(f.tree().type, 'PhoneServerSignIn');
    assert.equal(f.complete(), 0);
  } finally {await f.host.unmount();}
});

test('AccountEntry reports initial/current stages in layout before discovery, preserving real commands and reporting Back without reopening policy', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.stages, ['welcome']); assert.deepEqual(f.events, ['stage:welcome']); assert.equal(f.tree().type, 'PhoneAccountSignIn'); assert.equal(f.prepareCalls(), 0);
    await act(() => f.tree().props.onLocal());
    assert.deepEqual(f.stages, ['welcome', 'address']);
    assert.ok(f.events.indexOf('stage:address') < f.events.indexOf('discovery'), 'capture retirement precedes address-stage passive work');
    await act(() => f.tree().props.onAddressChange('https://public.example'));
    assert.deepEqual(f.stages, ['welcome', 'address'], 'field changes are not observer events');
    await act(() => f.tree().props.onContinue());
    assert.deepEqual(f.stages, ['welcome', 'address', 'local']); assert.ok(f.events.includes('inspect')); assert.ok(f.events.includes('confirm-identity'));
    assert.equal(f.tree().type, 'PhoneServerSignIn');
    await act(() => {f.tree().props.onUsernameChange('fixture-user'); f.tree().props.onPasswordChange('fixture-password');});
    assert.deepEqual(f.stages, ['welcome', 'address', 'local']);
    await act(() => {assert.equal([...f.back][0]!(), true);});
    assert.deepEqual(f.stages, ['welcome', 'address', 'local', 'address'], 'the observer reports genuine Back, to Find your server');
    assert.equal(f.tree().type, 'PhoneFindServer'); assert.equal(f.tree().props.address, 'https://public.example', 'Back keeps the address');
    assert.equal(f.complete(), 0); assert.equal(f.prepareCalls(), 0, 'local entry and Back never contact Services');
    await f.omitObserver(); await act(() => f.tree().props.onBack());
    assert.deepEqual(f.stages, ['welcome', 'address', 'local', 'address'], 'the optional observer does not alter navigation when absent');
    assert.equal(f.tree().type, 'PhoneAccountSignIn');
  } finally {await f.host.unmount();}
  assert.equal(f.back.size, 0);
});

test('an entry starting at address reports address only, never a synthetic welcome', async () => {
  const f = await fixture('address');
  try {assert.deepEqual(f.stages, ['address']); assert.ok(f.events.indexOf('stage:address') < f.events.indexOf('discovery'));}
  finally {await f.host.unmount();}
});

async function enterAddress(f: Awaited<ReturnType<typeof fixture>>, typed: string) {
  await act(() => f.tree().props.onAddressChange(typed));
  await act(() => f.tree().props.onContinue());
}

test('a server address typed without a scheme is tried as the web tries it and reaches the server', async () => {
  for (const typed of ['10.0.2.2:8341', '192.168.1.20:32400']) {
    const f = await fixture('address');
    try {
      await enterAddress(f, typed);
      assert.deepEqual(f.inspected, ['http://' + typed], typed);
      assert.equal(f.stages.at(-1), 'local', typed);
    } finally {await f.host.unmount();}
  }
});

test('a typed scheme is kept exactly as typed and https is never downgraded', async () => {
  for (const typed of ['http://192.168.1.20:32400', 'https://10.0.2.2:8341', 'https://media.example.com:8443']) {
    const f = await fixture('address');
    try {
      await enterAddress(f, typed);
      assert.deepEqual(f.inspected, [typed], typed);
      assert.equal(f.stages.at(-1), 'local', typed);
    } finally {await f.host.unmount();}
  }
});

test('the first candidate that answers is used and a later one is not tried', async () => {
  const f = await fixture('address', {inspectFails: origin => origin.startsWith('http://')});
  try {
    await enterAddress(f, '10.0.2.2:8341');
    assert.deepEqual(f.inspected, ['http://10.0.2.2:8341', 'https://10.0.2.2:8341']);
    assert.equal(f.stages.at(-1), 'local');
  } finally {await f.host.unmount();}
});

const providerFields = (tree: any) => parts(tree).filter((node: any) => node.type === 'Field');
const fieldByLabel = (tree: any, label: string) => providerFields(tree).find((node: any) => String(node.props.label).startsWith(label))!;

test('actual AccountEntry seeds the committed provider name once and a newer draft render cannot re-seed it', async () => {
  const f = await fixture('welcome', {providers: true, providerTransaction: {transactionId: 'provider-original', provider: 'google',
    status: 'pending', needsUsername: true, suggestedName: 'Suggested Name', mfaRequired: false, contactVerified: false}});
  try {
    assert.equal(f.tree().type, 'PhoneAccountSignIn'); assert.equal(f.prepareCalls(), 0);
    await act(() => f.tree().props.onProvider('google'));
    assert.equal(f.prepareCalls(), 1, 'the first account action prepares the account client once');
    assert.equal(f.providerCalls(), 1);
    assert.equal(f.stages.at(-1), 'provider');
    const name = defaultI18n.t('auth.yourName');
    assert.equal(fieldByLabel(f.tree(), name).props.value, 'Suggested Name', 'the draft this commit published takes the suggestion');
    // A newer draft render must leave the opening's once-per-transaction seed alone, even cleared.
    await act(() => fieldByLabel(f.tree(), name).props.onChangeText(''));
    assert.equal(fieldByLabel(f.tree(), name).props.value, '');
    await f.host.rerender();
    assert.equal(fieldByLabel(f.tree(), name).props.value, '', 'a later render never borrows its newer draft back into the original opening');
    assert.equal(f.providerCalls(), 1);
  } finally {await f.host.unmount();}
});

test('a server that needs setup opens the setup screen after the confirmation, with one target kept across renders', async () => {
  const f = await fixture('address', {setupRequired: true});
  try {
    await act(() => f.tree().props.onAddressChange('https://public.example'));
    await act(() => f.tree().props.onContinue());
    assert.equal(f.stages.at(-1), 'setup-confirm');
    await act(() => f.tree().props.primaryAction.onPress());
    assert.equal(f.stages.at(-1), 'setup');
    const first = f.tree();
    assert.equal(first.type, 'NativeSetup');
    assert.equal(first.props.target.origin, 'https://public.example');
    assert.equal(first.props.target.server.id, 'public-server');
    await f.host.rerender();
    assert.equal(f.tree().props.target, first.props.target, 'a re-render keeps the same target, so the screen keeps its controller');
    await act(() => f.tree().props.onLeave());
    assert.equal(f.stages.at(-1), 'setup-confirm', 'Back from the choice returns to the confirmation');
  } finally {await f.host.unmount();}
});

test('a TV that reaches a server nobody has set up says where setup happens and leaves the address field in place', async () => {
  const f = await fixture('address', {setupRequired: true, tv: true});
  try {
    await act(() => f.tree().props.onAddressChange('https://public.example'));
    await act(() => f.tree().props.onContinue());
    assert.deepEqual(f.stages, ['address'], 'the address screen stays; nothing navigates away with the focus');
    assert.equal(f.tree().type, 'TVFindServer', 'the same TV address page is still drawn');
    const notices = nodes(f.tree().props.error).filter((node: any) => (node.type === FormError || node.type === 'Text' && node.props.accessibilityRole === 'alert'));
    assert.equal(f.tree().props.address, 'https://public.example', 'the address is not replaced or cleared');
    assert.deepEqual(notices.map((node: any) => node.props.children), ['Set up this server from a phone or a browser.']);
    assert.equal(notices.some((node: any) => node.props.children === defaultI18n.t('error.unknown')), false, 'the generic refusal is not shown');
  } finally {await f.host.unmount();}
});

test('a refused Portico sign-in is said there, and not carried to Use a local server when the person turns to it', async () => {
  const refused = {then: (_: unknown, reject: (error: unknown) => void) => reject(Object.assign(new Error('refused'), {code: 'invalid'}))};
  const f = await fixture('welcome', {providers: true, providerTransaction: refused});
  try {
    assert.equal(f.tree().type, 'PhoneAccountSignIn');
    await act(() => f.tree().props.onProvider('google'));
    assert.ok(f.tree().props.error, 'the refusal is said on the sign-in form');
    await act(() => f.tree().props.onLocal());
    assert.equal(f.stages.at(-1), 'address');
    const alerts = nodes(f.tree().props.beforeActions).filter((node: any) => node.type === FormError || node.props?.accessibilityRole === 'alert');
    assert.deepEqual(alerts, [], 'Use a local server starts clean');
  } finally {await f.host.unmount();}
});


test('a fresh TV local-server opening from the direct QR code screen empties the previous draft', async () => {
  const f = await fixture('welcome', {tv: true});
  try {
    assert.equal(f.tree().type, 'TVCodePresenter');
    await act(() => f.tree().props.onLocal());
    await act(() => f.tree().props.onAddressChange('https://previous.example'));
    assert.equal(f.tree().props.address, 'https://previous.example');
    await act(() => f.tree().props.onBack());
    assert.equal(f.tree().type, 'TVCodePresenter');
    await act(() => f.tree().props.onLocal());
    assert.equal(f.tree().props.address, '');
    assert.deepEqual(f.inspected, [], 'opening a new draft never sends the old address');
  } finally {await f.host.unmount();}
});
