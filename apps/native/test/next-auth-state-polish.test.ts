// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import {rowSpec, tvAccountSpec} from '@portico/design';
import {ApiError} from '../../../packages/client-core/src/index.ts';
import {SetupCodeService, type SetupCodeJournal} from '../../../packages/client-core/src/setup-code.ts';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme, nativeType} from '../src-next/kit/theme';
import {tvCanvasFrame} from '../src-next/platform/layout/tv-canvas';
import {useTVBusyEntryRevision} from '../src-next/tv/auth/entry-revision';
import * as tvCodeOpening from '../src-next/screens/accounts/tv-code-opening';
import * as tvApprovalFinalization from '../src-next/screens/accounts/tv-approval-finalization';
import * as tvApprovalCredentials from '../src-next/screens/accounts/tv-approval-credentials';
import * as directoryChooser from '../src-next/screens/accounts/directory-chooser';
import * as accountWork from '../src-next/platform/account-work';
import * as passwordPolicy from '../../../packages/client-core/src/password-strength';
import * as joinLink from '../../../packages/client-core/src/join-link';
import * as invitationCode from '../../../packages/client-core/src/short-invitation-code';
import * as serverAddress from '../../../packages/client-core/src/server-address';
import {routeOrigin} from '../../../packages/client-core/src/route-identity';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const flatten = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style ?? {};
const settle = async () => {for (let i = 0; i < 6; i++) await act(() => {});};
const react = {...React, default: React};
const absoluteFillObject = {position: 'absolute' as const, top: 0, right: 0, bottom: 0, left: 0};

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('no React Native style inset shorthand remains in src-next/kit or src-next/tv (Vega OS compatibility)', () => {
  const root = path.resolve(new URL('../src-next', import.meta.url).pathname);
  const dirs = [path.join(root, 'kit'), path.join(root, 'tv')];
  const styleInsetPattern = /(?:\bposition\s*:\s*['"]absolute['"][^}\n]*\binset\s*:|\bstyles\.ring\s*,\s*\{\s*inset\s*:|absoluteFillObject\s*,\s*\{\s*inset\s*:)/;
  const offenders: string[] = [];
  for (const dir of dirs) {
    for (const file of walkTsFiles(dir)) {
      const content = readFileSync(file, 'utf8');
      if (styleInsetPattern.test(content)) offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], `Found Vega-incompatible style inset shorthand in: ${offenders.join(', ')}`);
});

test('standalone TV StateLayout scales via TVDesignCanvas, shows Portico wordmark at TVAccountCanvas coords, and draws loading spinner', async () => {
  const previousRequire = Object.getOwnPropertyDescriptor(globalThis, 'require');
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (spec: string) => {
    assert.equal(spec, '../../../assets/wordmark.png');
    return 'wordmark';
  }});
  const tvTheme = createTheme({isTV: true, width: 1920});
  const native = {
    ActivityIndicator: 'ActivityIndicator', Image: 'Image', Platform: {OS: 'android', isTV: true},
    StyleSheet: {absoluteFill: absoluteFillObject, absoluteFillObject, create: (v: any) => v, flatten},
    Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1280, height: 800}),
  };
  const canvasMod = await screenModule(new URL('../src-next/kit/overlays/TVDesignCanvas.tsx', import.meta.url), {
    react, 'react-native': native, '../../platform/layout/tv-canvas': {tvCanvasFrame}, '../theme': {useTheme: () => tvTheme},
  });
  const {StateLayout} = await screenModule(new URL('../src-next/kit/states/StateLayout.tsx', import.meta.url), {
    react, 'react-native': native, '@portico/design': {tvAccountSpec}, '../../kit/states/BrandBar': {BrandBar: 'BrandBar'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (v: number) => React.useRef({value: v}).current,
      useAnimatedStyle: (fn: () => any) => fn(),
      withTiming: (v: number) => v,
    },
    '../Icon': {Icon: 'Icon'},
    '../theme': {nativeType, useTheme: () => tvTheme},
    '../useMotion': {useMotion: () => ({timing: () => ({duration: 160})})},
    '../../platform/native-blur': {BlurView: 'BlurView', glassRecipe: () => ({nativeBlur: false})},
    '../../platform/keyboard': {useKeyboardHeight: () => 0},
    '../overlays/TVDesignCanvas': canvasMod,
    './CountdownRing': {CountdownRing: 'CountdownRing'},
    './StateActionButton': {StateActionButton: 'StateActionButton'},
  });
  try {
    let standaloneTree: any, embeddedTree: any;
    const renderNode = (node: any): any => {
      if (Array.isArray(node)) return node.map(renderNode);
      if (node && typeof node === 'object' && typeof node.type === 'function') return renderNode(node.type(node.props));
      if (node && typeof node === 'object' && node.props) return {...node, props: {...node.props, children: renderNode(node.props.children)}};
      return node;
    };
    const host = createFabricHookHost(() => {
      standaloneTree = renderNode(StateLayout({standalone: true, loading: true, testID: 'accounts-server-list-loading', title: 'Loading your servers'}));
      embeddedTree = renderNode(StateLayout({testID: 'embedded-state', title: 'Inside shell'}));
    });
    await act(() => host.mount());
    try {
      const standaloneNodes = nodes(standaloneTree);
      const canvas = standaloneNodes.find(n => n.props?.style?.transformOrigin === 'top left');
      assert.ok(canvas, 'standalone TV StateLayout wraps content in TVDesignCanvas');
      assert.equal(canvas.props.style.width, 1920);
      assert.equal(canvas.props.style.height, 1080);
      assert.deepEqual(canvas.props.style.transform, [{scale: 2 / 3}]);

      const wordmark = standaloneNodes.find(n => n.type === 'Image' && n.props.source === 'wordmark');
      assert.ok(wordmark, 'standalone TV StateLayout renders the Portico wordmark');
      assert.deepEqual(wordmark.props.style, {
        position: 'absolute', left: tvTheme.layout.gutter.tvAuth, top: tvAccountSpec.wordmark.top,
        width: tvAccountSpec.wordmark.width, height: tvAccountSpec.wordmark.height,
      });

      const animated = standaloneNodes.find(n => n.type === 'AnimatedView');
      const animatedStyle = flatten(animated.props.style);
      assert.equal(animatedStyle.top, 0);
      assert.equal(animatedStyle.bottom, 0);
      assert.equal(animatedStyle.left, 0);
      assert.equal(animatedStyle.right, 0);
      assert.equal(animatedStyle.inset, undefined);
      assert.equal(animatedStyle.justifyContent, 'center');

      const spinner = standaloneNodes.find(n => n.type === 'ActivityIndicator');
      assert.ok(spinner, 'loading interstitial renders an ActivityIndicator');
      assert.equal(spinner.props.size, 'large');

      const embeddedNodes = nodes(embeddedTree);
      assert.equal(embeddedNodes.find(n => n.type === 'Image'), undefined, 'non-standalone StateLayout does not render TV brand wordmark');
      assert.equal(embeddedNodes.find(n => n.props?.style?.transformOrigin === 'top left'), undefined, 'non-standalone StateLayout does not double-scale');
    } finally {
      await host.unmount();
    }
  } finally {
    if (previousRequire) Object.defineProperty(globalThis, 'require', previousRequire);
    else Reflect.deleteProperty(globalThis, 'require');
  }
});

