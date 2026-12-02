import assert from 'node:assert/strict';
import test from 'node:test';
import type {DirectSnapshot} from '../../../packages/client-core/src/profile-management';
import {nativeAccountMenu} from '../src-next/shell/account';
import {tvFocusIds} from '../src-next/shell/tv-focus';
import {createTheme, fontFamilies, nativeType} from '../src-next/kit/theme';
import {defaultI18n} from '../../../packages/i18n/src';
import {alpha} from '../src-next/kit/shell/visual';
import {tvAccountSpec} from '../../../packages/design/src/index';
import {createFocusRegistry} from '../src-next/kit/focus/registry';
import {screenModule} from './helpers/screen-harness.mjs';
import {fabricHost, React} from './helpers/fabric-host.mjs';

const profile = {id: 'profile', name: 'Demo', primary: true, position: 0, art: 'blue' as const, accessMarker: 'a', pinRequired: false};
const otherProfile = {id: 'other', name: 'Alex', primary: false, position: 1, art: 'purple' as const, accessMarker: 'b', pinRequired: true};
const kidsProfile = {id: 'kids', name: 'Kids', primary: false, position: 2, art: 'green' as const, accessMarker: 'c', pinRequired: false};
const account: DirectSnapshot = {authority: 'local', serverId: 'server', account: {id: 'account', username: 'demo', primaryProfileId: profile.id,
  role: 'owner', disabled: false, allowedLibraries: []}, profiles: [profile], canManage: true,
  capabilities: {manageAccount: true, managePeople: true, manageServer: true, manageSignIn: true}};
const authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'fence'};

function nodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object') return [];
  return [node, ...nodes(node.children ?? node.props?.children)];
}

function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object') {
    if (typeof node.props?.text === 'string') return node.props.text;
    if (node.children?.length) return textOf(node.children);
    if (node.props?.children !== undefined) return textOf(node.props.children);
  }
  return '';
}

async function loadTVProfileMenu(options: {os?: 'android' | 'ios'} = {}) {
  const os = options.os ?? 'android';
  const holds: {released: boolean}[] = [];
  const lifecycleCalls: Array<{
    open: boolean;
    modal: boolean;
    dismiss: (reason: any) => void;
    initialFocusRef: any;
    returnFocusRef: any;
    regionId: string;
  }> = [];
  const returns = await import('../src-next/shell/tv-profile-return.ts');
  const dismissalMod = await screenModule(new URL('../src-next/kit/overlays/native-dismissal.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: os, isTV: true}},
    '../focus/layer-stack': {LAYER_FOCUS_WAIT_MS: 1000},
  });
  const OverlayLayer = React.createContext<object | undefined>(undefined);
  const Focusable = React.forwardRef((props: any, ref: any) => {
    const child = typeof props.children === 'function' ? props.children({focused: false, pressed: false, hovered: false}) : props.children;
    const style = typeof props.style === 'function' ? props.style({focused: false, pressed: false, hovered: false}) : props.style;
    return React.createElement('Focusable', {...props, ref, style}, child);
  });
  const {TVProfileMenu} = await screenModule(new URL('../src-next/shell/TVProfileMenu.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      Image: 'Image', Modal: 'Modal', ScrollView: 'ScrollView', Text: 'Text', View: 'View',
      StyleSheet: {absoluteFill: {position: 'absolute', inset: 0}},
      Platform: {OS: os, isTV: true},
    },
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (value: number) => ({value}),
      withTiming: (value: unknown) => value,
    },
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {tvAccountSpec},
    '../../../../packages/i18n/src': {defaultI18n},
    '../kit/artwork': {ProfileFace: 'ProfileFace'},
    '../kit/controls': {Focusable},
    '../kit/controls/KeyHints': {BackCloseHints: 'BackCloseHints'},
    '../kit/focus': {
      createFocusRegistry,
      FocusProvider: ({children}: any) => React.createElement('FocusProvider', {}, children),
      FocusRegion: ({children, ...rest}: any) => React.createElement('FocusRegion', rest, children),
      UncoveredWindow: ({children}: any) => React.createElement('UncoveredWindow', {}, children),
      holdTVPageModal: () => {
        const entry = {released: false};
        holds.push(entry);
        return {pageCurrent: () => true, release: () => {entry.released = true;}};
      },
    },
    '../kit/Icon': {Icon: 'Icon'},
    '../kit/layout/TVRow': {TVRow: ({children}: any) => React.createElement('TVRow', {}, children)},
    '../kit/overlays/native-dismissal': dismissalMod,
    '../kit/overlays/OverlayHost': {
      OverlayLayer,
      useOverlayLifecycle: (open: boolean, modal: boolean, dismiss: (reason: any) => void, initialFocusRef: any, returnFocusRef: any, _delay: number, regionId: string) => {
        lifecycleCalls.push({open, modal, dismiss, initialFocusRef, returnFocusRef, regionId});
        return {};
      },
    },
    '../kit/overlays/OverlayPaintContext': {
      OVERLAY_PAINT_LIVE: {visible: true, interactive: true, root: true},
      OverlayPaintProvider: ({children, ...rest}: any) => React.createElement('OverlayPaintProvider', rest, children),
    },
    '../kit/overlays/TVDesignCanvas': {TVDesignCanvas: ({children}: any) => React.createElement('TVDesignCanvas', {}, children)},
    '../kit/shell/Layer': {Layer: ({children, ...rest}: any) => React.createElement('Layer', rest, children)},
    '../kit/shell/visual': {alpha},
    '../kit/theme': {fontFamilies, nativeType, useTheme: () => createTheme({isTV: true, width: 1920})},
    '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})},
    './tv-focus': {tvFocusIds},
    './tv-profile-return': returns,
  });
  return {TVProfileMenu, holds, lifecycleCalls, returns};
}

