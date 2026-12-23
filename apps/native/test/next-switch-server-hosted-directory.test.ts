// @fabric-react
import * as porticoServicesNative from '../../../packages/client-core/src/portico-services-native';
import * as serverMessages from '../../../packages/client-core/src/server-messages';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import * as accountWork from '../src-next/platform/account-work';
import * as tvApprovalCredentials from '../src-next/screens/accounts/tv-approval-credentials';
import * as tvApprovalFinalization from '../src-next/screens/accounts/tv-approval-finalization';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as qrScanner from '../src-next/platform/qr-scanner';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme} from '../src-next/kit/theme';
import {nextRetryDelay} from '../src-next/screens/accounts/directory-chooser';
import type {HostedServer} from '../../../packages/client-core/src';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node?.props ? [node, ...nodes(node.props.children), ...nodes(node.props.footer), ...nodes(node.props.beforeActions)] : [];

const demoSaved = {
  id: 'srv_demo',
  name: 'Portico Demo',
  signIn: 'portico' as const,
  familyId: 'fam_demo',
  fingerprint: 'fp_demo',
  labelKey: 'accounts.session.portico' as const,
  address: 'demo.getportico.tv',
  sharesName: false,
  signedIn: true,
};

const demoHosted: HostedServer = {
  id: 'srv_demo',
  name: 'Portico Demo',
  baseUrl: 'https://demo.getportico.tv',
  publicKey: 'pk_demo',
  policyRevision: 0,
};

const localQaHosted: HostedServer = {
  id: 'srv_qa',
  name: 'Portico Local QA',
  baseUrl: 'http://192.168.1.50:32500',
  publicKey: 'pk_qa',
  policyRevision: 0,
};

const cabinHosted: HostedServer = {
  id: 'srv_cabin',
  name: 'Portico Cabin',
  baseUrl: 'https://cabin.example:32500',
  publicKey: 'pk_cabin',
  policyRevision: 0,
};

async function loadServersRoute(options: {
  isTV?: boolean;
  held?: boolean;
  snapshot?: () => Promise<{selectedServerId?: string; servers: any[]}>;
  porticoDirectory?: (signal?: AbortSignal) => Promise<readonly HostedServer[] | undefined>;
  switchServer?: (id: string) => Promise<void>;
}) {
  const isTV = options.isTV ?? false;
  const held = options.held ?? true;
  const calls: unknown[][] = [];
  const listeners = new Set<() => void>();
  let session: {account: {id: string}; familyId: string} | undefined = held ? {account: {id: 'acct_1'}, familyId: 'fam_1'} : undefined;
  const credentials = {
    subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};},
    getSnapshot: () => ({session}),
    synchronize: async () => {},
  };
  const nativeAccounts = {
    snapshot: options.snapshot ?? (async () => ({selectedServerId: 'srv_demo', servers: [demoSaved]})),
    accountCredentials: () => credentials,
    porticoDirectory: options.porticoDirectory ?? (async () => [demoHosted, localQaHosted]),
    switchServer: options.switchServer ?? (async (id: string) => {calls.push(['switch', id]);}),
    forgetServer: async (value: unknown) => {calls.push(['forget', value]);},
    signOutServer: async (...args: unknown[]) => {calls.push(['sign-out', ...args]);},
  };
  const theme = {
    isTV,
    colors: {text: '#fff', textSecondary: '#ccc', danger: '#d33', lineStrong: '#678', accentStrong: '#4af', ink: '#071018'},
    type: {body: {}, button: {}},
  };
  const {ServersRoutePage} = await screenModule(new URL('../src-next/pages/shared/accounts/ServersRoutePage.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {isTV, OS: 'android', constants: {}}, Dimensions: {get: () => ({width: 412, height: 915})}, Text: 'Text', View: 'View'},
    '../../../../../../packages/i18n/src': {defaultI18n: {t: (key: string, values?: Record<string, string>) => values?.server ? `${key}:${values.server}` : key}},
    '../../../../../../packages/client-core/src/presentation/errors': {
      presentError: (error: Error & {code?: string}, context?: string) => ({
        body: `${context ?? 'default'}:${error.message}`,
        silent: error.name === 'AbortError' || error.code === 'cancelled',
      }),
    },
    '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts},
    '../../../platform/app-session-storage': {
      nativeAppSessions: {read: async () => ({servers: []}), selected: () => undefined},
      subscribeNativeAppSessions: () => () => {},
    },
    '../../../platform/offline-downloads': {offlineDownloads: {getSnapshot: () => ({entries: []})}, offlineOwnerKey: () => 'owner'},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/navigation/back': {registerBack: () => () => {}},
    '../../../platform/tv-menu': {useTVMenuCapture: () => {}},
    '../../../screens/accounts/downloads-entry': {createAccountDownloadsEntry: () => ({dispose() {}})},
    '../../../screens/accounts/account-form-values': {completeTVLinkCode: () => false, formatTVLinkCode: (value: string) => value},
    '../../../screens/accounts/sign-out-downloads': {removeCapturedServerDownloads: async () => {}},
    '../../../kit/frames/TVAuthLayout': {TVAuthLayout: 'TVAuthLayout', TVAccountFields: 'TVAccountFields'},
    '../../../kit/states': {StateLayout: 'StateLayout'},
    '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'TextField', FormError: 'FormError'},
    '../../../kit/overlays': {BottomSheet: 'BottomSheet'},
    '../../../kit/Icon': {Icon: 'Icon'},
    './AccountEntryPage': {AccountEntryPage: 'AccountEntry'},
    './TrustedCertificatesPage': {TrustedCertificatesPage: 'Certificates'},
    '../../touch/accounts/ServerChooserPage': {ServerChooserPage: 'Chooser'},
    '../../tv/accounts/ServerChooserPage': {TVServerChooserPage: 'TVChooser', TVServerSettingsPanel: 'TVPanel'},
  });
  return {
    ServersRoutePage,
    calls,
    setAccount: (next: typeof session) => {session = next; for (const listener of [...listeners]) listener();},
  };
}

