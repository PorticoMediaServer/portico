// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {presentError} from '../../../packages/client-core/src/presentation/errors';
import {directoryFailure} from '../src-next/screens/accounts/directory-chooser';
import {createTheme} from '../src-next/kit/theme';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node?.props
    ? [node, ...nodes(node.props.children), ...nodes(node.props.beforeActions), ...nodes(node.props.footer)]
    : [];

test('dropped native queue_transport errors classify as unreachable/waiting and TV Choose a server preserves focus with an error banner', async () => {
  const now = Date.parse('2026-10-24T20:00:00Z');
  const stale = {
    id: 'srv-offline', name: 'Garage Server', baseUrl: 'https://garage.test', publicKey: 'pk', policyRevision: 1,
    presence: {online: false, lastSeenAt: new Date(now - 2 * 60 * 60_000).toISOString()},
  };
  const dropped = Object.assign(new Error('The queue request could not be confirmed.'), {code: 'queue_transport'});
  const busyLocal = Object.assign(new Error('Too many queue requests.'), {code: 'queue_transport'});

  assert.equal(presentError(dropped, 'sign-in').category, 'unreachable');
  assert.equal(directoryFailure(stale, dropped, now), 'unreachable');
  assert.equal(directoryFailure(stale, busyLocal, now), 'other');

  const theme = createTheme({isTV: true, width: 1920});
  const react = {...React, default: React};
  const {renderEntryDirectoryStage} = await screenModule(
    new URL('../src-next/pages/shared/accounts/entry/EntryDirectoryStages.tsx', import.meta.url),
    {
      react,
      '../../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../kit/states': {StateLayout: 'StateLayout'}, '../../../../kit/controls': {Button: 'Button'},
      '../../../../kit/accounts/AccountEntryParts': {AccountEntryServerList: 'ServerList', AccountEntryServerRow: 'ServerRow'},
      '../../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'Refused'},
      '../../../../platform/accounts': {nativeAccounts: {}},
      '../../../../platform/server-sign-in': {NativeServerSignIn: {}},
      '../../../../screens/accounts/directory-chooser': {
        directoryOfflineBody: () => ({key: 'web.chooser.unreachableBodyNever'}),
        directoryRows: (list: any[]) => list.map(item => ({id: item.id, name: item.name, offline: false})),
      },
      '../../../../screens/accounts/directory-refusal': {
        directoryAccessRefused: () => false,
        directoryClockSkew: () => false,
        directoryIdentityUnconfirmed: () => false,
      },
      '../../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'},
      '../../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'PhoneOffline'},
      '../../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'},
      '../../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOffline'},
    },
  );
  const servers = [
    {id: 'srv-1', name: 'Living Room', baseUrl: 'https://lr.test', publicKey: 'pk1', policyRevision: 1},
    {id: 'srv-2', name: 'Garage Server', baseUrl: 'https://garage.test', publicKey: 'pk2', policyRevision: 1},
  ];
  const kit: any = {
    status: null,
    errorBanner: (message: string) => React.createElement('FormError', {placement: 'block'}, message),
    layout: (title: string, body: string, before: unknown) => React.createElement('TVAuthLayout', {title, body, beforeActions: before}),
  };

  // Fallback to 'Choose a server' after a silent failure must show a server-named banner and keep focus on srv-2.
  const fallbackTree = renderEntryDirectoryStage({
    props: {} as any,
    kit,
    view: {
      stage: 'servers', busy: false, error: Object.assign(new Error('cancelled'), {code: 'cancelled'}),
      servers, target: servers[1], directoryList: 'ready', directoryView: 'other',
      hostedWaiting: false, allDirectoryOffline: false, tvDevice: true,
      connectDirectory() {}, setStage() {},
    } as any,
  });
  const banners = nodes(fallbackTree).filter(node => node.type === 'FormError');
  assert.equal(banners.length, 1, 'a clear error banner is rendered');
  assert.ok(String(banners[0].props.children).includes('Garage Server'), 'banner names the unreachable server');
  const rows = nodes(fallbackTree).filter(node => node.type === 'ServerRow');
  assert.equal(rows[0].props.preferredFocus, false, 'focus does not reset to first server');
  assert.equal(rows[1].props.preferredFocus, true, 'focus stays on the attempted server');

  // Unreachable state layout also requests preferredFocus on TV Try again.
  const unreachableTree = renderEntryDirectoryStage({
    props: {} as any,
    kit,
    view: {
      stage: 'servers', busy: false, error: dropped,
      servers, target: servers[1], directoryList: 'ready', directoryView: 'unreachable',
      hostedWaiting: false, allDirectoryOffline: false, tvDevice: true,
      connectDirectory() {}, chooseAnother() {},
    } as any,
  });
  assert.equal(unreachableTree?.props.testID, 'accounts-server-unreachable');
  assert.equal(unreachableTree?.props.primaryAction.preferredFocus, true);
  void theme;
});