test('nativeAccountMenu projects ordered TV actions, inline profiles, member gating, and preserves phone contract', () => {
  const routes: unknown[] = [], open = (route: unknown) => {routes.push(route);};
  const one = nativeAccountMenu(account, open, true, () => true, undefined, profile.id);
  assert.deepEqual(one.actions.map(action => action.id), ['servers', 'notifications', 'together']);
  assert.deepEqual(one.profiles?.profiles.map(p => p.id), ['profile']);
  assert.equal(one.profiles?.selectedId, 'profile');

  const multi = nativeAccountMenu({...account, profiles: [profile, otherProfile, kidsProfile]}, open, true, () => true, undefined, otherProfile.id);
  assert.deepEqual(multi.actions.map(action => action.id), ['profiles', 'servers', 'notifications', 'together']);
  assert.deepEqual(multi.profiles?.profiles.map(p => p.id), ['profile', 'other', 'kids']);
  assert.equal(multi.profiles?.selectedId, 'other');
  multi.profiles?.onSelect('kids');
  assert.deepEqual(routes, [{kind: 'profiles', profileId: 'kids'}]);

  assert.equal(nativeAccountMenu({...account, account: {...account.account, role: 'member'}, canManage: false,
    capabilities: {manageAccount: false, managePeople: false, manageServer: false, manageSignIn: false}}, open, true).serverAction, undefined);
  assert.deepEqual(nativeAccountMenu(account, open).actions.map(action => action.id), ['profiles', 'servers', 'notifications', 'together', 'settings'], 'phone action contract stays unchanged');
  assert.equal(nativeAccountMenu(account, open).profiles, undefined, 'phone menu keeps its own contract');
});

