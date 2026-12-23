import assert from 'node:assert/strict';
import * as layerStack from '../src-next/kit/focus/layer-stack.ts';
import * as pageModal from '../src-next/kit/focus/tv-page-modal.ts';
import test from 'node:test';
import * as model from '../src-next/shell/model';
import {hooks, screenModule, stackSlotFixture} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

for (const tv of [false, true]) test(`${tv ? 'TV' : 'touch'} shell hides its covered destination while keeping the watch outlet accessible`, async () => {
  const h = hooks(), react = {...h.react, useLayoutEffect() {}};
  const authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'fence'};
  const snapshot = {authority, destination: {kind: 'home'}, libraries: [], profile: {}, account: {actions: []}, homeVisible: true,
    contentVisible: true, mediaExpanded: false, selectionActive: false, homeObscured: false};
  const runtime = {getSnapshot: () => snapshot, subscribe: () => () => {}, home: {getSnapshot: () => ({})},
    renderWatch: () => h.react.createElement('VisibleSplitWatchPanes'), playback: {}, renderRoutes: () => h.react.createElement('Routes'), renderSelection: () => null};
  const registry = {subscribe: () => () => {}, getSnapshot: () => ({}), capture: () => undefined, hasRetainedFocus: () => false};
  const {NativeShell} = await screenModule(new URL('../src-next/shell/NativeShell.tsx', import.meta.url), {...stackSlotFixture, 
    react: {...react, default: react}, 'react-native': {View: 'View', useWindowDimensions: () => ({width: tv ? 1920 : 840, height: tv ? 1080 : 880})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: unknown) => ({value}), withTiming: (value: unknown) => value},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0})},
    '../kit/overlays': {OverlaysProvider: 'OverlaysProvider'}, '../kit/dock/PlayerMorphBridge': {PlayerMorphProvider: 'PlayerMorphProvider', useInitialPlayerPagePaint: () => undefined},
    '../kit/dock/DockClearance': {DockClearanceProvider: 'DockClearanceProvider'},
    '../kit/dock/ListeningCoverBridge': {ListeningCoverProvider: 'ListeningCoverProvider', useListeningTabBarPaint: () => ({style: {}, measure() {}})},
    '../kit/overlays/SurfacePaintHost': {SurfacePaintHost: 'SurfacePaintHost'}, '../kit/shell': {AccountMenu: 'AccountMenu'}, '../kit/artwork': {StandardBackdrop: 'AccountMenu'},
    '../kit/theme': {useTheme: () => ({isTV: tv, colors: {ink: '#071018'}, layers: {navigation: 3, sticky: 4, player: 8}})},
    '../kit/useMotion': {useMotion: () => ({transforms: false})}, '../platform/menu-key': {}, '../platform/tv-menu': {useTVMenuCapture() {}},
    '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: 'CoveredSignal', requestNativeFocus: () => false, useFocusRegistry: () => registry}, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'), './tv-focus': {tvFocusIds: () => ({rail: 'rail'}), sameDestination: (a: unknown, b: unknown) => a === b},
    './HomeScreen': {HomeScreen: 'HomeScreen'},
    '../screens/home/home-start': {homeStartModel: () => ({}), resolveTVHomeStart: () => undefined, canYieldTVHomeMenu: () => false},
    './model': model, './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './PhoneTabBar': {PhoneTabBar: 'PhoneTabBar'}, './PhoneHomeHeader': {PhoneHomeHeader: 'PhoneHomeHeader'}, './MediumRail': {MediumRail: 'MediumRail'}, './TVRail': {TVRail: 'TVRail'}, './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './UnreachableLine': {ShellUnreachableLine: () => null}, './NativePlaybackLayer': {NativePlaybackLayer: 'NativePlaybackLayer'},
  });
  const root = h.render(() => NativeShell({runtime}));
  const session = nodes(root).find(node => node.type?.name === (tv ? 'TVShell' : 'TouchShell')); assert.ok(session);
  const render = () => h.render(() => session.type({runtime, snapshot}));
  const base = (tree: unknown) => nodes(tree).find(node => node.type === 'AnimatedView' && nodes(node.props.children).some(child => child.type === 'HomeScreen'));
  for (const [routeCovered, expanded] of [[false, false], [true, false], [false, true], [true, true], [false, false]]) {
    snapshot.contentVisible = !routeCovered; snapshot.mediaExpanded = expanded;
    const tree = render(), hidden = routeCovered || expanded;
    assert.equal(base(tree).props.accessibilityElementsHidden, hidden);
    assert.equal(base(tree).props.importantForAccessibility, hidden ? 'no-hide-descendants' : 'auto');
    // Focus containment: on TV the covered page blocks D-pad focus, so focus can never escape from
    // a pushed screen into Home underneath (the Android TV show-page trap). Touch has no D-pad.
    const layer = nodes(tree).find(node => node.type === 'CoveredLayer');
    if (tv) {
      assert.ok(layer, 'the TV base page sits in a focus-containment layer');
      assert.ok(nodes(layer.props.children).some(child => child.type === 'HomeScreen'), 'the layer holds the base page');
      assert.equal(layer.props.covered, hidden, routeCovered ? 'a pushed route blocks focus into the page under it' : 'an uncovered page takes focus normally');
      // The base page never holds focus itself; every CoveredLayer is an autoFocus guide on TV (next-covered-layer.test.ts).
      assert.equal(layer.props.autoFocus, undefined, 'no per-caller option: the layer itself decides');
    } else assert.equal(layer, undefined);
    const watch = nodes(tree).find(node => (node.type === 'View' || node.type === 'CoveredSignal') && (Array.isArray(node.props.children) ? node.props.children : [node.props.children]).some((child: any) => child?.type === 'VisibleSplitWatchPanes'));
    assert.ok(watch, 'the separate watch outlet remains mounted');
    assert.notEqual(watch.props.accessibilityElementsHidden, true);
    assert.notEqual(watch.props.importantForAccessibility, 'no-hide-descendants');
    if (tv) assert.equal(watch.props.covered, false, 'no page Modal: the watch outlet takes focus normally');
  }
  if (!tv) return;
  // The refused-link page is a native Modal: the platform keeps D-pad focus out of everything under it, and the
  // shell covers its page, routes, player and watch chrome by context only while it is held, so nothing under it asks
  // for focus in its own window. No native wrapper (#628's inert-when-uncovered guides and the Android stop are gone).
  const signals = (tree: unknown) => nodes(tree).filter(node => node.type === 'CoveredSignal');
  snapshot.contentVisible = true; snapshot.mediaExpanded = true;
  let tree = render();
  assert.equal(signals(tree).length, 4, 'the page, the player, the watch chrome and the routes');
  assert.ok(signals(tree).every(node => node.props.covered === false), 'nothing held: nothing covered by it');
  assert.equal(nodes(tree).some(node => node.props?.testID === 'native-shell-playback' || node.props?.testID === 'native-shell-watch'), false, 'no native wrapper around the player');
  const playbackWrapper = () => nodes(tree).find(node => node.type === 'View' && node.props.style?.zIndex === 8);
  const playbackSignal = () => [playbackWrapper().props.children].flat()[0];
  assert.equal(playbackSignal().type, 'CoveredSignal');
  const playbackElement = playbackSignal().props.children;
  const baseCovered = () => nodes(tree).find(node => node.type === 'CoveredLayer').props.covered, before = baseCovered();
  const hold = pageModal.holdTVPageModal();
  try {
    tree = render();
    assert.ok(signals(tree).every(node => node.props.covered === true), 'held: every layer under it is covered');
    assert.equal(playbackSignal().props.children.type, playbackElement.type, 'the playback layer is the same element: nothing remounts');
    assert.equal(baseCovered(), before, 'the hold never blocks the page natively (D7): only the layer stack does');
  } finally {hold.release();}
  tree = render();
  assert.ok(signals(tree).every(node => node.props.covered === false), 'released: uncovered');
});