test('standalone callers pass standalone (and loading on loading interstitials) to StateLayout', async () => {
  const {AppErrorBoundary} = await screenModule(new URL('../src-next/shell/AppErrorBoundary.tsx', import.meta.url), {
    react, 'react-native': {Platform: {OS: 'android'}, Text: 'Text'},
    '../../../../packages/i18n/src': {defaultI18n},
    '../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: ''})},
    '../kit/states': {StateLayout: 'StateLayout'},
    '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../platform/clipboard': {copyText: async () => {}},
    '../platform/tv-menu': {captureTVMenuKey: () => () => {}},
    '../platform/home-action-diagnostics': {homeActionDiagnostics: {error() {}, lifetime() {}}},
    '../kit/navigation/back': {registerBack: () => () => {}},
    '../kit/controls/FormError': {FormError: 'FormError'},
  });
  const boundary = new AppErrorBoundary({children: null});
  boundary.state = {failedAt: Date.now(), generation: 0};
  const failureEl: any = boundary.render();
  let failureTree: any;
  const failureHost = createFabricHookHost(() => {failureTree = failureEl.type(failureEl.props);});
  await act(() => failureHost.mount());
  try {
    assert.equal(failureTree.type, 'StateLayout');
    assert.equal(failureTree.props.standalone, true, 'AppErrorBoundary enables standalone TV canvas & wordmark');
  } finally {
    await failureHost.unmount();
  }

  const {DirectoryAccessRefused} = await screenModule(new URL('../src-next/kit/accounts/DirectoryAccessRefused.tsx', import.meta.url), {
    react, '../../../../../packages/i18n/src': {defaultI18n}, '../states': {StateLayout: 'StateLayout'},
  });
  const refusedTree: any = DirectoryAccessRefused({serverName: 'Home', busy: false, onOther() {}, onRefresh() {}});
  assert.equal(refusedTree.props.standalone, true);

  const {ServerNeedsUpdate} = await screenModule(new URL('../src-next/kit/accounts/ServerNeedsUpdate.tsx', import.meta.url), {
    react, 'react-native': {Platform: {OS: 'android'}}, '../../../../../packages/i18n/src': {defaultI18n},
    '../states/StateLayout': {StateLayout: 'StateLayout'},
  });
  assert.equal((ServerNeedsUpdate({refusal: {kind: 'app', serverName: 'Home'} as any, onBack() {}}) as any).props.standalone, true);
  assert.equal((ServerNeedsUpdate({refusal: {kind: 'server', serverName: 'Home'} as any, onBack() {}}) as any).props.standalone, true);
});