test('full-screen TV Profile & Server page renders Who\'s watching over Layer, starts focus on active profile, and closes cleanly on Back or re-selecting current profile', async () => {
  const {TVProfileMenu, holds, lifecycleCalls, returns} = await loadTVProfileMenu();
  const ref = {current: {tag: 'rail-profile'} as any};
  const routes: unknown[] = [];
  const openChanges: Array<[boolean, unknown]> = [];
  const view = nativeAccountMenu({...account, profiles: [profile, otherProfile, kidsProfile]}, route => routes.push(route), true, () => true, undefined, profile.id);
  const snapshot: any = {
    authority, account: view,
    profile: {id: 'profile', name: 'Demo', initial: 'D', color: 'blue', primary: true, pinRequired: false},
    serverName: 'Actual server', unreadNotificationCount: 7,
  };
  const ids = tvFocusIds(authority);

  // Closed renders nothing and acquires no modal hold.
  const closedHost = await fabricHost();
  await closedHost.render(React.createElement(TVProfileMenu, {snapshot, open: false, onOpenChange: () => {}, returnFocusRef: ref}));
  assert.deepEqual(closedHost.root, []);
  assert.equal(holds.length, 0);
  await closedHost.unmount();

  // Open renders full-screen Modal over Layer + TVDesignCanvas + UncoveredWindow.
  const host = await fabricHost();
  await host.render(React.createElement(TVProfileMenu, {
    snapshot, open: true,
    onOpenChange: (open: boolean, reason?: unknown) => openChanges.push([open, reason]),
    returnFocusRef: ref,
  }));
  try {
    assert.equal(holds.length, 1);
    assert.equal(holds[0]!.released, false);
    const all = nodes(host.root);
    const modal = all.find(node => node.type === 'Modal');
    assert.ok(modal && modal.props.visible === true && modal.props.transparent === false);
    const layer = all.find(node => node.type === 'Layer');
    assert.equal(layer?.props.testID, ids.profileMenu);
    assert.ok(all.some(node => node.type === 'TVDesignCanvas'));
    assert.ok(all.some(node => node.type === 'UncoveredWindow'));
    assert.ok(all.some(node => node.type === 'TVRow'), 'horizontal profile scroller sits directly in TVRow');
    assert.ok(all.some(node => node.type === 'BackCloseHints'), 'standard TV Back Close hint at foot');

    // Heading names the server.
    const header = all.find(node => node.type === 'Text' && node.props.accessibilityRole === 'header');
    assert.equal(textOf(header), defaultI18n.t('auth.whosWatchingOnServer', {server: 'Actual server'}));

    // Focus lifecycle receives genuine rail profile returnFocusRef, initialFocusRef bound to active profile, and regionId.
    const lifecycle = lifecycleCalls.at(-1)!;
    assert.equal(lifecycle.returnFocusRef, ref, 'the genuine rail profile ref is handed to the overlay lifecycle');
    assert.ok(lifecycle.initialFocusRef.current, 'initialFocusRef attaches to the starting profile avatar');
    assert.equal(lifecycle.regionId, ids.profileMenu);

    // All three profiles rendered in centered horizontal FocusRegion, starting focus on active profile.
    const regions = all.filter(node => node.type === 'FocusRegion');
    const profilesRegion = regions.find(r => r.props.id === `${ids.profileMenu}.profiles`)!;
    const actionsRegion = regions.find(r => r.props.id === `${ids.profileMenu}.actions`)!;
    assert.equal(profilesRegion.props.entry, 'profile');
    assert.deepEqual(profilesRegion.props.order, ['profile', 'other', 'kids']);
    assert.deepEqual(profilesRegion.props.edges, {down: actionsRegion.props.id});
    assert.deepEqual(actionsRegion.props.edges, {up: profilesRegion.props.id});

    const profileControls = all.filter(node => node.type === 'Focusable' && String(node.props.testID).startsWith(`${ids.profileMenu}-profile-`));
    assert.deepEqual(profileControls.map(c => c.props.focusId), ['profile', 'other', 'kids']);
    assert.equal(profileControls[0].props.preferredFocus, true, 'focus starts on active profile');
    assert.equal(profileControls[1].props.preferredFocus, false);

    // Active profile face must NOT pass selected=true (otherwise ProfileFace draws a permanent second focus ring).
    const faces = all.filter(node => node.type === 'ProfileFace');
    assert.equal(faces.length, 3);
    assert.ok(faces.every(face => !face.props.selected), 'never draws a permanent second ring on TV');
    assert.equal(faces[1].props.locked, true, 'PIN-protected profile shows lock badge');

    // Action pill row omits redundant Switch profile when all profiles are inline, and keeps all server/account actions + owner Server settings.
    const actionControls = all.filter(node => node.type === 'Focusable' && String(node.props.testID).startsWith(`${ids.profileMenu}-item-`));
    assert.deepEqual(actionControls.map(c => c.props.focusId), ['servers', 'notifications', 'together', 'server']);
    assert.ok(textOf(actionControls.find(c => c.props.focusId === 'notifications')).includes('7 new'));
    assert.ok(textOf(actionControls.find(c => c.props.focusId === 'server')).includes(defaultI18n.t('next.shell.viewOnly')));

    // Selecting the CURRENTLY ACTIVE profile simply closes the page without signing out, navigating, or setting profileReturn.chose.
    returns.profileReturn.chose = false;
    profileControls[0].props.onPress();
    await host.settle();
    assert.deepEqual(openChanges, [[false, 'action']]);
    assert.deepEqual(routes, [], 'selecting active profile never navigates or signs out');
    assert.equal(returns.profileReturn.chose, false, 'returning from active profile keeps returnFocusRef');
    const paint = all.find(node => node.type === 'OverlayPaintProvider');
    assert.equal(paint.props.returnCurrent(), true, 'focus returns to rail profile item');

    // Menu/Back via Modal.onRequestClose closes cleanly with reason "back" and returns focus to rail profile.
    openChanges.length = 0;
    const backHost = await fabricHost();
    await backHost.render(React.createElement(TVProfileMenu, {
      snapshot, open: true,
      onOpenChange: (open: boolean, reason?: unknown) => openChanges.push([open, reason]),
      returnFocusRef: ref,
    }));
    const backModal = nodes(backHost.root).find(node => node.type === 'Modal');
    backModal.props.onRequestClose();
    await backHost.settle();
    assert.deepEqual(openChanges, [[false, 'back']]);
    assert.equal(nodes(backHost.root).find(node => node.type === 'OverlayPaintProvider').props.returnCurrent(), true);
    await backHost.unmount();
  } finally {
    await host.unmount();
  }
  assert.equal(holds[0]!.released, true, 'unmounting releases holdTVPageModal');
});