test('TV Switch server captures Menu/Back to return to Portico and Sign out sheet hides downloads and draws TV focusable buttons', async () => {
  const menuCaptures: boolean[] = [];
  const backHandlers = new Set<() => boolean>();
  const completed: number[] = [];
  const saved = {connection: {pin: {serverId: 'srv_a', fingerprint: 'fp'}, session: {sessionFamilyId: 'family', viewer: {serverId: 'srv_a'}}}};
  const theme = createTheme({isTV: true, width: 1920});

  const {ServersRoutePage} = await screenModule(new URL('../src-next/pages/shared/accounts/ServersRoutePage.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {isTV: true, OS: 'ios', constants: {}}, Dimensions: {get: () => ({width: 1920, height: 1080})}, Text: 'Text', View: 'View'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError: (error: Error) => ({body: error.message})},
    '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {
      snapshot: async () => ({selectedServerId: 'srv_a', servers: [{id: 'srv_a', name: 'Living Room', signIn: 'local', signedIn: true, familyId: 'family', fingerprint: 'fp'}]}),
      accountCredentials: () => ({subscribe: () => () => {}, getSnapshot: () => ({}), synchronize: async () => {}}),
      switchServer: async () => {throw new Error('should not call switchServer when returning to already connected server');},
      forgetServer: async () => {},
      signOutServer: async () => {},
    }},
    '../../../platform/app-session-storage': {nativeAppSessions: {read: async () => ({servers: [saved]}), selected: () => saved}, subscribeNativeAppSessions: () => () => {}},
    '../../../platform/offline-downloads': {offlineDownloads: {getSnapshot: () => ({entries: []})}, offlineOwnerKey: () => 'owner'},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/navigation/back': {registerBack: (handler: () => boolean) => {backHandlers.add(handler); return () => backHandlers.delete(handler);}},
    '../../../platform/tv-menu': {useTVMenuCapture: (capture: boolean) => {menuCaptures.push(capture);}},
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

  let tree: any;
  const host = createFabricHookHost(() => {tree = ServersRoutePage({onComplete: () => completed.push(1)});});
  const settle = async () => {for (let i = 0; i < 4; i++) {await host.rerender(); await host.flush();}};
  try {
    await host.mount(); await settle();
    assert.equal(menuCaptures.at(-1), true, 'tvOS Menu key is captured when a connected server can return to Portico');

    // Pressing Menu/Back returns cleanly to Portico instead of exiting to Apple TV Home.
    const backHandled = [...backHandlers].some(fn => fn());
    assert.equal(backHandled, true, 'Back is handled instead of falling through to OS exit');
    assert.equal(completed.length, 1, 'Back invokes return to Portico');

    // Selecting the connected server row also returns cleanly without a dead-end trap.
    const chooser = nodes(tree).find(node => node.type === 'TVChooser')!;
    chooser.props.onSelect({id: 'srv_a', name: 'Living Room', signIn: 'local', signedIn: true});
    assert.equal(completed.length, 2, 'selecting the connected server returns cleanly');

    // Opening Sign out sheet on TV hides downloads copy/toggle and renders TV focusable buttons.
    chooser.props.onSignOut({id: 'srv_a', familyId: 'family', fingerprint: 'fp', name: 'Living Room', signedIn: true});
    await settle();
    const sheet = nodes(tree).find(node => node.type === 'BottomSheet')!;
    assert.equal(sheet.props.open, true);
    assert.ok(sheet.props.initialFocusRef, 'TV Sign out sheet provides initialFocusRef');
    const sheetNodes = nodes(sheet);
    const removeDownloads = sheetNodes.find(node => node.props?.focusId === 'sign-out-remove-downloads' || node.props?.onToggle);
    assert.equal(removeDownloads, undefined, 'TV Sign out sheet hides Remove my downloads toggle');
    const signOutText = sheetNodes.find(node => node.props?.body !== undefined);
    assert.equal(signOutText.props.body, defaultI18n.t('settings.signOutConfirm.bodyTV'), 'TV Sign out sheet uses TV copy');

    // Verify ServerSignOutFooter renders TV Buttons (not focusTreatment="none").
    const {ServerSignOutFooter} = await screenModule(new URL('../src-next/kit/accounts/ServersRouteParts.tsx', import.meta.url), {
      react: {...React, default: React},
      'react-native': {Text: 'Text', View: 'View'},
      '../controls': {Button: 'Button', Focusable: 'Focusable'},
      '../Icon': {Icon: 'Icon'},
      '../frames/TVAuthLayout': {TVAccountFields: 'TVAccountFields'},
      '../theme': {useTheme: () => theme},
    });
    const footerTree = ServerSignOutFooter({label: 'Sign out', busy: false, onConfirm() {}, cancelLabel: 'Cancel', onCancel() {}});
    const footerButtons = nodes(footerTree).filter(node => node.type === 'Button');
    assert.equal(footerButtons.length, 2, 'both Sign out and Cancel render as kit Buttons with TV focus rings');
    assert.equal(footerButtons[0].props.variant, 'danger');
    assert.equal(footerButtons[0].props.focusTreatment, undefined);
    assert.equal(footerButtons[1].props.variant, 'glass');
    assert.equal(footerButtons[1].props.preferredFocus, true);
  } finally {
    await host.unmount();
  }
});