test('AccountEntryServerRow uses TVAccountRow geometry on TV and tinted icon tile + Owner pill on touch', async () => {
  for (const isTV of [true, false]) {
    const theme = createTheme({isTV, width: isTV ? 1920 : 390});
    const parts = await screenModule(new URL('../src-next/kit/accounts/AccountEntryParts.tsx', import.meta.url), {
      react, 'react-native': {Image: 'Image', Text: 'Text', View: 'View'}, 'react-native-qrcode-svg': {default: 'QRCode'},
      '@portico/design': {rowSpec, tvAccountSpec},
      '../controls': {Button: 'Button', Focusable: 'Focusable'},
      '../Icon': {Icon: 'Icon'},
      '../frames/TVAuthLayout': {TVAccountFields: 'TVAccountFields'},
      '../theme': {useTheme: () => theme},
      './LegalAgreement': {LegalAgreement: 'LegalAgreement'},
    });
    const listTree: any = parts.AccountEntryServerList({children: null});
    const rowTree: any = parts.AccountEntryServerRow({
      name: 'Living Room Server', owner: 'Owner', subtitle: 'Available',
      offline: false, disabled: false, preferredFocus: isTV, accessibilityLabel: 'Living Room Server, Owner', onPress() {},
    });
    assert.equal(rowTree.type, 'Focusable');
    const all = nodes(rowTree);
    const icons = all.filter(n => n.type === 'Icon');
    const texts = all.filter(n => n.type === 'Text');
    assert.ok(texts.some(n => n.props.children === 'Living Room Server'));
    assert.ok(texts.some(n => n.props.children === 'Owner'));
    assert.ok(texts.some(n => n.props.children === 'Available'));
    if (isTV) {
      assert.equal(listTree.props.style.width, tvAccountSpec.fieldsWidth);
      assert.equal(rowTree.props.focusKind, 'row');
      assert.equal(rowTree.props.focusRadius, rowSpec.group.radius.tv);
      assert.equal(rowTree.props.style.minHeight, rowSpec.minHeight.withSubtitle.tv);
      assert.equal(icons[0].props.size, tvAccountSpec.rowIcon.glyph);
      assert.equal(icons[1].props.size, 26);
    } else {
      assert.equal(rowTree.props.style({focused: false, pressed: false}).minHeight, 64);
      assert.equal(icons[0].props.size, 19);
      assert.equal(icons[1].props.size, 16);
    }
  }
});