test('selecting a different profile or page-opening action marks profileMenuChose, closes, and opens the target route; member hides Server settings; absent serverName uses plain heading', async () => {
  const {TVProfileMenu, returns} = await loadTVProfileMenu();
  const ref = {current: null};
  const ids = tvFocusIds(authority);

  // Selecting another profile inline marks profileMenuChose before navigating and opens {kind: 'profiles', profileId}.
  const routes: unknown[] = [];
  let choseBeforeSelect = false;
  const open = (route: unknown) => {choseBeforeSelect = returns.profileReturn.chose; routes.push(route);};
  const multi = nativeAccountMenu({...account, profiles: [profile, otherProfile]}, open, true, () => true, undefined, profile.id);
  const closedEvents: unknown[] = [];
  const host = await fabricHost();
  await host.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: multi, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: undefined, unreadNotificationCount: 0} as any,
    open: true,
    onOpenChange: (v: boolean, r?: unknown) => closedEvents.push([v, r]),
    returnFocusRef: ref,
  }));
  const all = nodes(host.root);
  // Missing serverName uses plain Who's watching heading and never fabricates a fallback server name; unread 0 hides badge.
  const header = all.find(node => node.type === 'Text' && node.props.accessibilityRole === 'header');
  assert.equal(textOf(header), defaultI18n.t('auth.whosWatching'));
  assert.ok(!textOf(all.find(node => node.props?.focusId === 'notifications')).includes('new'));

  returns.profileReturn.chose = false;
  all.find(node => node.props?.testID === `${ids.profileMenu}-profile-other`).props.onPress();
  await host.settle();
  assert.equal(choseBeforeSelect, true, 'marks profileMenuChose before opening profile switch');
  assert.deepEqual(closedEvents, [[false, 'action']]);
  assert.deepEqual(routes, [{kind: 'profiles', profileId: 'other'}]);
  assert.equal(all.find(node => node.type === 'OverlayPaintProvider').props.returnCurrent(), false, 'does not pull focus back to rail while opening sub-page');
  await host.unmount();

  // Page-opening actions (servers, notifications, together, server) each record profileMenuChose before running onPress.
  for (const [id, expected] of [
    ['servers', {kind: 'servers'}],
    ['notifications', {kind: 'notifications'}],
    ['together', {kind: 'together'}],
    ['server', {kind: 'server-settings'}],
  ] as const) {
    routes.length = 0; choseBeforeSelect = false; returns.profileReturn.chose = false;
    const h = await fabricHost();
    await h.render(React.createElement(TVProfileMenu, {
      snapshot: {authority, account: multi, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server', unreadNotificationCount: 0} as any,
      open: true, onOpenChange: () => {}, returnFocusRef: ref,
    }));
    nodes(h.root).find(node => node.props?.testID === `${ids.profileMenu}-item-${id}`).props.onPress();
    await h.settle();
    assert.equal(choseBeforeSelect, true, `${id} marks profileMenuChose before opening`);
    assert.deepEqual(routes, [expected], `${id} opens its route`);
    await h.unmount();
  }

  // Fallback when account.profiles is absent: Switch profile pill stays in action row and still routes cleanly.
  routes.length = 0;
  const noInlineProfiles = {...multi, profiles: undefined};
  const fallbackHost = await fabricHost();
  await fallbackHost.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: noInlineProfiles, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true, onOpenChange: () => {}, returnFocusRef: ref,
  }));
  const fallbackActions = nodes(fallbackHost.root).filter(node => node.type === 'Focusable' && String(node.props.testID).startsWith(`${ids.profileMenu}-item-`));
  assert.deepEqual(fallbackActions.map(c => c.props.focusId), ['profiles', 'servers', 'notifications', 'together', 'server']);
  fallbackActions[0].props.onPress();
  await fallbackHost.settle();
  assert.deepEqual(routes, [{kind: 'profiles'}]);
  await fallbackHost.unmount();

  // Member role hides Server settings; empty availability withholds every action while keeping active profile avatar.
  const memberView = nativeAccountMenu({...account, account: {...account.account, role: 'member'}, canManage: false,
    capabilities: {manageAccount: false, managePeople: false, manageServer: false, manageSignIn: false}}, () => {}, true);
  const memberHost = await fabricHost();
  await memberHost.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: memberView, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true, onOpenChange: () => {}, returnFocusRef: ref,
  }));
  assert.ok(!nodes(memberHost.root).some(node => node.props?.focusId === 'server'));
  await memberHost.unmount();

  const emptyProjection = nativeAccountMenu(account, () => {}, true, () => false);
  const emptyHost = await fabricHost();
  await emptyHost.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: emptyProjection, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true, onOpenChange: () => {}, returnFocusRef: ref,
  }));
  assert.equal(nodes(emptyHost.root).filter(node => node.type === 'Focusable' && String(node.props.testID).startsWith(`${ids.profileMenu}-item-`)).length, 0);
  assert.equal(nodes(emptyHost.root).filter(node => node.type === 'Focusable' && String(node.props.testID).startsWith(`${ids.profileMenu}-profile-`)).length, 1);
  await emptyHost.unmount();
});

