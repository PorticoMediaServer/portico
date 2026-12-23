// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {screenModule} from './helpers/screen-harness.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {playbackFence, sameFence} from '../../../packages/player-core/src/index.ts';
import {sameAuthority} from '../src-next/shell/model.ts';
import {NativeWatchOutlet} from '../src-next/shell/watch-outlet.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {resolvePlayerPresentation, playerSurround, playerControlsRevealDeadline} from '../src-next/platform/layout/player-presentation.ts';
import {nativeWatchTVPresentation} from '../src-next/screens/watch/tv-presentation.ts';
import {showsOwnEnd} from '../src-next/screens/watch/post-play-gate.ts';
const authority = {serverId: 's', accountId: 'a', profileId: 'p', epoch: 'e', viewerFence: 'v'};
const fence = playbackFence({kind: 'queue', playback: {scope: {serverId: 's', accountId: 'a', profileId: 'p', controllerId: 'c', controllerEpoch: 'e', commandLaneId: 'l', authority: 'local'}, run: 1}, sessionId: 'session', itemId: 'item', sourceId: 'source', entryId: 'entry', generation: 1});
let window = {width: 890, height: 626}, safeTop = 0;
let posture: any = {status: 'unavailable', window: null, folds: []};
const {WatchHostPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchHostPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', { '../../platform/layout/full-window': {nativePlayerOpen: () => {}},
  '../../kit/theme': {useTheme: () => ({colors: {ink: '#08121b'}})},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
  '../settings-live/group-port': {groupPort: () => undefined, subscribeGroupPort: () => () => {}},
  './post-play-gate': {showsOwnEnd},
  '../../kit/focus': {useOptionalFocusRegistry: () => undefined},
  '../../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key}},
  '../../kit/useScreenReader': {useScreenReader: () => false},
  'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: safeTop, bottom: 0, left: 0, right: 0})},
  react: {...React, default: React}, 'react-native': {StatusBar: {pushStackEntry: () => ({}), popStackEntry() {}}, View: 'View', useWindowDimensions: () => window, Dimensions: {get: () => window}},
  '../../../../../packages/player-core/src': {sameFence}, '../../shell/model': {sameAuthority},
  '../../platform/layout/player-presentation': {resolvePlayerPresentation, playerSurround, playerControlsRevealDeadline, playerPostureCrossFadeMs: 250},
  '../../platform/platformPosture': {usePlatformPosture: () => posture},
  '../../pages/shared/player/WatchChromePage': {WatchChromePage: 'Chrome'}, '../../shell/watch-picture': {NativeWatchPicture: 'Picture'},
  '../../kit/player/HandheldMiniGuide': {NativeHandheldMiniGuide: 'HandheldMiniGuide'},
  './live-guide': {noLiveGuideSubscription: () => () => {}, emptyLiveGuide: (() => {const snapshot = {open: false, rows: []}; return () => snapshot;})()},
  '../../kit/overlays/TVPanelMotion': {TVPanelTransition: 'Transition', TVPanelSlide: 'Slide', TVPanelScrim: 'Scrim', useTVPanelPresence: (value: unknown) => ({value, open: value !== undefined})},
  './tv-presentation': {nativeWatchTVPresentation},
  'react-native-reanimated': {default: {View: 'AnimatedView'}, useSharedValue: (value: any) => React.useRef({value}).current, useAnimatedStyle: (run: any) => run(),
    withTiming: (value: any) => value, cancelAnimation: () => {}},
  '../../kit/useMotion': {useMotion: () => ({reduce: false, timing: () => ({duration: 0})})},
}));
// The page hands its drawing to the kit's WatchHostView; draw it here so the checks below see the host's tree.
const NativeWatchHost = (props: any) => {const tree: any = WatchHostPage(props); return typeof tree?.type === 'function' ? tree.type(tree.props) : tree;};
const {NativeWatchPicture} = await screenModule(new URL('../src-next/shell/watch-picture.tsx', import.meta.url), {
  react: {...React, default: React}, 'react-native': {View: 'View', useWindowDimensions: () => window},
  '../../../../packages/player-core/src': {sameFence}, './model': {sameAuthority},
});
const child = (tree: any, id: string): any => {
  for (const node of React.Children.toArray(tree?.props?.children) as any[]) {
    if (!React.isValidElement<any>(node)) continue;
    if (node.props.testID === id) return node;
    const rendered = typeof node.type === 'function' && !Reflect.get(node.type, 'prototype')?.isReactComponent && node.props.context ? (node.type as React.FunctionComponent<any>)(node.props) : node;
    const found = child(rendered, id);
    if (found) return found;
  }
  return undefined;
};
async function fixture(isTV = false, failed?: (...args: any[]) => unknown, postPlay?: (...args: any[]) => unknown) {
  window = {width: 890, height: 626}; posture = {status: 'unavailable', window: null, folds: []};
  let source: any = {authority, fence, retired: false, dock: {local: {fence, expanded: true, kind: 'video'}}, playback: {intent: 'playing'}, queue: {view: null}};
  const listeners = new Set<() => void>(), calls: string[] = [], reveals: number[] = [];
  let minimizes = 0;
  const controls = new NativeWatchControls(isTV);
  const outlet = new NativeWatchOutlet(() => ({authority, fence: source.fence, window}));
  const playback = {getSnapshot: () => source, subscribe: (f: () => void) => {listeners.add(f); return () => {listeners.delete(f);};}};
  const setPresentation = (context: any) => {calls.push('presentation'); controls.source(source.fence, {...context, expanded: source.dock.local?.expanded === true, paused: source.playback.intent === 'paused'});};
  const reveal = controls.revealAfterLayout.bind(controls);
  controls.revealAfterLayout = (f, deadline) => {calls.push('reveal'); reveals.push(deadline); return reveal(f, deadline);};
  const bindings = {chrome: () => ({quality: 'actual selected quality', onMinimize: () => {minimizes++;}}), panel: () => null, content: () => null, failed, postPlay};
  let tree: any;
  const current = () => authority;
  const host = createFabricHookHost(() => {tree = NativeWatchHost({authority, current, playback, outlet, runtime: {text: {}}, controls, bindings, setPresentation, isTV});});
  await host.mount();
  return {host, controls, outlet, calls, reveals, minimizes: () => minimizes, tree: () => tree,
    source: (change: any) => {source = {...source, ...change}; for (const listener of listeners) listener();},
    dispose: async () => {await host.unmount(); controls.dispose(); outlet.dispose();}};
}
test('root uses the actual canonical outlet and full measured pane across book geometry', async () => {
  const d = await fixture(); let measured: any; const measurements: ((x: number, y: number, w: number, h: number) => void)[] = [];
  const view = {measureInWindow: (callback: typeof measurements[number]) => {measurements.push(callback);}};
  const picture = () => d.tree().props.children[0];
  const measurementHost = createFabricHookHost(() => {measured = NativeWatchPicture(picture().props); measured.props.ref.current = view;});
  try {
    await act(() => {});
    assert.deepEqual(picture().props.style, {position: 'absolute', left: 0, top: 0, width: 890, height: 626});
    await measurementHost.mount(); measurements.at(-1)!(0, 0, 890, 626);
    assert.deepEqual(d.outlet.getSnapshot()?.frameInWindow, {x: 0, y: 0, width: 890, height: 626});
    const revision = d.outlet.getSnapshot()!.layoutRevision;
    posture = {status: 'available', window, folds: [{bounds: {left: 445, right: 445, top: 0, bottom: 626}, orientation: 'vertical', state: 'half-opened'}]};
    await act(() => d.host.rerender());
    await measurementHost.rerender(); measured.props.onLayout(); measurements.at(-1)!(0, 0, 445, 250.3125);
    assert.ok(d.outlet.getSnapshot()!.layoutRevision > revision);
    assert.deepEqual(d.outlet.getSnapshot()?.frameInWindow, {x: 0, y: 0, width: 445, height: 250.3125});
    assert.equal(child(d.tree(), 'watch-controls-pane').props.children.props.edgeInsets.right, 16);
    assert.equal(d.reveals.length, 1); assert.deepEqual(d.calls.slice(-2), ['presentation', 'reveal']);
  } finally {await measurementHost.unmount(); await d.dispose();}
});
test('the upright player starts under the status bar, which sits on a black band (phone-player 4; P2-74 E-mobile-14)', async () => {
  const d = await fixture();
  try {
    await act(() => {});
    window = {width: 390, height: 844}; safeTop = 59;
    await act(() => d.host.rerender());
    const pane = child(d.tree(), 'watch-controls-pane');
    assert.equal(pane.props.style.top, 59, 'the picture and its controls start under the status bar');
    assert.equal(pane.props.children.props.edgeInsets, undefined, 'so the controls need no top inset of their own');
    const band = child(d.tree(), 'watch-status-band');
    assert.deepEqual([band.props.style.top, band.props.style.height, band.props.style.backgroundColor], [0, 59, '#000']);
    safeTop = 0;
    await act(() => d.host.rerender());
    assert.equal(child(d.tree(), 'watch-controls-pane').props.style.top, 0);
    assert.equal(child(d.tree(), 'watch-status-band'), undefined, 'no band without a status bar');
  } finally {safeTop = 0; await d.dispose();}
});
test('the upright watch page is opaque under the player, so the page that started playback never shows through it (W3 F7, F8)', async () => {
  const d = await fixture();
  try {
    await act(() => {});
    window = {width: 390, height: 844};
    await act(() => d.host.rerender());
    const pane = child(d.tree(), 'watch-content-pane');
    assert.ok(pane, 'the upright player draws its page pane');
    assert.equal(pane.props.style.backgroundColor, '#08121b');
    assert.equal(pane.props.pointerEvents, 'auto', 'opaque handheld content pane blocks touch pass-through when empty (e.g. Live TV)');
  } finally {await d.dispose();}
});
test('handheld book and tabletop opaque panes block touch pass-through and error state pins controls for minimize', async () => {
  const presentations: any[] = [];
  window = {width: 890, height: 626};
  posture = {status: 'available', window, folds: [{bounds: {left: 445, right: 445, top: 0, bottom: 626}, orientation: 'vertical', state: 'half-opened'}]};
  let source: any = {authority, fence, retired: false, dock: {local: {fence, expanded: true, kind: 'live'}}, playback: {intent: 'playing', phase: 'ready'}};
  const listeners = new Set<() => void>(), navListeners = new Set<() => void>();
  let navSnapshot = {revision: 1}, chromeReads = 0;
  const controls = new NativeWatchControls(false);
  const outlet = new NativeWatchOutlet(() => ({authority, fence: source.fence, window}));
  const playback = {getSnapshot: () => source, subscribe: (f: () => void) => {listeners.add(f); return () => {listeners.delete(f);};}};
  const navigation = {getSnapshot: () => navSnapshot, subscribe: (f: () => void) => {navListeners.add(f); return () => {navListeners.delete(f);};}};
  const setPresentation = (context: any) => {presentations.push(context); controls.source(source.fence, {...context, expanded: true, paused: false});};
  const bindings = {chrome: () => {chromeReads++; return {quality: '720p', onMinimize: () => {}};}, panel: () => null, content: () => null, details: () => null, episodes: () => null, failed: () => 'failure'};
  let tree: any;
  const host = createFabricHookHost(() => {tree = NativeWatchHost({authority, current: () => authority, playback, outlet, runtime: {text: {}, navigation}, controls, bindings, setPresentation, isTV: false});});
  await host.mount();
  try {
    assert.equal(child(tree, 'watch-content-pane').props.pointerEvents, 'auto');
    assert.equal(child(tree, 'watch-details-pane').props.pointerEvents, 'auto');
    const readsBeforeNav = chromeReads;
    await act(() => {navSnapshot = {revision: 2}; for (const listener of navListeners) listener();});
    assert.ok(chromeReads > readsBeforeNav, 'navigation change refreshes chrome bindings (such as liveGuide.guideAction)');
    await act(() => {source = {...source, playback: {intent: 'playing', phase: 'error', positionSeconds: 179}}; for (const listener of listeners) listener();});
    assert.equal(presentations.at(-1)?.autoHide, false, 'handheld error state pins controls so Minimize never auto-hides');
    assert.equal(controls.getSnapshot().visible, true, 'handheld error state keeps controls visible');
  } finally {await host.unmount(); controls.dispose(); outlet.dispose();}
});
test('TV uses one logical canvas while its actual native pane remains whole and unscaled beneath Options and Info', async () => {
  const d = await fixture(true);
  try {
    await act(async () => {window = {width: 960, height: 540}; await d.host.rerender();});
    const picture = d.tree().props.children[0];
    assert.deepEqual(picture.props.style, {position: 'absolute', left: 0, top: 0, width: 960, height: 540});
    const canvas = child(d.tree(), 'watch-tv-canvas');
    assert.equal(canvas.props.style.width, 1920); assert.equal(canvas.props.style.height, 1080);
    assert.deepEqual(canvas.props.style.transform, [{scale: .5}]);
    for (const [panel, width] of [['audio', 680], ['playback-info', 960]] as const) {
      await act(() => {d.controls.open(panel, fence);});
      const drawn = child(d.tree(), 'watch-tv-canvas').props.children;
      assert.equal(child(drawn, 'watch-panel-pane').props.style.width, width);
      assert.equal(d.controls.getSnapshot().visible, false, `${panel} hides TV chrome`);
      assert.equal(child(drawn, 'watch-controls-pane').props.children.props.tvPanelRight, undefined);
      assert.equal(d.tree().props.children[0].type, picture.type);
      assert.deepEqual(d.tree().props.children[0].props.style, picture.props.style);
    }
  } finally {await d.dispose();}
});
test('panel state suppresses fold reveal, closing alone does not reveal, docked/pending output has no slot', async () => {
  const d = await fixture();
  try {
    await act(() => {});
    await act(() => {d.controls.open('audio', fence);});
    assert.equal(d.controls.getSnapshot().visible, false);
    assert.equal(child(d.tree(), 'watch-panel-pane').props.style.width, 356);
    assert.equal(d.tree().props.children[0].props.style.width, 890);
    await act(async () => {window = {width: 1000, height: 626}; await d.host.rerender();});
    assert.equal(d.reveals.length, 0);
    await act(() => {d.controls.closePanel(fence);});
    assert.equal(d.reveals.length, 0);
    await act(() => {d.source({dock: {local: {fence, expanded: false, kind: 'video'}}});});
    assert.equal(d.tree(), null); assert.equal(d.outlet.getSnapshot(), undefined);
    await act(() => {d.source({fence: undefined, dock: {}});});
    assert.equal(d.tree(), null);
  } finally {await d.dispose();}
});