test('Choose a server routes through AccountForm on phone and puts Sign out of Portico Account in detailsAction on phone and TV', async () => {
  for (const isTV of [false, true]) {
    const theme = createTheme({isTV, width: isTV ? 1920 : 390});
    const primitives = await screenModule(new URL('../src-next/pages/shared/accounts/entry/EntryPrimitives.tsx', import.meta.url), {
      react, '../../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../kit/frames/TVAuthLayout': {TVAuthLayout: 'TVAuthLayout'},
      '../../../../kit/states': {StateLayout: 'StateLayout'},
      '../../../../kit/controls': {FormError: 'FormError', Switch: 'Switch', TextField: 'TextField'},
      '../../../../kit/accounts/PhonePINEntry': {PhonePINEntry: 'PhonePINEntry'},
      '../../../../kit/accounts/AccountEntryParts': {
        AccountEntryEndedNotice: 'AccountEntryEndedNotice', AccountEntryFields: 'AccountEntryFields',
        AccountEntryLegal: 'AccountEntryLegal', AccountEntryPasswordToggle: 'AccountEntryPasswordToggle',
        AccountEntryStep: 'AccountEntryStep', AccountEntryNotice: 'AccountEntryNotice',
      },
      '../../../../kit/accounts/AccountForm': {AccountForm: 'AccountForm'}, '../../../../kit/accounts/AccountAvatar': {AccountAvatar: 'AccountAvatar'},
      '../../../../pages/shared/accounts/entry/entry-helpers': {setupElsewhereRefusal: () => false},
    });
    const dirStage = await screenModule(new URL('../src-next/pages/shared/accounts/entry/EntryDirectoryStages.tsx', import.meta.url), {
      react, '../../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../kit/states': {StateLayout: 'StateLayout'}, '../../../../kit/controls': {Button: 'Button'},
      '../../../../kit/accounts/AccountEntryParts': {AccountEntryServerList: 'AccountEntryServerList', AccountEntryServerRow: 'AccountEntryServerRow'},
      '../../../../kit/accounts/DirectoryAccessRefused': {DirectoryAccessRefused: 'DirectoryAccessRefused'},
      '../../../../platform/accounts': {nativeAccounts: {}},
      '../../../../platform/server-sign-in': {NativeServerSignIn: {}},
      '../../../../screens/accounts/directory-chooser': directoryChooser,
      '../../../../screens/accounts/directory-refusal': {directoryAccessRefused: () => false, directoryClockSkew: () => false, directoryIdentityUnconfirmed: () => false},
      '../../../touch/accounts/NoServersPage': {NoServersPage: 'PhoneNoServers'},
      '../../../touch/accounts/OfflineServersPage': {OfflineServersPage: 'PhoneOffline'},
      '../../../tv/accounts/NoServersPage': {NoServersPage: 'TVNoServers'},
      '../../../tv/accounts/OfflineServersPage': {OfflineServersPage: 'TVOffline'},
    });
    let nextStage = '';
    const view: any = {
      theme, stage: 'servers', setStage: (s: string) => {nextStage = s;}, busy: false, error: undefined,
      servers: [{id: 'srv-1', name: 'Home Server', baseUrl: 'https://home.test', publicKey: 'pk', policyRevision: 1, role: 'owner', online: true}],
      target: undefined, directoryList: 'ready', tvDevice: isTV, allDirectoryOffline: false, hostedWaiting: false,
      backAction: {id: 'back', label: 'Back', onPress() {}},
      connectDirectory() {}, setUsername() {}, setPassword() {}, setAddress() {}, directFlow: {notice: undefined, active: () => false},
    };
    const kit = primitives.createEntryPrimitives(view);
    const tree = dirStage.renderEntryDirectoryStage({view, props: {onComplete() {}}, kit});
    assert.equal(tree.type, isTV ? 'TVAuthLayout' : 'AccountForm', isTV ? 'TV uses TVAuthLayout' : 'Touch uses AccountForm (SignInFrame)');
    assert.equal(tree.props.children, undefined, 'Sign out is no longer an orphan floating link under the actions');
    assert.equal(tree.props.detailsAction?.id, 'sign-out-portico');
    assert.equal(tree.props.detailsAction?.label, defaultI18n.t('accounts.signOut.portico'));
    tree.props.detailsAction.onPress();
    assert.equal(nextStage, 'account-sign-out');
    if (isTV) continue;
    // Where the list is the first page there is nothing behind it: no Back, and the other ways in are links under the servers.
    const left: string[] = [], rootView = {...view, rootEntry: true, signedInAs: 'alex', differentAccount: () => left.push('different'),
      lifetime: {current: true}, stageRef: {current: 'servers'}, busyRef: {current: false}, cancelDirectory() {}, setAddress() {}, setPassword() {}, setCode() {}};
    const root = dirStage.renderEntryDirectoryStage({view: rootView, props: {onComplete() {}}, kit: primitives.createEntryPrimitives(rootView)});
    assert.equal(root.props.back, undefined); assert.equal(root.props.avatar?.props.name, 'alex');
    const links = [...nodes(root.props.children), ...nodes(root.props.beforeActions), ...nodes(root)].filter(node => node.type === 'Button');
    const link = (id: string) => links.find(node => node.props.testID === id)!;
    assert.ok(link('accounts-entry-refresh-servers'));
    link('accounts-entry-different-account').props.onPress(); assert.deepEqual(left, ['different']);
    link('accounts-entry-local-server').props.onPress(); assert.equal(nextStage, 'address');
  }
});