test('Forget remembered profile sits cleanly below avatars and runs in place without closing or marking a page choice', async () => {
  const {TVProfileMenu, returns} = await loadTVProfileMenu();
  const ref = {current: null};
  const ids = tvFocusIds(authority);
  let forgotten = 0;
  const forget = () => {forgotten++;};
  const closed: unknown[] = [];

  const withoutForget = await fabricHost();
  await withoutForget.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: nativeAccountMenu(account, () => {}, true), profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true, onOpenChange: (v: boolean) => closed.push(v), returnFocusRef: ref,
  }));
  assert.ok(!nodes(withoutForget.root).some(node => node.props?.focusId === 'forget-remembered'));
  await withoutForget.unmount();

  const withForget = await fabricHost();
  await withForget.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: nativeAccountMenu(account, () => {}, true, () => true, forget), profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true, onOpenChange: (v: boolean) => closed.push(v), returnFocusRef: ref,
  }));
  const all = nodes(withForget.root);
  const forgetButton = all.find(node => node.props?.testID === `${ids.profileMenu}-item-forget-remembered`);
  assert.ok(forgetButton, 'Forget remembered profile is rendered when device remembers profile');
  assert.equal(forgetButton.props.accessibilityLabel, 'Forget remembered profile');

  // Vertical focus chain connects profiles -> remember -> actions cleanly.
  const regions = all.filter(node => node.type === 'FocusRegion');
  const profilesRegion = regions.find(r => r.props.id === `${ids.profileMenu}.profiles`)!;
  const rememberRegion = regions.find(r => r.props.id === `${ids.profileMenu}.remember`)!;
  const actionsRegion = regions.find(r => r.props.id === `${ids.profileMenu}.actions`)!;
  assert.deepEqual(profilesRegion.props.edges, {down: rememberRegion.props.id});
  assert.deepEqual(rememberRegion.props.edges, {up: profilesRegion.props.id, down: actionsRegion.props.id});
  assert.deepEqual(actionsRegion.props.edges, {up: rememberRegion.props.id});

  returns.profileReturn.chose = false;
  forgetButton.props.onPress();
  await withForget.settle();
  assert.equal(forgotten, 1, 'invokes Forget in place');
  assert.deepEqual(closed, [], 'stays open in place without closing');
  assert.equal(returns.profileReturn.chose, false, 'does not mark a page choice');
  await withForget.unmount();
});

