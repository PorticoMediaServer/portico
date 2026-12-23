// @fabric-react
import * as porticoServicesNative from '../../../packages/client-core/src/portico-services-native';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import {createTVMenuPolicy} from '../src-next/platform/tv-menu-policy';
import * as accountWork from '../src-next/platform/account-work';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as tvApprovalCredentials from '../src-next/screens/accounts/tv-approval-credentials';
import * as tvApprovalFinalization from '../src-next/screens/accounts/tv-approval-finalization';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as qrScanner from '../src-next/platform/qr-scanner';
import * as profileManagement from '../../../packages/client-core/src/profile-management';
import * as identityClient from '../../../packages/client-core/src/identity-client';
import * as profileAvatars from '../src-next/platform/profile-avatars';
import * as lifetime from '../src-next/screens/settings-live/lifetime';
import * as shellModel from '../src-next/shell/model';
import * as accountFormValues from '../src-next/screens/accounts/account-form-values';
import {profileArtColors} from '@portico/design';
import {posix} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {routeOrigin} from '../../../packages/client-core/src/route-identity';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const profile = {id: 'locked', name: 'Actual locked profile', art: 'mint', primary: false, pinRequired: true};
const theme = createTheme({isTV: true, width: 1920}), menuCalls: string[] = [];
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
// The pickers and the PIN screen are shared pieces whose slots hold what layouts kept in beforeActions.
const parts = (tree: any): any[] => tree?.type === 'PhoneWhosWatching' ? [...nodes(tree.props.picker), ...nodes(tree.props.children)] : tree?.type === 'PhoneProfilePIN' ? [tree, ...nodes(tree.props.remember), ...nodes(tree.props.status), ...nodes(tree.props.hints)] : nodes(tree?.props.beforeActions);
function backOwner() {
  const listeners = new Set<() => boolean>();
  return {listeners, api: {addEventListener: (_: string, handler: () => boolean) => {listeners.add(handler); return {remove: () => listeners.delete(handler)};}}};
}
// Stubs written from pages/shared/accounts (the entry page), re-pointed for a module loaded from shell/ (the accounts route).
const fromAccounts = (modules: Record<string, unknown>) => Object.fromEntries(Object.entries(modules).map(([key, value]) => {
  if (!key.startsWith('.')) return [key, value];
  const path = posix.relative('src-next/shell', posix.join('src-next/pages/shared/accounts', key));
  return [path.startsWith('.') ? path : `./${path}`, value];
}));
const shared = (back: Awaited<ReturnType<typeof backOwner>>) => ({
  react: {...React, default: React},
  'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}, BackHandler: back.api, Platform: {OS: 'ios', isTV: true}, Dimensions: {get: () => ({width: 1920, height: 1080})}, NativeModules: {}, TVEventControl: {enableTVMenuKey: () => menuCalls.push('enable'), disableTVMenuKey: () => menuCalls.push('disable')}, View: 'View', Text: 'Text', ScrollView: 'ScrollView'},
  '../../../../../../packages/i18n/src': {defaultI18n},
  '../../../../../../packages/client-core/src/route-identity': {routeOrigin},
  '../../../../../../packages/client-core/src/server-address': serverAddress,
  '../../../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: 'PIN refused'})},
  '../../../kit/theme': {useTheme: () => theme}, '../../../kit/states': {StateLayout: 'Layout'},
  '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'Field'}, '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfilePicker: 'Picker'},
  '../../../kit/overlays': {BottomSheet: 'BottomSheet'}, '../../../kit/Icon': {Icon: 'Icon'},
  '../../../platform/offline-downloads': {offlineDownloads: {getSnapshot: () => ({entries: []}), remove: async () => {}}, offlineOwnerKey: () => 'owner'},
  '../../../screens/accounts/sign-out-downloads': {removeCapturedDownloads: async () => 0},
  '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../tv/auth': {TVProfilePINForm: 'PIN', TVForgotPINHandoff: 'Forgot', TVFrontDoor: 'Front', TVCodePresenter: 'Code',
    TVCredentialForm: 'Credentials', TVVerificationForm: 'Factor', TVRequiredSetupHandoff: 'Required', TVWhosWatching: 'WhosWatching', TVProfileSwitchPage: 'SwitchPage'},
    '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'},
});