test('initial load of Settings -> Switch server with a signed-in Portico Account surfaces unvisited hosted directory servers', async () => {
  let directoryCalls = 0;
  const {ServersRoutePage} = await loadServersRoute({
    porticoDirectory: async () => {
      directoryCalls++;
      return [demoHosted, localQaHosted];
    },
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = ServersRoutePage({onBack() {}});});
  await act(() => host.mount());
  try {
    const chooser = nodes(tree).find(node => node.type === 'Chooser');
    assert.ok(chooser, 'phone chooser renders');
    assert.equal(directoryCalls, 1, 'queries hosted Portico directory on initial load');
    const ids = chooser.props.snapshot.servers.map((row: any) => row.id);
    assert.deepEqual(ids, ['srv_demo', 'srv_qa'], 'merges unvisited hosted server without duplicating already-saved server');
    const savedRow = chooser.props.snapshot.servers[0];
    const hostedRow = chooser.props.snapshot.servers[1];
    assert.equal(savedRow.signedIn, true);
    assert.equal(savedRow.saved, undefined);
    assert.equal(hostedRow.saved, false);
    assert.equal(hostedRow.signedIn, false);
    assert.equal(hostedRow.signIn, 'portico');
    assert.equal(hostedRow.labelKey, 'account.portico');
    assert.deepEqual(hostedRow.hosted, localQaHosted);
    assert.equal(chooser.props.error, null);
  } finally {await host.unmount();}
});

test('pressing Refresh servers re-queries the hosted directory, merges newly appearing servers, and prevents double-firing', async () => {
  let directoryCalls = 0;
  let releaseRefresh: ((servers: readonly HostedServer[]) => void) | undefined;
  const {ServersRoutePage} = await loadServersRoute({
    porticoDirectory: async () => {
      directoryCalls++;
      if (directoryCalls === 1) return [demoHosted];
      return new Promise<readonly HostedServer[]>(resolve => {releaseRefresh = resolve;});
    },
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = ServersRoutePage({onBack() {}});});
  await act(() => host.mount());
  try {
    const chooser = () => nodes(tree).find(node => node.type === 'Chooser');
    assert.deepEqual(chooser().props.snapshot.servers.map((row: any) => row.id), ['srv_demo']);
    assert.equal(directoryCalls, 1);

    // Trigger rapid double-tap on Refresh servers before the first request settles.
    await act(async () => {
      chooser().props.onRefresh();
      chooser().props.onRefresh();
    });
    assert.equal(directoryCalls, 2, 'rapid second tap does not fire a duplicate directory fetch');
    assert.equal(chooser().props.busy, true, 'busy while refresh is in flight');
    assert.equal(chooser().props.refreshing, true, 'refreshing indicator active while refresh is in flight');

    await act(async () => {releaseRefresh!([demoHosted, localQaHosted, cabinHosted]);});
    assert.equal(chooser().props.busy, false);
    assert.equal(chooser().props.refreshing, false);
    assert.deepEqual(chooser().props.snapshot.servers.map((row: any) => row.id), ['srv_demo', 'srv_qa', 'srv_cabin']);
  } finally {await host.unmount();}
});

