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
import {moveOfferDays} from '../../../packages/client-core/src/sign-in';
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
type FixtureOptions = Readonly<{providers?: boolean; setupRequired?: boolean; providerTransaction?: any; inspectFails?: (origin: string) => boolean; tv?: boolean; requiredTwoStep?: boolean;
  /** What the server at the address answers to the first question, `GET /v1/system`. */ server?: Record<string, unknown>;
  /** The certificate is not proved yet: a person reads its 12-character code first. */ unproved?: boolean; refused?: boolean; session?: boolean;
  nearby?: readonly {origin: string; server: {name: string; setupRequired?: boolean}}[]}>;

async function fixture(initialStage: 'welcome' | 'address' = 'welcome', options: FixtureOptions = {}) {
  const events: string[] = [], stages: NativeAccountEntryStage[] = [], inspected: string[] = [], back = new Set<() => boolean>();
  const opened: string[] = [], sent: [string, string][] = [];
  let tree: any, phase = 'render', complete = 0, observed = true, providerCalls = 0, prepareCalls = 0, proved = false;
  const credentials = {synchronize: async () => {}, getSnapshot: () => ({session: options.session ? {account: {id: 'account', username: 'person'}, familyId: 'family'} : undefined})};
  const available = {password: true, registration: false, recovery: false, providers: options.providers
    ? [{id: 'google', enabled: true, native: false, nativeClientIds: []}] : []};
  class Portico {
    async prepare() {prepareCalls++; return available;}
    async provider() {providerCalls++; return options.providerTransaction;}
    dispose() {}
  }
  const codeState = {phase: 'idle'};
  const codeService = {subscribe: () => () => {}, getSnapshot: () => codeState, start: async () => {}, pause() {}, cancel: async () => {}, complete: async () => true};
  class SignIn {
    static parseInvitationEntry = NativeLocalInvitation.parseEntry;
    constructor() {events.push('create-command');}
    async inspect(origin: string) {events.push('inspect'); inspected.push(origin); if (options.inspectFails?.(origin)) throw new Error('refused ' + origin); if (options.server) return this.needsIdentityCode() ? undefined : {id: 'public-server', name: 'Public fixture', ...options.server}; return options.setupRequired
      ? {id: 'public-server', name: 'Public fixture', signIn: 'portico', setupRequired: true, hostedConfigured: true}
      : {id: 'public-server', name: 'Public fixture', signIn: 'local'};}
    needsIdentityCode() {return options.unproved === true && !proved;}
    async confirmIdentityCode(value: string) {events.push('identity-code'); return proved = value === 'AAAA-BBBB-CCCC';}
    async inspectLocalIdentity() {return {};}
    async confirmLocal() {events.push('confirm-identity');}
    serverOrigin() {return 'https://public.example';}
    localTVSignIn() {return codeService;}
    serverDescriptor() {return {id: 'public-server', name: 'Public fixture', signIn: 'local'};}
    async signInLocal(username: string, password: string) {
      events.push('sign-in'); sent.push([username, password]);
      if (options.refused) throw Object.assign(new Error('refused'), {code: 'local_credentials_invalid'});
      if (!options.requiredTwoStep) return {kind: 'challenge', expiresAt: '2099-01-01T00:10:00Z'};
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
    '../../../../../../packages/client-core/src/sign-in': {moveOfferDays, ServerSignInProbe: class {
      async inspect(origin: string) {const found = options.nearby?.find(value => value.origin === origin); return {id: origin, ...found?.server};}
      dispose() {}
    }}, '../../../../../../packages/client-core/src/route-identity': {routeOrigin},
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
    '../../../platform/server-connections': {browseNearby: async () => {events.push('discovery'); return (options.nearby ?? []).map(value => ({baseUrl: value.origin, serverId: value.origin}));}}, '../../../platform/tv-sign-in': {createNativePorticoTVSignIn: () => codeService}, '../../../platform/account-authority': {},
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../tv/auth': {TVCodePresenter: 'TVCodePresenter'}, '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'}, '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'}, '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'}, '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}}, '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false}, '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'}, '../../../platform/account-workspace': {NativeAccountWorkspace: class {constructor() {throw new Error('unexpected_account_workspace');}}}, '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'}, '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'}, '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'}, '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'}, '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'}, 'react-native-qrcode-svg': {default: 'QR'},
  });
  const onStageChange = (...args: NativeAccountEntryStage[]) => {
    assert.equal(phase, 'layout'); assert.equal(args.length, 1, 'the observer receives only the stage, never fields or authority');
    stages.push(args[0]!); events.push('stage:' + args[0]);
  };
  const host = createFabricHookHost(() => {tree = AccountEntry({initialStage, onComplete: () => {complete++;}, onStageChange: observed ? onStageChange : undefined});});
  await act(() => host.mount());
  return {host, stages, events, inspected, back, opened, sent, tree: () => tree, complete: () => complete, providerCalls: () => providerCalls, prepareCalls: () => prepareCalls,
    omitObserver: async () => {observed = false; await host.rerender();}};
}