test('TV entry Forgot PIN keeps the same account operation and returns to the same pad with empty boxes', async () => {
  const back = backOwner(), calls: string[] = [];
  menuCalls.length = 0;
  const service = {subscribe: () => () => {}, getSnapshot: () => ({phase: 'pending'}), start: async () => {},
    cancel: async () => {calls.push('cancel-code');}, pause: () => {calls.push('pause-code');}};
  class SignIn {
    constructor() {calls.push('create');}
    async inspect() {return {id: 'server', name: 'Verified server', signIn: 'local'};}
    needsIdentityCode() {return false;}
    async inspectLocalIdentity() {return {};}
    async confirmLocal() {}
    serverDescriptor() {return {id: 'server', name: 'Verified server', signIn: 'local'};}
    serverOrigin() {return 'https://verified.example';}
    localTVSignIn() {return service;}
    async signInLocal() {calls.push('credentials'); return {kind: 'profiles', profiles: [profile]};}
    async chooseProfile() {calls.push('select');}
    dispose() {calls.push('dispose');}
  }
  const menu = await screenModule(new URL('../src-next/platform/tv-menu.ts', import.meta.url), {
    react: shared(back).react, 'react-native': shared(back)['react-native'], './tv-menu-policy': {createTVMenuPolicy},
  });
  const {AccountEntryPage: AccountEntry} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), {'../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'}, '../../../platform/negotiation': {negotiationRefusal: () => undefined}, '../../../shell/StartupBoot': {BootWaitLine: 'BootWaitLine'}, 
    '../../../platform/tv-menu': menu,
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    '../../../screens/accounts/tv-approval-credentials': tvApprovalCredentials, '../../../screens/accounts/tv-approval-finalization': tvApprovalFinalization,
    '../../../../../../packages/client-core/src/join-link': joinLink, '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../platform/qr-scanner': qrScanner, '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'}, '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'}, '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'}, '../../touch/accounts/SignInPage': {SignInPage: 'PhoneAccountSignIn'},
    ...shared(back), '../../../../../../packages/client-core/src': {},
    '../../../../../../packages/client-core/src/sign-in': {},
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError: class extends Error {}},
    '../../../../../../packages/client-core/src/server-messages': serverMessages, '../../../../../../packages/client-core/src/portico-services-native': porticoServicesNative,
    '../../../kit/accounts/AccountBackdrop': {AccountBackdrop: 'AccountBackdrop'}, '../../../kit/accounts/PorticoAccountSignOutConfirm': {PorticoAccountSignOutConfirm: 'AccountSignOutConfirm'},
    '../../tv/accounts/FindServerPage': {TVFindServerPage: 'TVFindServer'},
    '../../../platform/account-work': accountWork, '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {}}, '../../../platform/server-sign-in': {NativeServerSignIn: SignIn},
    '../../../platform/portico-sign-in': {}, '../../../platform/server-connections': {browseNearby: async () => []},
    '../../../platform/tv-sign-in': {}, '../../../platform/account-authority': {}, 'react-native-qrcode-svg': {default: 'QR'},
    '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}}, '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false}, '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'}, '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'}, '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'}, '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'}, '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'}, '../../../platform/account-workspace': {NativeAccountWorkspace: class {constructor() {throw new Error('unexpected_account_workspace');}}}, '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'},
    '../../../screens/accounts/profile-pin-failure': {profilePinFailureText: () => undefined}, '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../../touch/accounts/ProfileSwitchPage': {ProfileSwitchPage: 'ProfileSwitchPage', ProfileSwitchStatus: 'ProfileSwitchStatus'}, '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'},
    '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/accounts/PhoneOwnerReset': {PhoneOwnerReset: 'PhoneOwnerReset'},
    '../../touch/accounts/SetupPage': {SetupPage: 'NativeSetup'},
    '../../../screens/accounts/directory-chooser': {directoryRows: () => [], directoryFailure: () => 'other', directoryOfflineBody: () => ({key: 'web.chooser.unreachableBodyNever'})},
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = AccountEntry({onComplete: () => {calls.push('complete');}});});
  await act(() => host.mount());
  try {
    assert.deepEqual(menuCalls, ['disable'], 'the root front door permits the native Menu exit');
    await act(() => tree.props.onLocal());
    assert.equal(menuCalls.at(-1), 'enable', 'a non-root entry retains Menu delivery');
    await act(() => tree.props.onAddressChange('https://verified.example'));
    await act(() => tree.props.onContinue());
    assert.equal(tree.type, 'Code');
    const codeStatus = tree.props.status, statusChildren = React.Children.toArray(codeStatus.props.children);
    assert.equal(statusChildren.some(child => typeof child === 'string'), false, 'the TV code status never hands a bare string to a View');
    assert.equal(statusChildren.some(child => React.isValidElement<{children?: React.ReactNode}>(child) && child.props.children === defaultI18n.t('activation.codeRefreshes')), false,
      'the refresh note is drawn once, in the code card, not repeated over the buttons');
    await act(() => tree.props.onTypeCredentials());
    assert.equal(tree.type, 'Credentials');
    await act(() => {tree.props.onUsernameChange('person'); tree.props.onPasswordChange('test password');});
    await act(() => tree.props.onSubmit());
    assert.equal(tree.type, 'WhosWatching', 'the TV picker is the centred composition, with no Back or management buttons');
    assert.equal(tree.props.secondaryAction, undefined);
    const picker = nodes(tree.props.children).find(n => n.type === 'Picker');
    // The shared profile region owns the first-face entry (next-family-focus-ids runs
    // the real picker): the caller supplies the explicit TV opening identity and the
    // server's face order, and never invents a remembered preference before focus.
    assert.equal(picker.props.focusScope, 'tv.auth.profiles.server', 'the TV picker opens its explicit profile region');
    assert.equal(picker.props.profiles[0].id, profile.id, 'the fixed entry resolves to the server\'s first offered profile');
    assert.equal(picker.props.preferredProfileId, undefined, 'no remembered face exists before this operation focuses one');
    await act(async () => {picker.props.onFocusChange(profile.id); await host.rerender();});
    const focused = nodes(tree.props.children).find(n => n.type === 'Picker');
    assert.equal(focused.props.preferredProfileId, profile.id, 'the original operation remembers the face it actually focused');
    await act(() => focused.props.onSelect(profile.id));
    assert.equal(tree.type, 'PIN');
    await act(() => tree.props.onCodeChange('12'));
    const baseline = [...calls];
    await act(() => tree.props.onForgotPIN());
    assert.equal(tree.type, 'Forgot');
    assert.equal(tree.props.profileName, profile.name);
    assert.equal(tree.props.serverAddress, 'https://verified.example');
    assert.equal(tree.props.server.signIn, 'local', 'a local server: its own profile page');
    assert.deepEqual(calls, baseline, 'opening the public hand-off has no sign-out, selection, polling or operation retirement');
    await act(() => tree.props.onBack());
    assert.equal(tree.type, 'PIN'); assert.equal(tree.props.profile.id, profile.id); assert.equal(tree.props.code, '');
    await act(() => tree.props.onForgotPIN());
    await act(() => {assert.equal([...back.listeners][0]!(), true);});
    assert.equal(tree.type, 'PIN'); assert.equal(tree.props.code, '');
    assert.deepEqual(calls, baseline);
  } finally {await host.unmount();}
  assert.equal(calls.filter(c => c === 'dispose').length, 1, 'the operation retires only at actual entry unmount');
  assert.equal(menuCalls.at(-1), 'disable', 'unmount returns Menu delivery to the next owner');
});