test('tvOS defers page-opening action until Modal onDismiss finishes so a subsequent Modal is never dropped by UIKit', async () => {
  const {TVProfileMenu, returns} = await loadTVProfileMenu({os: 'ios'});
  const ref = {current: null};
  const ids = tvFocusIds(authority);
  const events: string[] = [];
  const multi = nativeAccountMenu({...account, profiles: [profile, otherProfile]}, route => events.push(`open:${JSON.stringify(route)}`), true, () => true, undefined, profile.id);
  const host = await fabricHost();
  await host.render(React.createElement(TVProfileMenu, {
    snapshot: {authority, account: multi, profile: {id: 'profile', name: 'Demo', initial: 'D'}, serverName: 'Actual server'} as any,
    open: true,
    onOpenChange: (open: boolean, reason?: unknown) => events.push(`close:${open}:${String(reason)}`),
    returnFocusRef: ref,
  }));
  try {
    returns.profileReturn.chose = false;
    nodes(host.root).find(node => node.props?.testID === `${ids.profileMenu}-profile-other`).props.onPress();
    await host.settle();
    assert.equal(returns.profileReturn.chose, true);
    assert.equal(nodes(host.root).find(node => node.type === 'Modal').props.visible, false, 'Modal begins dismissing immediately');
    assert.deepEqual(events, [], 'route open waits until UIKit finishes dismissing Modal');

    nodes(host.root).find(node => node.type === 'Modal').props.onDismiss();
    await host.settle();
    assert.deepEqual(events, ['close:false:action', 'open:{"kind":"profiles","profileId":"other"}']);
  } finally {
    await host.unmount();
  }
});

