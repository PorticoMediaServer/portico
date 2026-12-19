import test from 'node:test';
import assert from 'node:assert/strict';
import type {DirectSnapshot} from '../../../packages/client-core/src/profile-management';
import {nativeAccountMenu, nativeAccountOpenTransition, nativeMenuRouteAvailable} from '../src-next/shell/account';
import {nativeShellRoutes} from '../src-next/shell/route-registry';

const profile = {id: 'profile', name: 'Demo', primary: true, position: 0, art: 'blue' as const, accessMarker: 'a', pinRequired: false};
const account: DirectSnapshot = {authority: 'local', serverId: 'server', account: {id: 'account', username: 'demo', primaryProfileId: profile.id,
  role: 'owner', disabled: false, allowedLibraries: []}, profiles: [profile], canManage: true,
  capabilities: {manageAccount: true, managePeople: true, manageServer: true, manageSignIn: true}};
const factory = () => ({render: () => null});

test('the account menu offers only destinations whose screen is registered', () => {
  const releases = [
    nativeShellRoutes.registerRoute('profiles', factory),
    nativeShellRoutes.registerRoute('servers', factory),
    nativeShellRoutes.registerRoute('together', factory),
    nativeShellRoutes.registerDestination('settings', factory),
  ];
  try {
    assert.equal(nativeMenuRouteAvailable({kind: 'notifications'}), false);
    assert.equal(nativeMenuRouteAvailable({kind: 'shell', destination: {kind: 'settings'}}), true);
    assert.deepEqual(nativeAccountMenu(account, () => {}, false, nativeMenuRouteAvailable).actions.map(action => action.id),
      ['profiles', 'servers', 'together', 'settings'], 'no action opens an unregistered Notifications page');
    assert.equal(nativeAccountMenu(account, () => {}, false, nativeMenuRouteAvailable).serverAction, undefined, 'the Dashboard card waits for its route');

    const offNotifications = nativeShellRoutes.registerRoute('notifications', factory);
    const offDashboard = nativeShellRoutes.registerRoute('server-dashboard', factory);
    try {
      assert.deepEqual(nativeAccountMenu(account, () => {}, false, nativeMenuRouteAvailable).actions.map(action => action.id),
        ['profiles', 'servers', 'notifications', 'together', 'settings']);
      assert.equal(nativeAccountMenu(account, () => {}, false, nativeMenuRouteAvailable).serverAction?.id, 'server');
      assert.deepEqual(nativeAccountMenu({...account, account: {...account.account, role: 'member'}}, () => {}, false, nativeMenuRouteAvailable).actions.map(action => action.id),
        ['profiles', 'servers', 'notifications', 'together', 'settings']);
    } finally {offNotifications(); offDashboard();}
  } finally {for (const release of releases) release();}
});

test('TV Server settings has its own registered route and preserves the phone Dashboard', () => {
  const opened: unknown[] = [];
  const offDashboard = nativeShellRoutes.registerRoute('server-dashboard', factory);
  try {
    assert.equal(nativeAccountMenu(account, route => opened.push(route), true, nativeMenuRouteAvailable).serverAction, undefined);
    const offSettings = nativeShellRoutes.registerRoute('server-settings', factory);
    try {
      nativeAccountMenu(account, route => opened.push(route), true, nativeMenuRouteAvailable).serverAction!.onPress();
      nativeAccountMenu(account, route => opened.push(route), false, nativeMenuRouteAvailable).serverAction!.onPress();
      assert.deepEqual(opened, [{kind: 'server-settings'}, {kind: 'server-dashboard'}]);
      assert.equal(nativeAccountMenu({...account, account: {...account.account, role: 'member'}}, () => {}, true, nativeMenuRouteAvailable).serverAction, undefined);
    } finally {offSettings();}
  } finally {offDashboard();}
});