test('TVCredentialForm steers Down from Password to Continue via nextFocusDown and TVFocusGuideView, and Username Next advances to Password on tvOS', async () => {
  const focused: any[] = [];
  let currentFocus: any;
  const handles = new WeakMap<object, number>();
  let nextHandle = 100;
  const {TVCredentialForm} = await screenModule(new URL('../src-next/tv/auth/TVCredentialForm.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      View: 'View',
      TVFocusGuideView: 'TVFocusGuideView',
      Platform: {OS: 'ios', isTV: true},
      findNodeHandle: (host: object | null) => {
        if (!host) return null;
        if (!handles.has(host)) handles.set(host, ++nextHandle);
        return handles.get(host)!;
      },
    },
    '../../../../../packages/i18n/src': {defaultI18n},
    '@portico/design': {tvAccountSpec: {actionGap: 20}},
    '../../kit/controls': {Button: 'Button', TextField: 'Field'},
    '../../kit/focus': {
      FocusProvider: 'Provider',
      FocusRegion: 'Region',
      useFocusRegistry: () => ({
        focus: (address: unknown) => {focused.push(address);},
        capture: () => currentFocus,
      }),
    },
    '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus() {}},
    './entry-revision': {useTVBusyEntryRevision: () => 0},
    '../../kit/frames/TVAuthLayout': {TVAuthLayout: 'Layout', TVAccountFields: 'AccountFields'},
  });

  const inScope = (props: any) => {
    const scope = TVCredentialForm(props);
    const child = [scope.props.children].flat()[0];
    return child.type(child.props);
  };
  let tree: any;
  const props = {
    kind: 'portico', username: 'alice', password: 'secret', busy: false,
    usernamePlaceholder: 'auth.usernameOrEmail',
    onUsernameChange() {}, onPasswordChange() {}, onSubmit() {}, onBack() {},
  };
  const host = createFabricHookHost(() => {tree = inScope(props);});
  await act(() => host.mount());
  try {
    const fields = () => nodes(tree).filter(node => typeof node.type === 'function');
    const submitBtn = () => nodes(tree).find(node => node.type === 'Button' && node.props.focusId === 'submit')!;
    const passwordHost = {tag: 'password'};
    const submitHost = {tag: 'submit'};
    await act(() => {
      fields()[1].props.focusRef(passwordHost);
      submitBtn().props.ref(submitHost);
    });
    const usernameProps = fields()[0].props;
    const passwordProps = fields()[1].props;
    assert.equal(usernameProps.nextFocusDown, handles.get(passwordHost), 'Username nextFocusDown targets Password');
    assert.equal(passwordProps.nextFocusDown, handles.get(submitHost), 'Password nextFocusDown targets Continue');
    const guide = nodes(tree).find(node => node.type === 'TVFocusGuideView')!;
    assert.equal(guide.props.autoFocus, true);
    assert.deepEqual(guide.props.destinations, [submitHost], 'TVFocusGuideView aims focus at Continue on tvOS');

    // Pressing Next on Username advances to Password immediately and re-asserts after tvOS keyboard dismissal if needed.
    currentFocus = {regionId: 'tv.auth.portico.credentials', childId: 'username'};
    await act(() => {usernameProps.onSubmitEditing();});
    assert.deepEqual(focused, [{regionId: 'tv.auth.portico.credentials', childId: 'password'}]);
    await new Promise(resolve => setTimeout(resolve, 280));
    assert.equal(focused.length, 2, 'tvOS re-asserts Password focus after keyboard dismissal when focus bounced back to Username');
    assert.deepEqual(focused[1], {regionId: 'tv.auth.portico.credentials', childId: 'password'});
  } finally {
    await host.unmount();
  }
});