test('TVCodePresenter never renders an empty QR card and keeps only one primary button', async () => {
  const tvTheme = createTheme({isTV: true, width: 1920});
  const {TVCodePresenter} = await screenModule(new URL('../src-next/tv/auth/TVCodePresenter.tsx', import.meta.url), {
    react,
    'react-native': {ActivityIndicator: 'ActivityIndicator', StyleSheet: {absoluteFillObject}, Text: 'Text', View: 'View'},
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../kit/controls': {Button: 'Button'},
    '../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region'},
    '../../kit/theme': {nativeType, useTheme: () => tvTheme},
    '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus() {}},
    '../../platform/native-blur': {BlurView: 'Blur', glassRecipe: () => ({nativeBlur: false})},
    './entry-revision': {useTVBusyEntryRevision},
    '../../kit/frames/TVAuthLayout': {TVAuthLayout: 'Layout'},
  });
  const renderCard = (node: any): any => {
    if (Array.isArray(node)) return node.map(renderCard);
    if (node && typeof node === 'object' && typeof node.type === 'function') return renderCard(node.type(node.props));
    if (node && typeof node === 'object' && node.props) return {...node, props: {...node.props, children: renderCard(node.props.children)}};
    return node;
  };
  let loadingTree: any, errorTree: any;
  const host = createFabricHookHost(() => {
    const loadingWrapped: any = TVCodePresenter({mode: 'portico', body: 'Scan', busy: true, refreshing: true, onTypeCredentials() {}, onBack() {}, onLocal() {}});
    loadingTree = loadingWrapped.props.children.type(loadingWrapped.props.children.props);
    const errorWrapped: any = TVCodePresenter({mode: 'portico', body: 'Scan', busy: false, onNewCode() {}, onTypeCredentials() {}, onBack() {}, onLocal() {}});
    errorTree = errorWrapped.props.children.type(errorWrapped.props.children.props);
  });
  await act(() => host.mount());
  try {
    const loadingCard = renderCard(loadingTree.props.aside);
    const loadingNodes = nodes(loadingCard);
    assert.ok(loadingNodes.some(n => n.type === 'ActivityIndicator'), 'refreshing state shows spinner inside QR card');
    assert.ok(loadingNodes.some(n => n.type === 'Text' && n.props.children === defaultI18n.t('activation.gettingNewCode')));
    assert.ok(loadingNodes.some(n => n.props?.style?.minHeight === 560), 'card preserves full height while refreshing');

    const errorCard = renderCard(errorTree.props.aside);
    const errorNodes = nodes(errorCard);
    assert.ok(errorNodes.some(n => n.type === 'Text' && n.props.children === defaultI18n.t('activation.codeUnavailable')), 'failed state renders a crisp card instead of empty grey box');
    assert.ok(errorNodes.some(n => n.type === 'Text' && n.props.children === defaultI18n.t('activation.failed')));

    const region = nodes(errorTree).find(n => n.type === 'Region');
    assert.equal(region.props.style.flexWrap, 'wrap', 'action buttons wrap cleanly instead of squishing');
    const buttons = nodes(errorTree).filter(n => n.type === 'Button');
    const primaryButtons = buttons.filter(b => (b.props.variant ?? 'primary') === 'primary');
    assert.equal(primaryButtons.length, 1, 'never renders two white primary buttons at once');
    assert.equal(primaryButtons[0].props.focusId, 'new-code');
    assert.equal(buttons.find(b => b.props.focusId === 'credentials').props.variant, 'glass');
  } finally {
    await host.unmount();
  }
});

