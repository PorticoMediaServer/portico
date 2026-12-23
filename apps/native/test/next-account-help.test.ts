// @fabric-react
import * as porticoServicesNative from '../../../packages/client-core/src/portico-services-native';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import * as accountWork from '../src-next/platform/account-work';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import * as directoryChooser from '../src-next/screens/accounts/directory-chooser';

test('phone Portico Forgot password hands off directly without a native reset form', async () => {
  const forgotten: (() => boolean)[] = [], stages: string[] = [];
  let linkFails = false;
  class Portico {
    async prepare() {return {password: true, registration: true, recovery: true, providers: []};}
    async forgot(current: () => boolean) {assert.equal(current(), true); forgotten.push(current);}
    async password() {throw new Error('not used');}
    dispose() {}
  }
  const account = {synchronize: async () => {}, getSnapshot: () => ({session: undefined})};
  const {AccountEntryPage: AccountEntry} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), {'../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'}, '../../../platform/negotiation': {negotiationRefusal: () => undefined}, '../../../shell/StartupBoot': {BootWaitLine: 'BootWaitLine'}, 
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../platform/qr-scanner': {qrScannerAvailable: () => false, scanQRCode: async () => undefined},
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'}, '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'}, '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'}, '../../touch/accounts/SignInPage': {SignInPage: 'PhoneAccountSignIn'},
    '../../../screens/accounts/tv-approval-finalization': {}, '../../../screens/accounts/tv-approval-credentials': {},
    react: {...React, default: React},
    'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}, BackHandler: {addEventListener: () => ({remove() {}})}, Linking: {openURL: async () => {if (linkFails) throw new Error('no_browser');}}, Platform: {isTV: false},
      NativeModules: {PorticoAccountAuth: {canOpenBrowser: false, canSignInApple: false, bundleId: 'com.example', newRequestId: async () => 'request'}},
      View: 'View', Text: 'Text', ScrollView: 'ScrollView'},
    '../../../../../../packages/i18n/src': {defaultI18n}, '../../../../../../packages/client-core/src': {HttpHostedApi: class {}},
    '../../../../../../packages/client-core/src/sign-in': {}, '../../../../../../packages/client-core/src/route-identity': {routeOrigin: (value: string) => value},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError: class extends Error {}},
    '../../../../../../packages/client-core/src/server-messages': serverMessages, '../../../../../../packages/client-core/src/portico-services-native': porticoServicesNative,
    '../../../kit/accounts/AccountBackdrop': {AccountBackdrop: 'AccountBackdrop'}, '../../../kit/accounts/PorticoAccountSignOutConfirm': {PorticoAccountSignOutConfirm: 'AccountSignOutConfirm'},
    '../../tv/accounts/FindServerPage': {TVFindServerPage: 'TVFindServer'},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError},
    '../../../kit/theme': {useTheme: () => createTheme({isTV: false, width: 390})},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/accounts/PhoneOwnerReset': {PhoneOwnerReset: 'PhoneOwnerReset'},
    '../../touch/accounts/SetupPage': {SetupPage: 'NativeSetup'},
    '../../../screens/accounts/directory-chooser': directoryChooser,
    '../../../kit/states': {StateLayout: 'Layout'}, '../../../kit/controls': {Button: 'Button', TextField: 'Field'}, '../../../kit/Icon': {Icon: 'Icon'}, '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfilePicker: 'Picker'},
    '../../../platform/account-work': accountWork, '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {accountCredentials: () => account}},
    '../../../platform/server-sign-in': {NativeServerSignIn: class {}}, '../../../platform/portico-sign-in': {NativePorticoSignIn: Portico},
    '../../../platform/server-connections': {browseNearby: async () => [], nativeNetworkFetch: async () => {}},
    '../../../platform/tv-sign-in': {}, '../../../platform/account-authority': {hostedUrl: 'https://web.example'},
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}}, '../../../tv/auth': {TVCredentialForm: 'TVCredentials', TVCodePresenter: 'TVCode', TVVerificationForm: 'TVFactor', TVRequiredSetupHandoff: 'TVRequired',
      TVFrontDoor: 'TVFrontDoor', TVProfilePINForm: 'TVPIN', TVForgotPINHandoff: 'TVForgot'},
    '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'}, '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'}, '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'}, '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}}, '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'}, '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'}, '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'}, '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'}, '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'}, '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'}, '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'}, '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}}, '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false}, '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'}, '../../../platform/account-workspace': {NativeAccountWorkspace: class {constructor() {throw new Error('unexpected_account_workspace');}}}, '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'}, '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'}, '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'}, '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'}, '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'}, '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'}, '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'}, 'react-native-qrcode-svg': {default: 'QR'},
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = AccountEntry({onComplete: () => {}, onStageChange: (stage: string) => {stages.push(stage);}});});
  await act(() => host.mount());
  try {
    // The first screen is the Portico Account page itself; Forgot password? prepares on use.
    assert.equal(tree.type, 'PhoneAccountSignIn'); assert.equal(tree.props.passwordEnabled, true); assert.equal(tree.props.recovery, true);
    // a link that cannot open is shown through the sign-in error state, never swallowed.
    assert.equal(tree.props.error, null);
    linkFails = true; await act(() => tree.props.onOpenLink('https://web.example/terms')); linkFails = false;
    assert.notEqual(tree.props.error, undefined);
    await act(() => tree.props.onForgot());
    assert.equal(forgotten.length, 1, 'the prepared account source opens hosted reset once');
    assert.equal(typeof forgotten[0], 'function', 'handoff receives a lifetime guard, never an ignored email');
    assert.equal(tree.type, 'PhoneAccountSignIn'); assert.equal(tree.props.recovery, true);
    assert.equal(stages.includes('forgot'), false, 'no intermediate native email form');
    assert.equal(stages.includes('forgot-sent'), false, 'no claim that this app sent an email');
    await act(() => tree.props.onLocal());
    assert.equal(tree.type, 'PhoneFindServer');
  } finally {await host.unmount();}
});