test('useTVQueuePolicy keeps Shuffle/Repeat mounted across transitions, QueueRow stacks Now playing without squeezing title, and TVQueueRows blocks play on current row', async () => {
  // 1. useTVQueuePolicy stability across transient !canApply track handovers.
  const h = hooks();
  const {useTVQueuePolicy} = await screenModule(new URL('../src-next/pages/shared/player/useTVQueuePolicy.ts', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect},
    '../../../../../../packages/i18n/src': {defaultI18n},
  });
  let allow = true;
  const queue: any = {queue: {id: 'q1', revision: '1', shuffled: false, repeat: 'off'}};
  const fence: any = {kind: 'queue', sessionId: 's1', entryId: 'e1'};
  const policy: any = {canApply: () => allow, apply: async () => {}};
  const initial = h.render(() => useTVQueuePolicy({fence, queue, policy, reportError() {}, testID: 'np'}));
  assert.ok(initial.shuffle && initial.repeat);
  assert.equal(initial.shuffle.disabled, false);

  allow = false;
  const transitioning = h.render(() => useTVQueuePolicy({fence: {...fence, entryId: 'e2'}, queue, policy, reportError() {}, testID: 'np'}));
  assert.ok(transitioning.shuffle && transitioning.repeat, 'Shuffle and Repeat stay mounted during transient track transition');
  assert.equal(transitioning.shuffle.disabled, true);
  assert.equal(transitioning.shuffle.focusableWhenDisabled, true);
  assert.equal(transitioning.repeat.disabled, true);
  assert.equal(transitioning.repeat.focusableWhenDisabled, true);

  // 2. QueueRow on TV stacks Now playing inside the text column so titles wrap on word boundaries.
  const theme = createTheme({isTV: true, width: 1920});
  const {QueueRow} = await screenModule(new URL('../src-next/kit/player/QueueRow.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Text: 'Text', View: 'View'},
    '@portico/design': {frameSpec: {audio: {tv: {row: 76, rowArt: 68, rowArtRadius: 10}, wide: {row: 56, rowArt: 44, rowArtRadius: 8}}}},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: () => '1:00'},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Focusable: 'Focusable'},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (c: string) => c},
    '../theme': {useTheme: () => theme},
  });
  const rowTree = QueueRow({testID: 'row-1', title: 'Remux Nocturne', detail: ['Portico QA Ensemble'], seconds: 60, current: true});
  const rowChildren = [rowTree.props.children].flat().filter(Boolean);
  assert.equal(rowChildren.length, 2, 'TV current row has only [textColumn, duration] — Now playing does not steal horizontal width');
  const textColumn = rowChildren[0];
  const columnTexts = nodes(textColumn).filter(node => node.type === 'Text');
  assert.equal(columnTexts[0].props.children, 'Remux Nocturne');
  assert.equal(columnTexts[0].props.textBreakStrategy, 'simple');
  assert.equal(columnTexts.at(-1).props.children, defaultI18n.t('player.queueNowPlaying'), 'Now playing lives inside the vertical text column');

  // 3. TVQueueRows does not wire onPress for current row.
  const {TVQueueRows} = await screenModule(new URL('../src-next/kit/player/TVQueueRows.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    './QueueRow': {QueueRow: 'QueueRow', QueueGroupLabel: 'QueueGroupLabel'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../overlays': {Menu: 'Menu'},
    '../theme': {useTheme: () => theme},
  });
  const played: string[] = [];
  const rowsTree = TVQueueRows({
    testID: 'q', interactive: true,
    model: {
      tvUpcoming: [
        {entryId: 'e2', title: 'Remux Nocturne', current: true},
        {entryId: 'e3', title: 'Seek Accuracy Finale', current: false},
      ],
      tvSummary: ['1 song'],
      entry: 'e2',
      labels: new Map(),
      canPlay: true,
      remember() {},
      play: (id: string) => played.push(id),
      songMenu: {canOpen: () => false, open() {}, menu: {open: false, onOpenChange() {}, items: []}},
    } as any,
  });
  const renderedRows = nodes(rowsTree).filter(node => node.type === 'QueueRow');
  assert.equal(renderedRows[0].props.onPress, undefined, 'current row does not fire playEntry');
  assert.equal(renderedRows[0].props.focusableWhenDisabled, true, 'current row remains focusable');
  assert.equal(typeof renderedRows[1].props.onPress, 'function', 'upcoming row remains playable');
  renderedRows[1].props.onPress();
  assert.deepEqual(played, ['e3']);
});