test('selecting a directory-only server on phone opens AccountEntryPage for hosted handoff without switchServer', async () => {
  const completed: number[] = [];
  const {ServersRoutePage, calls} = await loadServersRoute({});
  let tree: any;
  const host = createFabricHookHost(() => {tree = ServersRoutePage({onBack() {}, onComplete: () => completed.push(1)});});
  await act(() => host.mount());
  try {
    const chooser = () => nodes(tree).find(node => node.type === 'Chooser');
    const hostedRow = chooser().props.snapshot.servers.find((row: any) => row.id === 'srv_qa');
    assert.ok(hostedRow && hostedRow.saved === false);

    // Selecting the directory-only server opens AccountEntry with initialHostedServer.
    await act(() => {chooser().props.onSelect(hostedRow);});
    assert.equal(tree.type, 'AccountEntry', 'opens AccountEntryPage for hosted handoff');
    assert.deepEqual(tree.props.initialHostedServer, localQaHosted);
    assert.deepEqual(calls, [], 'does not call switchServer for an unsaved directory server');

    // Back returns cleanly to the chooser.
    await act(() => {tree.props.onBack();});
    assert.ok(chooser(), 'returns to chooser on Back');

    // Re-selecting and completing invokes onComplete cleanly.
    await act(() => {chooser().props.onSelect(hostedRow);});
    assert.equal(tree.type, 'AccountEntry');
    await act(() => {tree.props.onComplete();});
    assert.deepEqual(completed, [1]);
  } finally {await host.unmount();}
});

test('selecting a directory-only server from embedded TV Settings opens the full-screen connect-hosted route', async () => {
  const opened: unknown[][] = [];
  const {ServersRoutePage, calls} = await loadServersRoute({isTV: true});
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = ServersRoutePage({
      embedded: true,
      openPanel: (panel: unknown, server: unknown) => opened.push([panel, server]),
      onBack() {},
    });
  });
  await act(() => host.mount());
  try {
    const panel = nodes(tree).find(node => node.type === 'TVPanel');
    assert.ok(panel, 'renders embedded TV settings panel');
    const hostedRow = panel.props.snapshot.servers.find((row: any) => row.id === 'srv_qa');
    assert.ok(hostedRow && hostedRow.saved === false);

    await act(() => {panel.props.onSelect(hostedRow);});
    assert.deepEqual(opened, [['connect-hosted', localQaHosted]], 'opens full-screen connect-hosted panel with the HostedServer');
    assert.deepEqual(calls, []);
  } finally {await host.unmount();}
});

test('offline or directory-fetch failure still shows locally saved servers cleanly and recovers on retry', async () => {
  let attempt = 0;
  const {ServersRoutePage} = await loadServersRoute({
    porticoDirectory: async () => {
      attempt++;
      if (attempt <= 2) throw new Error('network_offline');
      return [demoHosted, localQaHosted];
    },
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = ServersRoutePage({onBack() {}});});
  await act(() => host.mount());
  try {
    const chooser = () => nodes(tree).find(node => node.type === 'Chooser');
    // Initial load failure keeps saved servers visible and shows non-destructive portico-account notice.
    assert.deepEqual(chooser().props.snapshot.servers.map((row: any) => row.id), ['srv_demo'], 'saved servers stay visible when directory fails');
    assert.equal(chooser().props.error?.props?.children, 'portico-account:network_offline');

    // Refresh failure while still offline keeps saved servers intact and clears busy/refreshing.
    await act(() => {chooser().props.onRefresh();});
    assert.equal(attempt, 2);
    assert.equal(chooser().props.busy, false);
    assert.equal(chooser().props.refreshing, false);
    assert.deepEqual(chooser().props.snapshot.servers.map((row: any) => row.id), ['srv_demo']);
    assert.equal(chooser().props.error?.props?.children, 'portico-account:network_offline');

    // Subsequent refresh succeeds: notice clears and hosted server appears.
    await act(() => {chooser().props.onRefresh();});
    assert.equal(attempt, 3);
    assert.equal(chooser().props.error, null);
    assert.deepEqual(chooser().props.snapshot.servers.map((row: any) => row.id), ['srv_demo', 'srv_qa']);
  } finally {await host.unmount();}
});