test('handheld failed fence is presented only while its panel does not own the space', async () => {
  const failures: any[] = [], d = await fixture(false, (_host, failure) => {failures.push(failure); return 'failure';});
  try {
    await act(() => d.source({playback: {intent: 'playing', phase: 'error', positionSeconds: 42}, capabilities: {retry: true}}));
    assert.ok(child(d.tree(), 'watch-failed-pane'));
    assert.equal(failures.at(-1).fence, fence);
    await act(() => {d.controls.open('audio', fence);});
    assert.equal(child(d.tree(), 'watch-failed-pane'), undefined);
    await act(() => {d.controls.closePanel(fence);});
    assert.ok(child(d.tree(), 'watch-failed-pane'));
  } finally {await d.dispose();}
});


for (const scenario of [
  {name: 'portrait phone', width: 390, height: 844, folds: []},
  {name: 'portrait tablet', width: 768, height: 1024, folds: []},
  {name: 'book fold', width: 890, height: 626, folds: [{bounds: {left: 445, right: 445, top: 0, bottom: 626}, orientation: 'vertical', state: 'half-opened'}]},
  {name: 'tabletop fold', width: 626, height: 890, folds: [{bounds: {left: 0, right: 626, top: 445, bottom: 445}, orientation: 'horizontal', state: 'half-opened'}]},
] as const) test(`${scenario.name} failure is confined to the measured picture and leaves chrome mounted`, async () => {
  const d = await fixture(false, () => 'failure');
  try {
    await act(async () => {window = {width: scenario.width, height: scenario.height}; posture = {status: 'available', window, folds: scenario.folds}; await d.host.rerender();});
    await act(() => d.source({playback: {intent: 'playing', phase: 'error', positionSeconds: 42}, capabilities: {retry: true}}));
    const pane = child(d.tree(), 'watch-failed-pane'), picture = d.tree().props.children[0];
    assert.deepEqual(pane.props.style, picture.props.style);
    const chrome = child(d.tree(), 'watch-controls-pane');
    assert.ok(chrome, 'player chrome remains mounted for minimize and exit');
    chrome.props.children.props.onMinimize(fence); assert.equal(d.minimizes(), 1);
    await act(() => {d.controls.open('audio', fence);});
    assert.equal(child(d.tree(), 'watch-failed-pane'), undefined);
  } finally {await d.dispose();}
});
test('the native player draws the waiting line over its picture: Getting ready while the server converts, the connection line on a stall', async () => {
  for (const isTV of [false, true]) {
    const d = await fixture(isTV);
    try {
      await act(() => {});
      const waitingProps = () => [child(d.tree(), 'watch-waiting-pane').props.children].flat().at(-1).props;
      const waiting = () => {const {bottomInset, ...facts} = waitingProps(); return facts;};
      assert.deepEqual(waiting(), {waiting: false, preparing: false}, 'playing normally: nothing');
      await act(() => d.source({playback: {intent: 'playing', phase: 'starting', session: {converting: true}}}));
      assert.deepEqual(waiting(), {waiting: true, preparing: true}, 'a converted start says Getting ready');
      assert.equal(child(d.tree(), 'watch-controls-pane').props.children.props.waiting, true, 'chrome uses the same wait to replace its centre transport');
      await act(() => child(d.tree(), 'watch-controls-pane').props.children.props.onPictureControlsLayout(98));
      assert.equal(waitingProps().bottomInset, 98, 'the measured footer reaches the waiting column');
      const layerIds = (node: any): string[] => (React.Children.toArray(node?.props?.children) as any[]).flatMap(value => value?.props ? [value.props.testID, ...layerIds(value)] : []);
      const layers = layerIds(d.tree());
      assert.ok(layers.indexOf('watch-waiting-pane') > layers.indexOf('watch-controls-pane'), 'the controls gradient cannot dim the waiting message');
      await act(() => d.source({playback: {intent: 'playing', phase: 'ready', recovering: true, session: {converting: false}}}));
      assert.deepEqual(waiting(), {waiting: true, preparing: false}, 'a stall of a stream played as it is says the connection line');
      await act(() => d.source({playback: {intent: 'paused', phase: 'ready', recovering: true}}));
      assert.deepEqual(waiting(), {waiting: false, preparing: false}, 'a paused player waits for nothing');
      assert.equal(child(d.tree(), 'watch-controls-pane').props.children.props.waiting, false, 'the transport returns when the wait ends');
    } finally {await d.dispose();}
  }
});

test('post-play stands on the standard ambient Layer across TV and handheld hosts', async () => {
  for (const isTV of [false, true]) {
    const d = await fixture(isTV, undefined, () => 'post-play');
    try {
      await act(() => d.source({
        playback: {intent: 'paused', phase: 'ended'},
        queue: {view: {next: {available: false}, queue: {currentEntryId: 'entry'}, items: [{entryId: 'entry', itemId: 'item'}]}},
      }));
      const pane = child(d.tree(), 'watch-post-play-pane');
      assert.ok(pane, 'renders watch-post-play-pane when playback ends with nothing queued');
      assert.equal(typeof pane.type === 'function' ? pane.type.name : pane.type, 'Layer', 'wraps post-play in the standard ambient Layer (not a plain View)');
      assert.equal(pane.props.kind, undefined, 'uses default page Layer kind (StandardBackdrop)');
      assert.equal(pane.props.children, 'post-play');
    } finally {await d.dispose();}
  }
});