test('useProfiles honors route.profileId: opens PIN directly for locked profile and auto-switches for PIN-free profile', async () => {
  const switches: Array<{familyId: string; id: string; code?: string}> = [];
  const {useProfiles} = await screenModule(new URL('../src-next/pages/shared/accounts/useProfiles.ts', import.meta.url), {
    react: {...React, default: React},
    '../../../../../../packages/client-core/src/query/profile-security-transport': {createProfileAvatarOpeningTransport: () => ({})},
    '../../../../../../packages/client-core/src/query/connection-operations.ts': {readDirectAccount: async () => ({})},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/errors': {presentError: () => ({body: 'err'})},
    '../../../../../../packages/client-core/src/profile-management': {ManagedProfilesClient: class {}, parseDirectSnapshot: (x: any) => x},
    '../../../../../../packages/client-core/src/identity-client': {IdentityClient: class {async avatars() {return [];}}},
    '../../../../../../packages/client-core/src': {HttpHostedApi: class {}},
    '../../../platform/accounts': {nativeAccounts: {}},
    '../../../platform/app-session-storage': {nativeAppSessions: {}},
    '../../../platform/native-session-lifecycle': {
      nativeSessionLifecycle: undefined,
      switchNativeProfile: async (familyId: string, id: string, code?: string) => {switches.push({familyId, id, code});},
    },
    '../../../platform/profile-recovery': {NativeProfileRecovery: class {}, temporaryRecoveryApi: () => ({})},
    '../../../platform/account-authority': {hostedUrl: ''},
    '../../../platform/profile-avatars': {pickProfilePicture: async () => undefined, profileAvatarUpload: () => ({}), profilePicturePickerAvailable: () => false, profilePictureSource: () => undefined},
    '../../../platform/server-connections': {nativeNetworkFetch: async () => ({})},
    '../../../shell/model': {sameAuthority: () => true},
    '../../../screens/settings-live/lifetime': {NativeScreenLifetime: class {current() {return true;} dispose() {}}},
    '../../../kit/navigation/back': {registerBack: () => () => {}},
    '../../../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
  });

  const makeContext = (route: any): any => ({
    account: {...account, profiles: [profile, otherProfile, kidsProfile]},
    session: () => ({sessionFamilyId: 'fam-1', accessToken: 'tok', viewer: {serverId: 'server', accountId: 'account', profileId: 'profile', authority: 'local'}}),
    authority: () => authority,
    current: () => true,
    subscribeAuthority: () => () => {},
    navigation: {getSnapshot: () => ({route, revision: 1, destination: {kind: 'home'}}), subscribe: () => () => {}},
    api: {baseUrl: 'http://server', request: async () => ({})},
    serverName: 'Actual server',
    signIn: 'local',
  });

  // Locked profile -> opens straight into PIN stage (view.profile === otherProfile), without calling switchNativeProfile yet.
  let captured: any;
  function Probe({context, route}: {context: any; route: any}) {
    captured = useProfiles({context, route, onBack: () => {}});
    return null;
  }
  const lockedRoute = {kind: 'profiles', profileId: 'other'};
  const lockedHost = await fabricHost();
  await lockedHost.render(React.createElement(Probe, {context: makeContext(lockedRoute), route: lockedRoute}));
  assert.equal(captured.profile?.id, 'other', 'PIN-protected profile opens directly to its PIN stage');
  assert.deepEqual(switches, [], 'never switches a PIN-protected profile before PIN entry');
  await lockedHost.unmount();

  // PIN-free profile -> triggers switchNativeProfile automatically once on mount.
  const unlockedRoute = {kind: 'profiles', profileId: 'kids'};
  const unlockedHost = await fabricHost();
  await unlockedHost.render(React.createElement(Probe, {context: makeContext(unlockedRoute), route: unlockedRoute}));
  assert.equal(captured.profile, undefined);
  assert.deepEqual(switches, [{familyId: 'fam-1', id: 'kids', code: undefined}]);
  await unlockedHost.unmount();
});