test('local-only mode never queries the hosted directory, and unmount aborts an in-flight directory query', async () => {
  let localCalls = 0;
  const localOnly = await loadServersRoute({
    held: false,
    porticoDirectory: async () => {localCalls++; return [localQaHosted];},
  });
  let localTree: any;
  const localHost = createFabricHookHost(() => {localTree = localOnly.ServersRoutePage({onBack() {}});});
  await act(() => localHost.mount());
  try {
    const chooser = nodes(localTree).find(node => node.type === 'Chooser');
    assert.equal(localCalls, 0, 'no hosted directory query on mount in local-only mode');
    await act(() => {chooser.props.onRefresh();});
    assert.equal(localCalls, 0, 'no hosted directory query on Refresh servers in local-only mode');
  } finally {await localHost.unmount();}

  let capturedSignal: AbortSignal | undefined;
  let resolveLate: ((value: readonly HostedServer[]) => void) | undefined;
  const inFlight = await loadServersRoute({
    porticoDirectory: async signal => {
      capturedSignal = signal;
      return new Promise<readonly HostedServer[]>(resolve => {resolveLate = resolve;});
    },
  });
  const inFlightHost = createFabricHookHost(() => inFlight.ServersRoutePage({onBack() {}}));
  await act(() => inFlightHost.mount());
  assert.ok(capturedSignal && !capturedSignal.aborted, 'directory query started');
  await act(() => inFlightHost.unmount());
  assert.equal(capturedSignal!.aborted, true, 'unmount aborts in-flight directory fetch');
  resolveLate!([demoHosted, localQaHosted]);
  await Promise.resolve();
});