test('TV profile-switch hand-off preserves its current family, selection controller and server PIN attempts', async () => {
  const back = backOwner(), attempts: unknown[][] = [];
  let calls = 0, exited = 0;
  const current = {sessionFamilyId: 'current-family', viewer: {serverId: 'server', accountId: 'account', profileId: 'current'}};
  const {ProfilesPage} = await screenModule(new URL('../src-next/pages/tv/accounts/ProfilesPage.tsx', import.meta.url), {
    react: React, '../../../../../../packages/i18n/src': {defaultI18n}, '../../../kit/artwork': {ProfilePicker: 'Picker'},
    '../../../kit/frames/TVAuthLayout': {TVAccountCanvas: 'TVAccountCanvas'},
  });
  const {AccountRoute} = await screenModule(new URL('../src-next/shell/account-route.tsx', import.meta.url), {'../../../../packages/contracts/src/routes': await import('../../../packages/contracts/src/routes.ts'), 
    '@portico/design': {profileArtColors}, '../screens/accounts/account-form-values': accountFormValues,
    '../pages/tv/accounts/ProfilesPage': {ProfilesPage},
    '../pages/tv/accounts/ServerChooserPage': {TVServerChooserPage: 'TVServerChooser'}, '../pages/shared/accounts/TrustedCertificatesPage': {TrustedCertificatesPage: 'TVTrustedCertificates'}, '../pages/touch/accounts/ServerChooserPage': {ServerChooserPage: 'PhoneServerChooser'},
    '../../../../packages/client-core/src/profile-management': profileManagement, '../../../../packages/client-core/src/identity-client': identityClient,
    '../platform/profile-avatars': profileAvatars, '../kit/settings/ProfileEditorFields': {ProfileColorPicker: 'ProfileColorPicker', ProfileRestrictionsFields: 'ProfileRestrictionsFields'},
    '../screens/settings-live/lifetime': lifetime, './model': shellModel,
    ...fromAccounts(shared(back)), '../platform/account-work': accountWork, '../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../platform/accounts': {nativeAccounts: {}}, '../platform/app-session-storage': {},
    '../platform/native-session-lifecycle': {switchNativeProfile: async (family: string, ...args: unknown[]) => {
      assert.equal(family, current.sessionFamilyId); calls++; attempts.push(args); throw new Error('refused');
    }}, './route-registry': {nativeShellRoutes: {registerRoute() {}}}, './StartupBoot': {BootWaitLine: 'BootWaitLine'}, '../screens/accounts/downloads-entry': {createAccountDownloadsEntry: () => {throw new Error('downloads_unavailable_in_fixture');}}, '../pages/shared/accounts/AccountEntryPage': {AccountEntryPage: 'Entry'}, '../screens/accounts/profile-pin-failure': {profilePinFailureText: () => undefined}, '../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../pages/touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../pages/touch/accounts/ProfileSwitchPage': {ProfileSwitchPage: 'ProfileSwitchPage', ProfileSwitchStatus: 'ProfileSwitchStatus'}, '../pages/touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, './after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'},
    '../../../../packages/client-core/src': {HttpHostedApi: 'HttpHostedApi'},
    '../platform/profile-recovery': {NativeProfileRecovery: 'Recovery', temporaryRecoveryApi: () => ({})},
    '../platform/account-authority': {hostedUrl: 'https://hosted.test'},
    '../platform/tv-menu': {useTVMenuCapture() {}},
    '../platform/server-connections': {nativeNetworkFetch: async () => ({})},
    '../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../pages/touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../pages/touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../pages/touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'PhoneProfileRecovery'},
  });
  const authority = {serverId: 'server', accountId: 'account', profileId: 'current', epoch: '1', viewerFence: 'f'.repeat(64)};
  const route = {kind: 'profiles'};
  const snapshot = {authority, route, destination: {kind: 'settings'}, revision: 1};
  const navigationListeners = new Set<() => void>();
  const context = {session: () => current, current: () => true, serverName: 'Verified server',
    api: {baseUrl: 'https://verified.example', request: async () => {throw new Error('no_reads_in_fixture');},
      requestRaw: async () => {throw new Error('no_reads_in_fixture');}, mediaUrl: () => undefined,
      subscribeRoute: () => () => {}, getRouteSnapshot: () => null, getRouteConnection: () => undefined},
    account: {authority: 'local', serverId: 'server', canManage: true,
      capabilities: {manageAccount: true, managePeople: true, manageServer: true, manageSignIn: true},
      account: {id: 'account', username: 'owner', primaryProfileId: 'profile', role: 'owner', revision: 1, disabled: false, allowedLibraries: []},
      profiles: [profile], session: {sessionFamilyId: current.sessionFamilyId}},
    authority: () => authority, subscribeAuthority: () => () => {},
    navigation: {getSnapshot: () => snapshot, isCurrent: () => true, getIntent: () => 'enter', open: () => true,
      subscribe: (listener: () => void) => {navigationListeners.add(listener); return () => {navigationListeners.delete(listener);};},
      back: () => {exited++;}}};
  let tree: any;
  // ProfileRoute's fragment renders its destination first and sheets/dialogs after it; on TV the picker and its PIN
  // page are inside the Switch profile page.
  const screen = (node: any): any => Array.isArray(node) ? screen(node[0])
    : node?.type === React.Fragment || node?.type === 'SwitchPage' ? screen(node.props.children) : node;
  let page: any;
  const host = createFabricHookHost(() => {const opened = AccountRoute({route, context}); page = opened.type(opened.props); tree = screen(page);});
  await act(() => host.mount());
  try {
    assert.equal(page.type, 'SwitchPage', 'the TV picker is drawn as a page over the shell, not in the route layer');
    assert.equal(tree.type, ProfilesPage);
    const picker = nodes(ProfilesPage(tree.props)).find(node => node.type === 'Picker');
    assert.equal(picker.props.title, 'Who’s watching on Verified server?');
    await act(() => picker.props.onSelect(profile.id));
    await act(() => tree.props.onSubmit('1234'));
    assert.deepEqual(attempts, [[profile.id, '1234']]); assert.equal(tree.props.code, '');
    // F-PROFILE-28: a wrong PIN leaves the four boxes filled (error colour) for 400 ms, then empties them.
    await act(() => tree.props.onCodeChange('4321'));
    await act(() => tree.props.onSubmit('4321'));
    assert.equal(tree.props.code, '4321', 'the filled boxes are held while the error shows');
    assert.equal(tree.props.error !== undefined, true);
    await act(async () => {await new Promise(resolve => setTimeout(resolve, 450)); await host.rerender();});
    assert.equal(tree.props.code, '', 'the boxes empty after the hold');
    attempts.pop();
    await act(() => tree.props.onCodeChange('99'));
    await act(() => tree.props.onForgotPIN());
    assert.equal(tree.type, 'Forgot'); assert.equal(tree.props.serverAddress, 'https://verified.example');
    await act(() => {assert.equal([...back.listeners][0]!(), true);});
    assert.equal(tree.type, 'PIN'); assert.equal(tree.props.code, ''); assert.equal(exited, 0, 'hardware Back returns to the pad, not the previous route');
    await act(() => tree.props.onForgotPIN());
    await act(() => tree.props.onBack());
    assert.equal(tree.type, 'PIN'); assert.equal(tree.props.code, '');
    assert.equal(context.session(), current); assert.equal(calls, 2, 'each submitted PIN is one switch through the session lifecycle'); assert.equal(exited, 0);
    assert.deepEqual(attempts, [[profile.id, '1234']], 'public hand-off neither selects a profile nor retries/resets server attempts');
    await act(() => tree.props.onSubmit('5678'));
    assert.deepEqual(attempts, [[profile.id, '1234'], [profile.id, '5678']]);
    // The page's Back (Android TV's Back reaches the Modal's onRequestClose): the PIN page to the picker, then the
    // picker leaves through the page's own dismissal, never straight to the previous route.
    await act(async () => {await new Promise(resolve => setTimeout(resolve, 450)); await host.rerender();});
    let left = 0;
    page.props.leave.current = () => {left++;};
    await act(() => tree.props.onSubmit('0000'));
    await act(() => page.props.onBack());
    assert.equal(tree.type, ProfilesPage); assert.equal(exited, 0);
    assert.equal(nodes(tree.props.status).some(n => n?.props?.accessibilityRole === 'alert'), false, 'the PIN page\'s refusal does not follow onto the picker');
    await act(() => page.props.onBack());
    assert.equal(left, 1); assert.equal(exited, 0, 'the route closes once the page has gone (onGone), not on Back itself');
    await act(() => page.props.onGone());
    assert.equal(exited, 1, 'once gone, the route closes');
  } finally {await host.unmount();}
});