// W-9 (the audiobook player over Switch profile): an account destination opened while the TV music or
// audiobook player is expanded folds it away first, so the page opens on top and holds focus.
test('W-9: an account destination folds an expanded TV music or audiobook player away first, never video', () => {
  const fence = {sessionId: 'session'} as never;
  const dock = {collapse: (value: unknown) => ({kind: 'collapse', fence: value}), close: () => assert.fail('never closes')} as never;
  const snapshot = (kind: string, expanded = true) => ({fence, dock: {local: {kind, expanded}}}) as never;
  for (const kind of ['music', 'audiobook']) assert.deepEqual(nativeAccountOpenTransition(dock, snapshot(kind), true), {kind: 'collapse', fence}, kind);
  for (const kind of ['video', 'live']) assert.equal(nativeAccountOpenTransition(dock, snapshot(kind), true), undefined, `${kind} keeps its own Back`);
  assert.equal(nativeAccountOpenTransition(dock, snapshot('audiobook', false), true), undefined, 'a docked player stays docked');
  assert.equal(nativeAccountOpenTransition(dock, snapshot('audiobook'), false), undefined, 'phones keep their own dock');
  assert.equal(nativeAccountOpenTransition(dock, {fence: undefined, dock: {local: {kind: 'music', expanded: true}}} as never, true), undefined);
});

test('Forget remembered profile is the last avatar-menu action, offered only when this device remembers the open profile', () => {
  const forgotten: string[] = [];
  const forget = () => {forgotten.push('forget');};
  for (const tv of [false, true]) {
    const plain = nativeAccountMenu(account, () => {}, tv, () => true);
    assert.ok(!plain.actions.some(action => action.id === 'forget-remembered'), `not offered when nothing is remembered (${tv ? 'TV' : 'phone and tablet'})`);
    const remembered = nativeAccountMenu(account, () => {}, tv, () => true, forget);
    assert.deepEqual(remembered.actions.slice(0, -1).map(action => action.id), plain.actions.map(action => action.id), 'the other actions are untouched');
    const action = remembered.actions.at(-1)!;
    assert.equal(action.id, 'forget-remembered');
    assert.equal(action.label, 'Forget remembered profile');
    assert.equal(action.icon, 'i-x', 'the mock-up draws the cross');
    assert.equal(action.onPress, forget, 'it presses the device\'s own Forget');
  }
  assert.deepEqual(forgotten, []);
  // It is not a route, so a screen that is not registered never hides it.
  assert.deepEqual(nativeAccountMenu(account, () => {}, false, () => false, forget).actions.map(action => action.id), ['forget-remembered']);
});

test('BUG-002: non-primary Kids profile on an Owner account hides Server Dashboard on touch and Server settings on TV', () => {
  const kids = {id: 'kids', name: 'Kids', primary: false, position: 1, art: 'mint' as const, accessMarker: 'b', pinRequired: false};
  const ownerPrimary = {...account, profiles: [profile, kids]};
  const ownerKids: DirectSnapshot = {
    ...ownerPrimary,
    canManage: false,
    capabilities: {manageAccount: false, managePeople: false, manageServer: false, manageSignIn: false},
  };
  for (const tv of [false, true]) {
    const primaryMenu = nativeAccountMenu(ownerPrimary, () => {}, tv, () => true, undefined, profile.id);
    assert.equal(primaryMenu.viewerRole, 'owner');
    assert.equal(primaryMenu.serverAction?.id, 'server');

    const kidsMenu = nativeAccountMenu(ownerKids, () => {}, tv, () => true, undefined, kids.id);
    assert.equal(kidsMenu.viewerRole, 'member');
    assert.equal(kidsMenu.serverAction, undefined);

    // Even if snapshot flags were stale, passing a non-primary currentProfileId hides serverAction.
    const staleKidsMenu = nativeAccountMenu(ownerPrimary, () => {}, tv, () => true, undefined, kids.id);
    assert.equal(staleKidsMenu.viewerRole, 'member');
    assert.equal(staleKidsMenu.serverAction, undefined);
  }
});