test('directory-only rows offer no local Sign out or Forget actions on phone or TV', async () => {
  const react = {...React, default: React};
  const {mergeServerSnapshot, serverMenuItems, serverRowDetail} = await screenModule(
    new URL('../src-next/pages/shared/accounts/useServerChooser.ts', import.meta.url),
    {react, '../../../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key}}},
  );
  const sameNameHosted: HostedServer = {...localQaHosted, name: 'Portico Demo'};
  const merged = mergeServerSnapshot({selectedServerId: 'srv_demo', servers: [demoSaved]}, [demoHosted, sameNameHosted]);
  assert.equal(merged.servers.length, 2);
  assert.equal(merged.servers[0].sharesName, true, 'saved row marks sharesName when colliding with a hosted directory server');
  assert.equal(merged.servers[1].sharesName, true, 'hosted row marks sharesName when colliding with a saved server');
  assert.equal(serverRowDetail(merged.servers[1]), '192.168.1.50:32500');
  assert.deepEqual(serverMenuItems(merged.servers[1], {signOut() {}, forget() {}}), [], 'unsaved hosted row has no Sign out or Forget actions');

  const uniqueMerged = mergeServerSnapshot({selectedServerId: 'srv_demo', servers: [demoSaved]}, [demoHosted, localQaHosted]);
  assert.equal(serverRowDetail(uniqueMerged.servers[1]), 'account.portico', 'unique hosted row displays Portico Account subtitle');

  // Verify TV chooser omits Sign out and Forget buttons for directory-only rows.
  const tvHook = await screenModule(new URL('../src-next/pages/shared/accounts/useTVServerChooser.ts', import.meta.url), {
    react, 'react-native': {findNodeHandle: () => 1}, '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../screens/destinations/useEntryFocus': {useDestinationEntryFocus: () => {}},
    '../../../tv/auth/entry-revision': {useTVBusyEntryRevision: () => 0},
  });
  const {TVServerChooserPage} = await screenModule(new URL('../src-next/pages/tv/accounts/ServerChooserPage.tsx', import.meta.url), {
    react, '../../../../../../packages/i18n/src': {defaultI18n}, '../../shared/accounts/useTVServerChooser': tvHook,
    '../../shared/accounts/useServerChooser': {serverRowDetail},
    '../../../kit/controls': {Button: 'Button'}, '../../../kit/controls/TVAccountRow': {TVAccountRow: 'TVAccountRow', TVAccountRowColumn: 'Column'},
    '../../../kit/focus': {FocusProvider: 'FocusProvider', FocusRegion: 'FocusRegion'},
    '../../../kit/frames/TVAuthLayout': {TVAuthLayout: 'Layout', TVAccountActions: 'FocusRegion', TVAccountActionRow: 'ActionRow'},
    '../../../kit/accounts/AccountParts': {AccountFields: 'Fields'}, '../../../kit/accounts/ServerChooserParts': {ServerGroup: 'Group', TVSettingsChooserRegion: 'FocusRegion'},
    '../../../kit/states': {StateView: 'StateView'},
  });
  let tvTree: any;
  const tvHost = createFabricHookHost(() => {
    const outer = TVServerChooserPage({
      snapshot: uniqueMerged, busy: false, owner: true,
      onSelect() {}, onSignOut() {}, onForget() {}, onRefresh() {}, onAdd() {},
    });
    const chooser = outer.props.children.props.children.props.children;
    tvTree = chooser.type(chooser.props);
  });
  await act(() => tvHost.mount());
  try {
    const rows = nodes(tvTree).filter(node => node.type === 'TVAccountRow');
    const savedRowNode = rows.find(node => node.props.focusId === 'server:srv_demo');
    const hostedRowNode = rows.find(node => node.props.focusId === 'server:srv_qa');
    assert.ok(savedRowNode && hostedRowNode, 'both saved and hosted rows render on TV');
    const savedButtons = nodes(savedRowNode.props.children).filter(node => node.type === 'Button');
    const hostedButtons = nodes(hostedRowNode.props.children).filter(node => node.type === 'Button');
    assert.equal(savedButtons.length, 2, 'saved signed-in row has Sign out and Forget buttons');
    assert.equal(hostedButtons.length, 0, 'directory-only row has neither Sign out nor Forget buttons');
  } finally {await tvHost.unmount();}
});

test('AccountEntryPage with initialHostedServer connects directly via connectPortico and returns via onBack', async () => {
  const theme = createTheme({isTV: false, width: 390});
  const connected: HostedServer[] = [];
  let resolveConnect: ((value: unknown) => void) | undefined;
  class SignIn {
    connectPortico(server: HostedServer) {
      connected.push(server);
      return new Promise(resolve => {resolveConnect = resolve;});
    }
    serverDescriptor() {return {id: localQaHosted.id, name: localQaHosted.name, signIn: 'portico'};}
    dispose() {}
  }
  const account = {account: {id: 'acct_1'}, familyId: 'fam_1', accessToken: 'token_1'};
  const nativeAccounts = {
    accountCredentials: () => ({
      subscribe: () => () => {},
      synchronize: async () => {},
      getSnapshot: () => ({session: account}),
      accessSession: async () => account,
    }),
  };
  const {AccountEntryPage} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), {
    '../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'},
    '../../../platform/negotiation': {negotiationRefusal: () => undefined},
    '../../../shell/StartupBoot': {BootWaitLine: 'BootWaitLine'},
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    '../../../screens/accounts/tv-approval-credentials': tvApprovalCredentials,
    '../../../screens/accounts/tv-approval-finalization': tvApprovalFinalization,
    '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../platform/qr-scanner': qrScanner,
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'},
    '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'},
    '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'},
    '../../touch/accounts/SignInPage': {SignInPage: 'PhoneAccountSignIn'},
    react: {...React, default: React},
    'react-native': {
      AppState: {currentState: 'active', addEventListener: () => ({remove() {}})},
      BackHandler: {addEventListener: () => ({remove() {}})},
      Platform: {isTV: false},
      Dimensions: {get: () => ({width: 390, height: 844})},
      NativeModules: {}, View: 'View', Text: 'Text', ScrollView: 'ScrollView', Linking: {openURL: async () => {}},
    },
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/sign-in': {ServerSignInProbe: class {}},
    '../../../../../../packages/client-core/src/route-identity': {routeOrigin: (value: string) => value},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/hosted-security': {MFARequiredError: class extends Error {}},
    '../../../../../../packages/client-core/src/server-messages': serverMessages, '../../../../../../packages/client-core/src/portico-services-native': porticoServicesNative,
    '../../../kit/accounts/AccountBackdrop': {AccountBackdrop: 'AccountBackdrop'}, '../../../kit/accounts/PorticoAccountSignOutConfirm': {PorticoAccountSignOutConfirm: 'AccountSignOutConfirm'},
    '../../tv/accounts/FindServerPage': {TVFindServerPage: 'TVFindServer'},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: 'error', silent: false})},
    '../../../kit/states': {StateLayout: 'Layout'},
    '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'Field'},
    '../../../kit/Icon': {Icon: 'Icon'},
    '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', ProfilePicker: 'Picker'},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../platform/account-work': accountWork,
    '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts},
    '../../../platform/server-sign-in': {NativeServerSignIn: SignIn},
    '../../../platform/portico-sign-in': {NativePorticoSignIn: class {dispose() {}}},
    '../../../platform/server-connections': {browseNearby: async () => [], nativeNetworkFetch: async () => ({})},
    '../../../platform/tv-sign-in': {createNativePorticoTVSignIn: () => ({subscribe: () => () => {}, getSnapshot: () => ({phase: 'idle'}), start: async () => {}, cancel: async () => {}})},
    '../../../platform/account-authority': {hostedUrl: 'https://hosted.test'},
    '../../../tv/auth/code-retry': {useCodeRetry: () => {}},
    '../../../tv/auth': {TVProfilePINForm: 'PIN', TVForgotPINHandoff: 'Forgot', TVFrontDoor: 'Front', TVCodePresenter: 'Code',
      TVCredentialForm: 'Credentials', TVVerificationForm: 'Factor', TVRequiredSetupHandoff: 'Required'},
    '../../../tv/auth/TVIdentityCodeForm': {TVIdentityCodeForm: 'IdentityCode'},
    '../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePIN'},
    '../../touch/accounts/ProfilePINPage': {ProfilePINPage: 'PhoneProfilePIN'},
    '../../touch/accounts/ProfilesPage': {ProfilesPage: 'PhoneWhosWatching'},
    '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}},
    '../../../kit/accounts/RememberProfileRow': {RememberProfileRow: 'Remember'},
    '../../../kit/accounts/PhoneAccountMoveNotice': {PhoneAccountMoveNotice: 'MoveNotice'},
    '../../touch/accounts/MovePasswordPage': {MovePasswordPage: 'MovePassword'},
    '../../touch/accounts/MoveCodePage': {MoveCodePage: 'MoveCode'},
    '../../touch/accounts/ProfileRecoveryPage': {ProfileRecoveryPage: 'Recovery'},
    '../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'},
    '../../../platform/hosted-sign-in-unavailable': {HostedSignInUnavailable: class extends Error {}},
    '../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false},
    '../../touch/accounts/AccountWorkspacePage': {AccountWorkspacePage: 'PhoneAccountWorkspace'},
    '../../../platform/account-workspace': {NativeAccountWorkspace: class {}},
    '../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'},
    '../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'},
    '../../../kit/accounts/EndedMoveCodeAction': {EndedMoveCodeAction: 'EndedMoveCodeAction'},
    '../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'OfflineServers'},
    '../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOfflineServers'},
    '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'},
    '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../kit/accounts/PhoneOwnerReset': {PhoneOwnerReset: 'PhoneOwnerReset'},
    '../../touch/accounts/SetupPage': {SetupPage: 'NativeSetup'},
    '../../../screens/accounts/directory-chooser': {
      nextRetryDelay,
      directoryRows: (servers: readonly {id: string; name: string}[]) => servers.map(server => ({id: server.id, name: server.name, offline: false})),
      directoryFailure: (server: unknown, error: unknown) => !server ? 'other' : error === undefined ? 'opening' : 'waiting',
      directoryOfflineBody: () => ({key: 'web.chooser.unreachableBodyNever'}),
    },
  });

  let tree: any, backed = 0, completed = 0;
  const host = createFabricHookHost(() => {
    tree = AccountEntryPage({
      initialHostedServer: localQaHosted,
      onBack: () => {backed++;},
      onComplete: () => {completed++;},
    });
  });
  await act(() => host.mount());
  try {
    assert.deepEqual(connected, [localQaHosted], 'connects directly to the selected hosted server via connectPortico');
    assert.equal(tree.props.testID, 'accounts-server-opening', 'renders opening state immediately');

    // Pressing "Choose another server" returns straight to Switch server via onBack.
    await act(() => {tree.props.detailsAction.onPress();});
    assert.equal(backed, 1, 'Choose another server returns to Switch server');
  } finally {await host.unmount();}

  // Second opening completes cleanly when connectPortico finishes.
  connected.length = 0;
  const host2 = createFabricHookHost(() => {
    tree = AccountEntryPage({
      initialHostedServer: localQaHosted,
      onBack: () => {backed++;},
      onComplete: () => {completed++;},
    });
  });
  await act(() => host2.mount());
  try {
    assert.deepEqual(connected, [localQaHosted]);
    await act(async () => {resolveConnect!({kind: 'complete'});});
    assert.equal(completed, 1, 'completes hosted handoff cleanly');
  } finally {await host2.unmount();}
});