test('declining a TV activation code automatically requests a fresh code and shows the declined status note', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  let createCalls = 0, ids = 0;
  let pollMode: 'denied' | 'pending' = 'denied';
  const journals = new Map<string, SetupCodeJournal<unknown>>();
  const services: SetupCodeService<unknown>[] = [];
  const makeService = () => {
    const authority = 'https://accounts.example#tv-x25519-v1';
    const service = new SetupCodeService<unknown>(authority, {
      async create() {
        const code = ++createCalls === 1 ? 'ABCD-EFGH' : 'JKMN-PQRS';
        const verificationUri = 'https://web.getportico.tv/tv';
        return {
          deviceCode: 'd'.repeat(48), userCode: code, verificationUri,
          verificationUriComplete: `${verificationUri}#code=${code}`,
          expiresAt: new Date(Date.now() + 600_000).toISOString(), expiresIn: 600, interval: 5,
        };
      },
      async poll() {
        if (pollMode === 'denied') {
          pollMode = 'pending';
          throw new ApiError(400, 'access_denied', 'declined', false);
        }
        throw new ApiError(400, 'authorization_pending', 'pending', false);
      },
      async cancel() {},
    }, {
      async change(update) {
        const next = update(journals.get(authority));
        journals.set(authority, next);
        return next;
      },
    }, async () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    {requestTimeoutMs: 15_000, tickMs: 1000, replaceBeforeMs: 60_000, random: () => 0});
    services.push(service);
    return service;
  };

  let tree: any;
  const modules: Record<string, unknown> = {
    react,
    'react-native': {
      Platform: {isTV: true},
      AppState: {currentState: 'active', addEventListener: () => ({remove() {}})},
      BackHandler: {addEventListener: () => ({remove() {}})},
      TVEventControl: {enableTVMenuKey() {}, disableTVMenuKey() {}},
      View: 'View', Text: 'Text', Image: 'Image', NativeModules: {},
    },
    'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/route-identity': {routeOrigin},
    '../../../../../../packages/client-core/src/server-address': serverAddress,
    '../../../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: 'Fixture failure', category: 'unavailable'})},
    '../../../../../../packages/client-core/src/password-strength': passwordPolicy,
    '../../../../../../packages/client-core/src/join-link': joinLink,
    '../../../../../../packages/client-core/src/short-invitation-code': invitationCode,
    '../../../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../../../kit/states': {StateLayout: 'Layout'},
    '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'Field'},
    '../../../kit/artwork': {ProfilePicker: 'Picker'},
    '../../../tv/auth/code-retry': {useCodeRetry() {}},
    '../../../tv/auth': {TVCodePresenter: 'Code', TVFrontDoor: 'Front', TVCredentialForm: 'Credentials'},
    '../../../platform/account-work': accountWork,
    '../../../platform/device-platform': {deviceNoun: 'device.noun.phone'}, '../../../platform/accounts': {nativeAccounts: {accountCredentials: () => ({synchronize: async () => {}, getSnapshot: () => ({}), subscribe: () => () => {}})}},
    '../../../platform/server-sign-in': {NativeServerSignIn: class {static parseInvitationEntry() {return undefined;}}},
    '../../../platform/portico-sign-in': {NativePorticoSignIn: class {dispose() {}}},
    '../../../platform/server-connections': {browseNearby: async () => []},
    '../../../platform/tv-sign-in': {createNativePorticoTVSignIn: makeService},
    '../../../screens/accounts/directory-chooser': directoryChooser,
    '../../../platform/tv-menu': {useTVMenuCapture() {}},
    '../../../screens/accounts/tv-code-opening': tvCodeOpening,
    '../../../screens/accounts/tv-approval-finalization': tvApprovalFinalization,
    '../../../screens/accounts/tv-approval-credentials': tvApprovalCredentials,
    '../../../kit/accounts/LegalAgreement': {LegalAgreement: 'LegalAgreement'},
    '../../../platform/negotiation': {negotiationRefusal: () => undefined},
    '../../../kit/accounts/ServerNeedsUpdate': {ServerNeedsUpdate: 'ServerNeedsUpdate'},
    '../../../kit/accounts/AccountForm': {AccountForm: 'Layout'},
    '../../../kit/accounts/PasswordStrengthMeter': {PasswordStrengthMeter: 'PasswordStrengthMeter'},
    '../../../kit/accounts/PhoneFindServer': {PhoneFindServer: 'PhoneFindServer'},
    '../../touch/accounts/ServerSignInPage': {ServerSignInPage: 'PhoneServerSignIn'},
    '../../../shell/after-entry': {afterEntry: {request() {}, clear() {}, take() {}}},
  };
  const strict = new Proxy(modules, {get: (all, name: string) => all[name] ?? new Proxy({}, {
    get: (_, exported: string) => () => {throw new Error(`Unexpected boundary ${name}:${exported}`);},
  })});
  const {AccountEntryPage} = await screenModule(new URL('../src-next/pages/shared/accounts/AccountEntryPage.tsx', import.meta.url), strict);
  const host = createFabricHookHost(() => {tree = AccountEntryPage({onComplete() {}, resumeAccount: true});});
  await act(() => host.mount());
  try {
    t.mock.timers.tick(0); await settle();
    assert.equal(tree.type, 'Code');
    assert.equal(tree.props.userCode, 'ABCD-EFGH');
    assert.equal(tree.props.onNewCode, undefined);

    // Poll returns access_denied -> automatically cancels and requests a fresh code.
    t.mock.timers.tick(5000); await settle();
    t.mock.timers.tick(0); await settle();
    assert.equal(createCalls, 2, 'declined code automatically triggers a fresh code request');
    assert.equal(tree.type, 'Code');
    assert.equal(tree.props.userCode, 'JKMN-PQRS');
    assert.equal(tree.props.onNewCode, undefined, 'does not strand user with a manual Get a new code button when refresh succeeds');
    const statusText = nodes(tree.props.status).map(n => n.props?.children).flat().join(' ');
    assert.ok(statusText.includes(defaultI18n.t('activation.declinedNewCode')), 'shows clear status note about the declined previous sign-in');
  } finally {
    await host.unmount();
    for (const service of services) service.pause();
  }
});