test('a PIN submit on a stale context says so instead of returning silently', async () => {
  const back = backOwner(), attempts: unknown[][] = [];
  let live = true, calls = 0, exited = 0;
  const current = {sessionFamilyId: 'current-family', viewer: {serverId: 'server', accountId: 'account', profileId: 'current'}};
  const {AccountRoute} = await screenModule(new URL('../src-next/shell/account-route.tsx', import.meta.url), {'../../../../packages/contracts/src/routes': await import('../../../packages/contracts/src/routes.ts'), 
    '@portico/design': {profileArtColors}, '../screens/accounts/account-form-values': accountFormValues,
    '../pages/tv/accounts/ProfilesPage': {ProfilesPage: 'TVProfilesPage'},
    '../pages/tv/accounts/ServerChooserPage': {TVServerChooserPage: 'TVServerChooser'}, '../pages/shared/accounts/TrustedCertificatesPage': {TrustedCertificatesPage: 'TVTrustedCertificates'}, '../pages/touch/accounts/ServerChooserPage': {ServerChooserPage: 'PhoneServerChooser'},
    '../../../../packages/client-core/src/profile-management': profileManagement, '../../../../packages/client-core/src/identity-client': identityClient,
    '../platform/profile-avatars': profileAvatars, '../kit/settings/ProfileEditorFields': {ProfileColorPicker: 'ProfileColorPicker', ProfileRestrictionsFields: 'ProfileRestrictionsFields'},
    '../screens/settings-live/lifetime': lifetime, './model': shellModel,
    ...fromAccounts(shared(back)), '../platform/account-work': accountWork, '../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../platform/accounts': {nativeAccounts: {}}, '../platform/app-session-storage': {},
    '../platform/native-session-lifecycle': {switchNativeProfile: async (family: string, ...args: unknown[]) => {
      assert.equal(family, current.sessionFamilyId); calls++; attempts.push(args); throw new Error('refused');
    }}, './route-registry': {nativeShellRoutes: {registerRoute() {}}}, './StartupBoot': {BootWaitLine: 'BootWaitLine'}, '../screens/accounts/downloads-entry': {createAccountDownloadsEntry: () => {throw new Error('downloads_unavailable_in_fixture');}}, '../pages/shared/accounts/AccountEntryPage': {AccountEntryPage: 'Entry'}, '../screens/accounts/profile-pin-failure': {profilePinFailureText: () => undefined}, '../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../pages/touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../pages/touch/accounts/ProfileSwitchPage': {ProfileSwitchPage: 'ProfileSwitchPage', ProfileSwitchStatus: 'ProfileSwitchStatus'}, '../pages/touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, './after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'},
    '../../../../packages/client-core/src': {HttpHostedApi: 'HttpHostedApi'},
    '../platform/profile-recovery': {NativeProfileRecovery: 'Recovery', temporaryRecoveryApi: () => ({})},
    '../platform/account-authority': {hostedUrl: 'https://hosted.test'},
    '../platform/tv-menu': {useTVMenuCapture() {}},
    '../platform/server-connections': {nativeNetworkFetch: async () => ({})},
    '../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../pages/touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../pages/touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../pages/touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'PhoneProfileRecovery'},
  });
  const authority = {serverId: 'server', accountId: 'account', profileId: 'current', epoch: '1', viewerFence: 'f'.repeat(64)};
  const route = {kind: 'profiles'};
  const snapshot = {authority, route, destination: {kind: 'settings'}, revision: 1};
  const navigationListeners = new Set<() => void>();
  const context = {session: () => current, current: () => live, serverName: 'Verified server',
    api: {baseUrl: 'https://verified.example', request: async () => {throw new Error('no_reads_in_fixture');},
      requestRaw: async () => {throw new Error('no_reads_in_fixture');}, mediaUrl: () => undefined,
      subscribeRoute: () => () => {}, getRouteSnapshot: () => null, getRouteConnection: () => undefined},
    account: {authority: 'local', serverId: 'server', canManage: true,
      capabilities: {manageAccount: true, managePeople: true, manageServer: true, manageSignIn: true},
      account: {id: 'account', username: 'owner', primaryProfileId: 'profile', role: 'owner', revision: 1, disabled: false, allowedLibraries: []},
      profiles: [profile], session: {sessionFamilyId: current.sessionFamilyId}},
    authority: () => authority, subscribeAuthority: () => () => {},
    navigation: {getSnapshot: () => snapshot, isCurrent: () => true, getIntent: () => 'enter', open: () => true,
      subscribe: (listener: () => void) => {navigationListeners.add(listener); return () => {navigationListeners.delete(listener);};},
      back: () => {exited++;}}};
  let tree: any;
  // ProfileRoute's fragment renders its destination first and sheets/dialogs after it.
  const screen = (node: any): any => Array.isArray(node) ? screen(node[0])
    : node?.type === React.Fragment || node?.type === 'SwitchPage' ? screen(node.props.children) : node;
  const host = createFabricHookHost(() => {const opened = AccountRoute({route, context}); tree = screen(opened.type(opened.props));});
  await act(() => host.mount());
  try {
    await act(() => tree.props.picker.onSelect(profile.id));
    live = false;
    await act(() => tree.props.onSubmit('1234'));
    assert.deepEqual(attempts, [], 'a stale context never selects');
    assert.notEqual(tree.props.error, undefined, 'the user is told, not left with a silent no-op');
  } finally {await host.unmount();}
});