test('NativeAccounts.porticoDirectory queries readPorticoServerList when signed in and returns undefined without network in local-only mode', async () => {
  const reads: unknown[][] = [];
  let session: {account: {id: string}; familyId: string; accessToken: string} | undefined = undefined;
  let serverListResult: {items: HostedServer[]} = {items: [demoHosted, localQaHosted]};
  const credentials = {
    subscribe: () => () => {},
    synchronize: async () => {},
    getSnapshot: () => ({session}),
    accessSession: async () => {
      if (!session) throw new Error('signed_out');
      return session;
    },
  };
  const {NativeAccounts} = await screenModule(new URL('../src-next/platform/accounts.ts', import.meta.url), {
    react: {...React, default: React},
    '../../../../packages/client-core/src/server-clock': {serverNow: () => 0},
    './saved-server-rows': {savedServerRows: () => []},
    './app-log': {clearNativeAppLog: async () => {}},
    '../../../../packages/client-core/src/query/hosted-account-transport': {createHostedAccountApi: () => ({})},
    '../../../../packages/client-core/src/query/connection-operations.ts': {readViewerIdentity: async () => ({})},
    './tv-approval-grant': {captureTVApprovalGrant: () => ({})},
    'react-native': {NativeModules: {}, Platform: {OS: 'android', isTV: false}},
    '../../../../packages/client-core/src/portico-services-native': {
      PorticoServicesAccountClient: class {},
      heldFor: () => ({}),
      porticoApiError: (e: unknown) => e,
      readPorticoAccount: async () => ({}),
    },
    '../../../../packages/client-core/src/portico-pin-provider': {providerPINIdentity: async () => ({})},
    '../../../../packages/client-core/src/portico-account': {porticoAccount: () => ({})},
    '../../../../packages/client-core/src': {HttpLocalApi: class {}},
    '../../../../packages/client-core/src/sign-in': {ServerSignInProbe: class {cancel() {} dispose() {}}, signInLabelKey: () => 'accounts.session.local'},
    '../../../../packages/client-core/src/server-connections': {restoreNativeSession: async () => undefined, rememberNativeSession: async () => {}},
    './app-session-storage': {nativeAppSessions: {read: async () => ({servers: [], revision: 0})}},
    './server-connections': {nativeNetworkFetch: async () => ({}), nativeRouteCrypto: {}, nativeServerEnvironment: () => ({})},
    '../../../../packages/client-core/src/portico-server-list': {
      readPorticoServerList: async (origin: string, accessToken: string, accountId: string) => {
        reads.push([origin, accessToken, accountId]);
        return serverListResult;
      },
    },
    './credentials': {createCredentials: () => credentials},
    './account-client': {createNativeAccountClient: () => ({})},
    '../../../../packages/client-core/src/tv-consent': {TVConsentApprover: class {}},
    '../../../../packages/client-core/src/route-connection': {forgetSessionRoute: () => {}, sessionRoute: () => undefined},
    './session-revocation': {revokeInBackground: async () => {}},
    './forget-server': {forgetStoredNativeServer: async () => {}},
    './account-authority': {hostedUrl: 'https://web.getportico.tv'},
    './server-display': {readNativeServerDisplays: async () => [], rememberNativeServerDisplay: async () => ({})},
    './account-work': accountWork,
  });

  const owner = new NativeAccounts();
  assert.equal(await owner.porticoDirectory(), undefined, 'local-only mode returns undefined');
  assert.deepEqual(reads, [], 'local-only mode performs no hosted directory request');

  session = {account: {id: 'acct_1'}, familyId: 'fam_1', accessToken: 'tok_1'};
  const listed = await owner.porticoDirectory();
  assert.deepEqual(listed, [demoHosted, localQaHosted]);
  assert.deepEqual(reads, [['https://web.getportico.tv', 'tok_1', 'acct_1']]);

  serverListResult = {items: [demoHosted, demoHosted]};
  await assert.rejects(() => owner.porticoDirectory(), (error: any) => error?.code === 'invalid_response', 'rejects duplicate server ids');
});