/** Fills in the rest of the direct sign-in form and submits it. */
async function signIn(f: Awaited<ReturnType<typeof fixture>>) {
  await act(() => {f.tree().props.onUsernameChange('fixture-user'); f.tree().props.onPasswordChange('fixture-password');});
  await act(() => f.tree().props.onSignIn());
}

test('required two-step opens the verified server’s existing web sign-in without entering profiles', async () => {
  const f = await fixture('address', {requiredTwoStep: true});
  try {
    await act(() => f.tree().props.onAddressChange('https://public.example'));
    await signIn(f);
    assert.deepEqual(f.opened, ['https://public.example/sign-in']);
    assert.equal(f.tree().type, 'PhoneFindServer');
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
    await act(() => {f.tree().props.onUsernameChange('fixture-user'); f.tree().props.onPasswordChange('fixture-password');});
    assert.deepEqual(f.stages, ['welcome', 'address'], 'field changes are not observer events');
    await act(() => f.tree().props.onSignIn());
    assert.deepEqual(f.stages, ['welcome', 'address', 'factor']);
    assert.deepEqual(f.events.slice(f.events.indexOf('inspect')).filter(event => !event.startsWith('stage:')), ['inspect', 'confirm-identity', 'sign-in']);
    await act(() => {assert.equal([...f.back][0]!(), true);});
    assert.deepEqual(f.stages, ['welcome', 'address', 'factor', 'address'], 'the observer reports genuine Back, to the direct sign-in form');
    assert.equal(f.tree().type, 'PhoneFindServer'); assert.equal(f.tree().props.address, 'https://public.example', 'Back keeps the address');
    assert.equal(f.complete(), 0); assert.equal(f.prepareCalls(), 0, 'local entry and Back never contact Services');
    await f.omitObserver(); await act(() => f.tree().props.onBack());
    assert.deepEqual(f.stages, ['welcome', 'address', 'factor', 'address'], 'the optional observer does not alter navigation when absent');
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
  await signIn(f);
}

test('a server address typed without a scheme is tried as the web tries it and reaches the server', async () => {
  for (const typed of ['10.0.2.2:8341', '192.168.1.20:32400']) {
    const f = await fixture('address');
    try {
      await enterAddress(f, typed);
      assert.deepEqual(f.inspected, ['http://' + typed], typed);
      assert.equal(f.sent.length, 1, typed);
    } finally {await f.host.unmount();}
  }
});

test('a typed scheme is kept exactly as typed and https is never downgraded', async () => {
  for (const typed of ['http://192.168.1.20:32400', 'https://10.0.2.2:8341', 'https://media.example.com:8443']) {
    const f = await fixture('address');
    try {
      await enterAddress(f, typed);
      assert.deepEqual(f.inspected, [typed], typed);
      assert.equal(f.sent.length, 1, typed);
    } finally {await f.host.unmount();}
  }
});

test('the first candidate that answers is used and a later one is not tried', async () => {
  const f = await fixture('address', {inspectFails: origin => origin.startsWith('http://')});
  try {
    await enterAddress(f, '10.0.2.2:8341');
    assert.deepEqual(f.inspected, ['http://10.0.2.2:8341', 'https://10.0.2.2:8341']);
    assert.equal(f.sent.length, 1);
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
    await signIn(f);
    assert.equal(f.stages.at(-1), 'setup-confirm'); assert.deepEqual(f.sent, [], 'the typed password is never sent');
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
    await signIn(f);
    assert.deepEqual(f.stages, ['address'], 'the address screen stays; nothing navigates away with the focus');
    assert.equal(f.tree().type, 'TVFindServer', 'the same TV address page is still drawn');
    const notices = nodes(f.tree().props.error).filter((node: any) => (node.type === FormError || node.type === 'Text' && node.props.accessibilityRole === 'alert'));
    assert.equal(f.tree().props.address, 'https://public.example', 'the address is not replaced or cleared');
    assert.equal(f.tree().props.password, '', 'setup takes no password, so the typed one is dropped'); assert.deepEqual(f.sent, []);
    assert.deepEqual(notices.map((node: any) => node.props.children), ['Set up this server from a phone or a browser.']);
    assert.equal(notices.some((node: any) => node.props.children === defaultI18n.t('error.unknown')), false, 'the generic refusal is not shown');
  } finally {await f.host.unmount();}
});

test('a refused Portico sign-in is said there, and not carried to Sign in directly to a server when the person turns to it', async () => {
  const refused = {then: (_: unknown, reject: (error: unknown) => void) => reject(Object.assign(new Error('refused'), {code: 'invalid'}))};
  const f = await fixture('welcome', {providers: true, providerTransaction: refused});
  try {
    assert.equal(f.tree().type, 'PhoneAccountSignIn');
    await act(() => f.tree().props.onProvider('google'));
    assert.ok(f.tree().props.error, 'the refusal is said on the sign-in form');
    await act(() => f.tree().props.onLocal());
    assert.equal(f.stages.at(-1), 'address');
    const alerts = nodes(f.tree().props.beforeActions).filter((node: any) => node.type === FormError || node.props?.accessibilityRole === 'alert');
    assert.deepEqual(alerts, [], 'Sign in directly to a server starts clean');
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

const portico = {signIn: 'portico', hostedConfigured: true};
const notice = (f: Awaited<ReturnType<typeof fixture>>) => {
  const said = (node: any): string[] => Array.isArray(node) ? node.flatMap(said) : typeof node === 'string' ? [node] : node?.props ? said(node.props.children) : [];
  return said(f.tree().props.error ?? f.tree().props.status);
};
const porticoNotice = defaultI18n.t('accounts.signIn.usesPorticoNotice', {server: 'Public fixture'});

for (const tv of [false, true]) {
  const device = tv ? 'TV' : 'phone';

  test(`${device}: one press of Sign in inspects the server first and then signs in on it`, async () => {
    const f = await fixture('address', {tv});
    try {
      await enterAddress(f, 'https://public.example');
      assert.deepEqual(f.events.filter(event => event === 'inspect' || event === 'sign-in'), ['inspect', 'sign-in']);
      assert.deepEqual(f.sent, [['fixture-user', 'fixture-password']]);
      assert.equal(f.stages.includes('local'), false, 'the credentials are not asked for a second time');
      assert.equal(f.stages.at(-1), 'factor', 'the server answered with its second step');
    } finally {await f.host.unmount();}
  });

  test(`${device}: a server that uses Portico Accounts never receives the password, and the Portico Account screen says why it opened`, async () => {
    const f = await fixture('welcome', {tv, server: portico});
    try {
      await act(() => f.tree().props.onLocal());
      await enterAddress(f, 'https://public.example');
      assert.deepEqual(f.inspected, ['https://public.example']); assert.deepEqual(f.sent, []);
      assert.equal(f.stages.includes('uses-portico'), false, 'there is no page in between to dismiss');
      assert.equal(f.tree().type, tv ? 'TVCodePresenter' : 'PhoneAccountSignIn'); assert.deepEqual(notice(f), [porticoNotice]);
      if (!tv) assert.equal(f.tree().props.password, '', 'the server password is not left in the account form');
      await act(() => f.tree().props.onLocal());
      assert.equal(f.tree().props.password, '', 'the typed password is gone from the form too'); assert.deepEqual(notice(f), []);
    } finally {await f.host.unmount();}
  });

  test(`${device}: a server in the middle of its move keeps the way to bring the old sign-in, without receiving the password`, async () => {
    const f = await fixture('address', {tv, server: {...portico, move: 'to_portico', moveEndsAt: new Date(Date.now() + 5 * 86_400_000).toISOString()}});
    try {
      await enterAddress(f, 'https://public.example');
      assert.equal(f.stages.at(-1), 'uses-portico'); assert.deepEqual(f.sent, []);
      await act(() => {[...f.back][0]!();});
      assert.equal(f.tree().type, tv ? 'TVFindServer' : 'PhoneFindServer'); assert.equal(f.tree().props.address, 'https://public.example');
      assert.equal(f.tree().props.password, '');
    } finally {await f.host.unmount();}
  });

  test(`${device}: refused credentials stay on the form with its address, the reason and the password field marked`, async () => {
    const f = await fixture('address', {tv, refused: true});
    try {
      await enterAddress(f, 'https://public.example');
      assert.deepEqual(f.stages, ['address']); assert.equal(f.tree().type, tv ? 'TVFindServer' : 'PhoneFindServer');
      assert.equal(f.tree().props.address, 'https://public.example'); assert.equal(f.tree().props.username, 'fixture-user');
      assert.equal(f.tree().props.passwordInvalid, true); assert.equal(notice(f).length, 1);
    } finally {await f.host.unmount();}
  });

  test(`${device}: the server's identity code pauses the sign-in, and proving it finishes the sign-in that was asked for`, async () => {
    const f = await fixture('address', {tv, unproved: true, server: {signIn: 'local'}});
    try {
      await enterAddress(f, 'https://public.example');
      assert.equal(f.stages.at(-1), 'identity-code'); assert.deepEqual(f.sent, [], 'nothing is sent to a server that is not proved');
      const check = async (code: string) => {
        if (tv) {await act(() => f.tree().props.onSubmit(code)); return;}
        await act(() => fieldByLabel(f.tree(), defaultI18n.t('connection.identity.codeLabel')).props.onChangeText(code));
        await act(() => f.tree().props.primaryAction.onPress());
      };
      await check('ZZZZ-ZZZZ-ZZZZ');
      assert.equal(f.stages.at(-1), 'identity-code'); assert.deepEqual(f.sent, [], 'a wrong code sends nothing');
      await check('AAAA-BBBB-CCCC');
      assert.deepEqual(f.sent, [['fixture-user', 'fixture-password']]); assert.equal(f.stages.at(-1), 'factor');
      assert.equal(f.stages.includes('local'), false);
    } finally {await f.host.unmount();}
  });

  test(`${device}: a server found on this network fills its address in, and a new one goes to its setup`, async () => {
    const nearby = [{origin: 'http://192.168.1.20:32500', server: {name: 'Ready server'}}, {origin: 'http://192.168.1.21:32500', server: {name: 'New server', setupRequired: true}}];
    const f = await fixture('address', {tv, nearby, setupRequired: true});
    try {
      assert.deepEqual(f.tree().props.found.map((value: any) => [value.name, value.host, value.setupRequired]),
        [['Ready server', '192.168.1.20:32500', false], ['New server', '192.168.1.21:32500', true]]);
      await act(() => f.tree().props.onPasswordChange('fixture-password'));
      await act(() => f.tree().props.onChoose(nearby[0].origin));
      assert.equal(f.tree().props.address, nearby[0].origin); assert.deepEqual(f.inspected, [], 'choosing a ready server only fills the form in');
      await act(() => f.tree().props.onChoose(nearby[1].origin));
      assert.deepEqual(f.inspected, [nearby[1].origin]); assert.deepEqual(f.sent, []);
      if (tv) assert.equal(f.stages.at(-1), 'address', 'a TV says where setup happens'); else assert.equal(f.stages.at(-1), 'setup-confirm');
    } finally {await f.host.unmount();}
  });

  test(`${device}: Use a code from another device inspects the server and shows that server's own code`, async () => {
    const f = await fixture('address', {tv});
    try {
      await act(() => {f.tree().props.onAddressChange('https://public.example'); f.tree().props.onUsernameChange('fixture-user'); f.tree().props.onPasswordChange('fixture-password');});
      await act(() => f.tree().props.onCode());
      assert.deepEqual(f.inspected, ['https://public.example']); assert.deepEqual(f.sent, [], 'a code needs no password');
      assert.equal(f.stages.at(-1), 'tv');
      if (tv) {assert.equal(f.tree().type, 'TVCodePresenter'); assert.equal(f.tree().props.mode, 'local'); assert.equal(f.tree().props.serverName, 'Public fixture');}
      await act(() => {[...f.back][0]!();});
      assert.equal(f.tree().type, tv ? 'TVFindServer' : 'PhoneFindServer'); assert.equal(f.tree().props.address, 'https://public.example');
    } finally {await f.host.unmount();}
  });

  test(`${device}: Use a code from another device on a server that uses Portico Accounts goes to the Portico Account screen`, async () => {
    const f = await fixture('welcome', {tv, server: portico});
    try {
      await act(() => f.tree().props.onLocal());
      await act(() => f.tree().props.onAddressChange('https://public.example'));
      await act(() => f.tree().props.onCode());
      assert.equal(f.tree().type, tv ? 'TVCodePresenter' : 'PhoneAccountSignIn'); assert.deepEqual(notice(f), [porticoNotice]);
      if (tv) assert.equal(f.tree().props.mode, 'portico');
    } finally {await f.host.unmount();}
  });
}

test('Forgot password? opens the sign-in page of the server that was typed, and never that of a server using Portico Accounts', async () => {
  for (const server of [{signIn: 'local'}, portico]) {
    const f = await fixture('address', {server});
    try {
      await act(() => f.tree().props.onAddressChange('https://public.example'));
      await act(() => f.tree().props.onForgot());
      assert.deepEqual(f.opened, server === portico ? [] : ['https://public.example/sign-in']); assert.deepEqual(f.sent, []);
    } finally {await f.host.unmount();}
  }
});
