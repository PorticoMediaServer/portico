// @fabric-react
import {createTVKeyAdapter, type TVKeyEvent} from '../src-next/platform/tv-key-adapter.ts';
import * as playerCore from '../../../packages/player-core/src/index.ts';
import {channelSeconds} from '../../../packages/client-core/src/playback/linear-protocol.ts';
import {channelTint, playbackIdentity} from '../../../packages/client-core/src/presentation/kit-model/index.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {playbackFence} from '../../../packages/player-core/src/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import * as tvPlayPause from '../src-next/platform/tv-play-pause.ts';
import {Platform} from 'react-native';

const gesture = () => {const value: Record<string, unknown> = {}; for (const key of ['enabled', 'runOnJS', 'activeOffsetY', 'failOffsetX', 'onEnd']) value[key] = () => value; return value;};
// The picture's focus request waits for the frame that makes it focusable natively; in this harness that frame is now.
globalThis.requestAnimationFrame ??= (run: FrameRequestCallback) => {run(0); return 0;};
globalThis.cancelAnimationFrame ??= () => {};
const focusRegistry = registryModule.createFocusRegistry();
let event: (event: {eventType: string; eventKeyAction: number}) => void;
let isTV = true;
const motion = {duration: () => 180, timing: () => ({duration: 0})};
const chromeModules = {
  '../../platform/tv-keys': {useTVKeyEvent: (handler: (event: TVKeyEvent) => void) => {const adapter = React.useMemo(() => createTVKeyAdapter(), []); event = raw => {const normalized = adapter.read(raw); if (normalized) handler(normalized);};}},
  '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
  react: {...React, default: React}, 'react-native': {View: 'View', Text: 'Text', AccessibilityInfo: {announceForAccessibility() {}}, useTVEventHandler: (handler: typeof event) => {event = handler;}},
  'react-native-reanimated': {Easing: {linear: (value: number) => value}, default: {View: 'Animated'}, cancelAnimation() {}, useAnimatedStyle: (value: () => unknown) => value(), useSharedValue: (value: unknown) => React.useRef({value}).current, withTiming: (value: unknown) => value},
  'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'GestureDetector'},
  '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds},
  './useSkipPromptMotion': {useSkipPromptMotion: (value: unknown) => ({value, interactive: !!value, bodyStyle: {}, positionStyle: {}})},
  '../../pages/touch/player/PlayerPage': {PlayerPage: 'PlayerPage'}, '../../pages/touch/player/SidewaysPlayerPage': {SidewaysPlayerPage: 'SidewaysPlayerPage'}, '../../pages/tv/player/PlayerPage': {TVPlayerPage: 'TVPlayerPage'}, '../../kit/player/TVControlLabel': {TVControlLabel: 'TVControlLabel'}, '../../pages/tv/player/GroupPillPage': {TVGroupPill: 'GroupPill'},
  './live-guide': {noLiveGuideSubscription: () => () => {}, emptyLiveGuide: (() => {const snapshot = {}; return () => snapshot;})()},
  './live-actions': {noLiveActionsSubscription: () => () => {}, emptyLiveActions: (() => {const snapshot = {}; return () => snapshot;})()},
  '../../../../../packages/client-core/src/guide/now-next': {nowNext: () => ({})},
  '../../../../../packages/client-core/src/playback-messages': {playbackUserMessage: String},
  '../../kit/live/TVMiniGuide': {NativeMiniGuide: 'MiniGuide'}, '../../kit/player/PlayerLiveActions': {PlayerLiveActions: 'LiveActions'},
  '../../kit/player/PlayerUpNext': {PlayerUpNext: 'UpNextCard'}, '../../kit/player/StillWatchingCard': {NativeStillWatchingCard: 'StillWatchingCard'}, '../../kit/artwork': {Artwork: 'Artwork'},
  'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Path: 'Path', Rect: 'Rect', Stop: 'Stop', Text: 'SvgText'},
  '../../../../../packages/player-core/src': playerCore, '../../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity, channelTint},
  '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`}, '../../../../../packages/i18n/src': {defaultI18n},
  '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'}, '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => focusRegistry}, '../../kit/Icon': {Icon: 'Icon'},
  '../../kit/theme': {nativeType: () => ({}), useTheme: () => ({isTV, colors: {}, space: {controlGap: 12}, type: {body: {}, bodyStrong: {}, caption: {}}})},
  '../../kit/useMotion': {useMotion: () => motion, useReducedMotion: () => true}, './controls': {NativeWatchControls}, './landing-store': landingStoreModule, '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
  '../../kit/useScreenReader': {useScreenReader: () => false},
  '../../platform/tv-play-pause': tvPlayPause,
};
const {NativeWatchChrome} = await loadWatchChrome(chromeModules);
const fence = playbackFence({kind: 'queue', playback: {scope: {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'}, run: 1}, sessionId: 'session', itemId: 'item', sourceId: 'version', entryId: 'entry', generation: 1});

test('TV first Select event plus its genuine picture press only reveals; second press toggles playback', async () => {
  const controls = new NativeWatchControls(true), commands: string[] = [];
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source, toggle: async () => {commands.push('toggle');}};
  let tree: any;
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, onPanel() {}, reportError(error: unknown) {throw error;}});});
  await host.mount();
  try {
    const all = descendants;
    const picture = all(tree).find(node => node.props.testID === 'watch-picture');
    event!({eventType: 'select', eventKeyAction: 1}); picture.props.onPress();
    assert.equal(controls.getSnapshot().visible, true); assert.equal(controls.getSnapshot().focus, 'toggle'); assert.deepEqual(commands, []);
    await host.flush();
    const toggle = descendants(tree).find(node => node.props.testID === 'watch-toggle');
    toggle.props.onPress(); assert.deepEqual(commands, ['toggle']);
  } finally {await host.unmount(); controls.dispose();}
});

test('on TV, focus moving between the controls keeps them up; Apple TV swipes reach no key handler', async () => {
  const controls = new NativeWatchControls(true), reveals: string[] = [];
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source, toggle: async () => {}};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  const reveal = controls.reveal.bind(controls);
  controls.reveal = (value: any, deadline?: number) => {reveals.push('reveal'); return reveal(value, deadline);};
  const host = createFabricHookHost(() => {NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, onPanel() {}, reportError(error: unknown) {throw error;}});});
  await host.mount();
  try {
    controls.key(fence); await host.flush();
    assert.equal(controls.getSnapshot().visible, true);
    const before = reveals.length;
    focusRegistry.didFocus({regionId: 'watch-controls', childId: 'back'}); await host.flush();
    focusRegistry.didFocus({regionId: 'watch-controls', childId: 'forward'}); await host.flush();
    assert.equal(reveals.length - before, 2, 'each move within the controls extends their time');
    focusRegistry.didFocus({regionId: 'watch-surface', childId: 'picture'}); await host.flush();
    focusRegistry.didFocus({regionId: 'library-grid', childId: 'x'}); await host.flush();
    assert.equal(reveals.length - before, 2, 'the picture and other pages do not');
  } finally {await host.unmount(); controls.dispose();}
});

test('N3-2: the remote Play/Pause raises hidden controls without pausing, then toggles on Apple TV only', async () => {
  const platform = Platform as {OS: string; isTV: boolean}, before = {...platform};
  for (const os of ['ios', 'android']) {
    Object.assign(platform, {OS: os, isTV: true}); tvPlayPause.resetTVPlayPauseForTest();
    const controls = new NativeWatchControls(true), commands: string[] = [];
    const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
    const playback = {getSnapshot: () => source, toggle: async () => {commands.push('toggle');}};
    controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
    const host = createFabricHookHost(() => {NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, onPanel() {}, reportError(error: unknown) {throw error;}});});
    await host.mount();
    try {
      // F-PLAYER-1: hidden controls rise on Play/Pause and the key does nothing else.
      event!({eventType: 'playPause', eventKeyAction: 0}); event!({eventType: 'playPause', eventKeyAction: 1});
      assert.equal(controls.getSnapshot().visible, true, os); assert.equal(controls.getSnapshot().focus, 'toggle'); assert.deepEqual(commands, [], os);
      await host.flush();
      event!({eventType: 'playPause', eventKeyAction: 1});
      // Android TV's media session already toggles the unconsumed media key.
      assert.deepEqual(commands, os === 'ios' ? ['toggle'] : [], os);
      assert.equal(controls.getSnapshot().visible, true);
    } finally {await host.unmount(); controls.dispose();}
  }
  Object.assign(platform, before); tvPlayPause.resetTVPlayPauseForTest();
});

test('N3-2: a PIN pad holding Play/Pause keeps the player from taking it', async () => {
  const platform = Platform as {OS: string; isTV: boolean}, before = {...platform};
  Object.assign(platform, {OS: 'ios', isTV: true}); tvPlayPause.resetTVPlayPauseForTest();
  const release = tvPlayPause.registerTVPlayPause('overlay').release;
  const controls = new NativeWatchControls(true), commands: string[] = [];
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  const host = createFabricHookHost(() => {NativeWatchChrome({source, controls, playback: {getSnapshot: () => source, toggle: async () => {commands.push('toggle');}}, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, onPanel() {}, reportError(error: unknown) {throw error;}});});
  await host.mount();
  try {
    event!({eventType: 'playPause', eventKeyAction: 1});
    assert.equal(controls.getSnapshot().visible, false); assert.deepEqual(commands, []);
  } finally {release(); await host.unmount(); controls.dispose(); Object.assign(platform, before); tvPlayPause.resetTVPlayPauseForTest();}
});

test('every genuine chrome child mounts the strict focus target hook with unique stable semantic caller IDs', async () => {
  const contexts: {current: unknown}[] = [];
  const focus = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: {...React, default: React, createContext: (current: unknown) => {const value = {current}; contexts.push(value); return value;}, useContext: (context: {current: unknown}) => context.current},
    'react-native': {findNodeHandle: () => null, TVFocusGuideView: 'Guide', View: 'View'}, '../theme': {useTheme: () => ({isTV})}, './registry': registryModule, './CoveredLayer': {useLayerCovered: () => false}, './useHostRef': hostRefModule,
  });
  const artwork = () => undefined;
  for (const {tv, compact} of [{tv: false, compact: false}, {tv: false, compact: true}, {tv: true, compact: false}]) {
    isTV = tv;
    const controls = new NativeWatchControls(tv), currentFence = {...fence, showId: 'show'};
    const source = {fence: currentFence, retired: false, dock: {local: {expanded: true}}, queue: {view: {next: {available: false}, postPlay: {}, items: [{entryId: 'one'}, {entryId: 'two'}]}}, capabilities: {play: true, pause: true, seek: true, audioTrack: true, subtitleTrack: true, previous: true, next: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
    const playback = {getSnapshot: () => source, toggle: async () => {}, skip: async () => {}, previous: async () => {}, next: async () => {}};
    controls.source(currentFence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false}); controls.reveal(currentFence);
    let tree: any;
    const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact, skipBackSeconds: 10, skipForwardSeconds: 30,
      artwork, onMinimize() {}, onPictureInPicture() {}, onCast() {}, onFullWindow() {}, reportError: assert.fail});});
    await host.mount();
    try {
      const page = descendants(tree).find(node => node.type === 'TVPlayerPage');
      const region = descendants(tree).find(node => node.type === 'FocusRegion' && node.props.id === 'watch-controls');
      assert.equal(page?.props.focus.controls.id ?? region?.props.id, 'watch-controls');
      // #605: every layout's timeline (TV, tablet, phone) gets the scrub picture's artwork resolver.
      assert.deepEqual(descendants(tree).filter(node => node.type === 'Timeline').map(node => node.props.artwork), [artwork], `artwork reaches the ${tv ? 'TV' : compact ? 'phone' : 'tablet'} timeline`);
      const controls = page?.props;
      const targets = descendants(controls ? [controls.tools, controls.scrubber, controls.leading, controls.transport, controls.trailing] : region).filter(node => node.type === 'Button' || node.type === 'Focusable');
      const ids = targets.map(node => node.props.focusId);
      assert.equal(new Set(ids).size, targets.length); assert.ok(ids.every(id => typeof id === 'string' && id.startsWith('watch-')));
      assert.ok(ids.includes('watch-skip-back')); assert.ok(ids.includes('watch-skip-forward')); assert.ok(ids.includes('watch-option-quality'));
      const registry = registryModule.createFocusRegistry(); registry.configure({id: 'watch-controls', orientation: 'horizontal', entry: 'watch-toggle'});
      contexts[0]!.current = registry; contexts[1]!.current = 'watch-controls';
      for (const target of targets) {
        let binding: any;
        const mounted = createFabricHookHost(() => {binding = focus.useFocusTarget({focusId: target.props.focusId, testID: target.props.testID, disabled: target.props.disabled});});
        await mounted.mount(); try {assert.equal(binding.testID, target.props.testID);} finally {await mounted.unmount();}
      }
    } finally {await host.unmount(); controls.dispose();}
  }
  isTV = true;
});

const descendants = (node: any): any[] => {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement(node)) return [];
  const props = (node as any).props;
  const content = node.type === 'PlayerPage' || node.type === 'TVPlayerPage' || node.type === 'SidewaysPlayerPage'
    ? [props.picture, props.tools, props.scrubber, props.transport, props.prompts, props.card, props.leading, props.trailing, props.timeAction, props.identity?.accessory]
    : props.children;
  return [node, ...descendants(content)];
};

for (const kind of ['skip', 'undo', 'up-next']) for (const visible of [false, true]) test(`a ${kind} arrival with controls ${visible ? 'up preserves Quality' : 'hidden owns focus and Back stays in playback'}`, async () => {
  isTV = true;
  const entry = kind === 'skip' ? 'watch-skip-action' : kind === 'undo' ? 'watch-skip-undo' : 'watch-up-next-play';
  const controls = new NativeWatchControls(true), requested: string[] = [];
  const source: any = {fence, retired: false, dock: {local: {expanded: true}}, queue: kind === 'up-next' ? {view: {items: [{entryId: 'next', title: 'Next episode'}], next: {entryId: 'next', available: true}, postPlay: {autoplay: false}}} : {},
    capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 1, duration: 100}};
  const policy = new playerCore.PlaybackPolicy();let nowMs = 0;
  policy.begin(fence, [{id: 'intro', automaticSafe: true, kind: kind === 'up-next' ? 'credits' : 'intro', startSeconds: kind === 'up-next' ? 70 : 10, endSeconds: kind === 'up-next' ? 99 : 30}], 100);
  const updatePolicy = () => {source.policy = policy.update({fence, nowMs: ++nowMs, positionSeconds: source.playback.positionSeconds, durationSeconds: 100, rate: 1, playing: true, expanded: true, ended: false, kind: 'episode',
    modes: {intro: kind === 'undo' ? 'auto' : 'ask', recap: 'ask', credits: 'ask'}, postPlay: kind === 'up-next'
      ? {nextEntryId: 'next', available: true, reason: 'ready', countdownSeconds: 10, autoplay: false, passoutCheckDue: false, automaticAdvances: 0, startDuringCredits: false} : null})!.view;};
  updatePolicy();
  const playback = {getSnapshot: () => source, seek: async () => {}, policyDismiss: () => {const dismissed = policy.dismiss(fence);updatePolicy();return dismissed;}};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  if (visible) controls.reveal(fence);
  const release = focusRegistry.mountRegion('watch-skip', {});
  focusRegistry.configure({id: 'watch-skip', entry, orientation: 'horizontal'});
  focusRegistry.attach({regionId: 'watch-skip', childId: entry}, {requestTVFocus: () => {
    requested.push('skip'); focusRegistry.didFocus({regionId: 'watch-skip', childId: entry});
  }});
  let tree: any;
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    focusRegistry.didFocus({regionId: visible ? 'watch-controls' : 'watch-surface', childId: visible ? 'watch-option-quality' : 'watch-picture'});
    source.playback.positionSeconds = kind === 'up-next' ? 80 : 17; updatePolicy();await host.rerender(); for (let pass = 0; pass < 6 && await host.flush(); pass++) {}
    const prompt = descendants(tree).find(node => node.props.testID === entry || kind === 'up-next' && node.type === 'UpNextCard');
    assert.ok(prompt); if (kind !== 'up-next') assert.equal(prompt.props.preferredFocus, false);
    if (visible) {
      assert.deepEqual(requested, []); assert.equal(focusRegistry.capture()?.childId, 'watch-option-quality');
      const page = descendants(tree).find(node => node.type === 'TVPlayerPage');
      assert.equal(page.props.focus.transport.edges.right, 'watch-skip');
    } else {
      assert.ok(requested.length > 0); assert.equal(controls.getSnapshot().visible, false);
      event!({eventType: 'select', eventKeyAction: 1}); assert.equal(controls.getSnapshot().visible, false);
      assert.equal(controls.back(fence), 'controls'); await host.flush();
      assert.equal(controls.getSnapshot().visible, false);
      assert.equal(descendants(tree).some(node => node.props.testID === entry || kind === 'up-next' && node.type === 'UpNextCard'), false);
      assert.equal(controls.back(fence), 'player');
      source.playback.positionSeconds += 1; updatePolicy();await host.rerender();
      assert.equal(descendants(tree).some(node => node.props.testID === entry || kind === 'up-next' && node.type === 'UpNextCard'), false);
    }
  } finally {await host.unmount(); focusRegistry.attach({regionId: 'watch-skip', childId: entry}, null); release(); controls.dispose();}
});

test('seek preview keeps transport native targets mounted for a guide-based Down return', async () => {
  isTV = true;
  const controls = new NativeWatchControls(true);
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'paused', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false}); controls.reveal(fence);
  focusRegistry.didFocus({regionId: 'watch-seek-region', childId: 'watch-seek'});
  let tree: any;
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    const find = (id: string) => descendants(tree).find(node => node.props.id === id);
    const timeline = descendants(tree).find(node => node.type === 'Timeline' && node.props.tv && node.props.enabled);
    timeline.props.onPreview(25); await host.flush();
    const page = () => descendants(tree).find(node => node.type === 'TVPlayerPage').props;
    assert.equal(page().scrubbing, true);
    assert.ok(descendants(page().trailing).some(node => node.props.focusId === 'watch-option-quality'));
    assert.equal(find('watch-seek-region').props.edges.down, 'watch-transport');
    assert.equal(page().focus.transport.edges.up, 'watch-seek-region');
    assert.equal(find('watch-group').props.edges.down, 'watch-seek-region');
    assert.equal(timeline.props.nextFocusUp, undefined);
    assert.equal(timeline.props.onExitPreview, undefined, 'no delayed JS focus mover');
    focusRegistry.didFocus({regionId: 'watch-transport', childId: 'watch-option-quality'}); await host.flush();
    assert.equal(page().scrubbing, false);
    assert.equal(focusRegistry.capture()?.childId, 'watch-option-quality');
  } finally {await host.unmount(); controls.dispose();}
});

test('phone-player 1b: the sideways phone is the frame\'s sideways form; while you drag, its pills step aside in place, and come back when you let go', async () => {
  const previousTV = isTV; isTV = false;
  const artwork = () => undefined;
  const controls = new NativeWatchControls(false), currentFence = {...fence, showId: 'show'};
  const source = {fence: currentFence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true, subtitleTrack: true}, playback: {intent: 'paused', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source};
  controls.source(currentFence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false}); controls.reveal(currentFence);
  let tree: any;
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 844, height: 390, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, artwork, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    assert.equal(descendants(tree).find(node => node.type === 'Timeline' && !node.props.tv).props.artwork, artwork, 'the scrub picture still reaches the timeline (#605)');
    // The pills are the frame's sideways form now: the page passes `scrubbing`, and the frame keeps their row in place, hidden.
    const page = () => descendants(tree).find(node => node.type === 'SidewaysPlayerPage');
    assert.equal(page().props.scrubbing, false);
    assert.deepEqual(page().props.leading, {id: 'episodes', icon: 'i-stack', name: defaultI18n.t('title.episodes'), value: undefined, open: false});
    assert.deepEqual(page().props.pills.map((pill: any) => pill.id), ['subtitles', 'quality']);
    const timeline = descendants(tree).find(node => node.type === 'Timeline' && !node.props.tv);
    timeline.props.onPreview(25); await host.flush();
    assert.equal(page().props.scrubbing, true, 'hidden while dragging');
    timeline.props.onPreview(undefined); await host.flush();
    assert.equal(page().props.scrubbing, false, 'back when you let go');
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

/** Authored UNRUN source: actual chrome/controller with controlled paint driver,
 * not a native timing or first-frame admission check. */
test('a slow first frame never bypasses ordinary timer and toggle hiding after the entrance', async t => {
  const previousTV = isTV; isTV = false;
  let now = 10000, nextTimer = 0; const timers = new Map<number, {callback: () => void; at: number}>();
  t.mock.method(Date, 'now', () => now);
  const controls = new NativeWatchControls(false, {now: () => now,
    set: (callback, delay) => {const id = ++nextTimer; timers.set(id, {callback, at: now + delay}); return id;},
    clear: handle => {timers.delete(handle as number);}});
  const paint = {key: {}, fence, title: {value: 0}, page: {value: 1}, controls: {value: 1}, landed: true, entering: false, controlsAdmitted: true};
  const {NativeWatchChrome: Chrome} = await loadWatchChrome({
    ...chromeModules, '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => paint, usePublishedPlayerMorph: () => undefined},
    'react-native-reanimated': {...chromeModules['react-native-reanimated'], useAnimatedStyle: (read: () => any) => new Proxy({}, {get: (_target, key) => read()[key]})},
  });
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source, toggle: async () => {}};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  let tree: any;
  const host = createFabricHookHost(() => {tree = Chrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 390, height: 844, compact: true, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  const all = descendants;
  try {
    await host.mount(); await host.flush(); now += 5000;
    for (const [id, timer] of [...timers]) if (timer.at <= now) {timers.delete(id); timer.callback();}
    await host.flush();
    assert.equal(controls.getSnapshot().visible, false);
    const page = () => all(tree).find(node => node.type === 'PlayerPage');
    assert.equal(page().props.chromeVisible, false);
    assert.equal(paint.controls.value, 1, 'the initial presentation is still present and its entrance is already complete');
    controls.reveal(fence); await host.flush(); controls.toggleVisibility(fence); await host.flush();
    assert.equal(page().props.chromeVisible, false);
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

// Over the shared PlaybackPolicy: the policy owns Undo's six-second window;
// with a screen reader the note stays, announced, and later returns to the segment start.
for (const screenReader of [false, true]) test(`auto-skip Undo ${screenReader ? 'persists and announces for AT' : 'follows the policy\'s six-second window'}`, async () => {
  const previousTV = isTV; isTV = false;
  const spoken: string[] = [], seeks: unknown[] = [], undos: unknown[] = [];
  const {NativeWatchChrome: Chrome} = await loadWatchChrome({
    ...chromeModules,
    '../../kit/useScreenReader': {useScreenReader: () => screenReader},
    'react-native': {...chromeModules['react-native'], AccessibilityInfo: {announceForAccessibility: (text: string) => spoken.push(text)}},
  });
  const controls = new NativeWatchControls(false);
  const marker = {id: 'intro', kind: 'intro', startSeconds: 10, endSeconds: 20, automaticSafe: true};
  const source: any = {fence, retired: false, dock: {local: {expanded: true}}, queue: {},
    policy: {prompt: null, undo: {marker, remainingSeconds: 6}, markers: [marker], finished: false, replay: false, attention: null},
    capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 20, duration: 100}};
  const playback = {getSnapshot: () => source, seek: async (expected: unknown, seconds: number) => {seeks.push([expected, seconds]);},
    policyUndo: async (expected: unknown) => {undos.push(expected);}};
  controls.source(fence, {expanded: true, autoHide: false, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: screenReader});
  let tree: any;
  const host = createFabricHookHost(() => {tree = Chrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 390, height: 844, compact: true,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    await host.flush();
    assert.deepEqual(spoken, [`${defaultI18n.t('player.skipped', {kind: 'intro'})}, ${defaultI18n.t('action.undo')}`]);
    const undo = () => descendants(tree).find(node => node.props.testID === 'watch-skip-undo');
    assert.ok(undo());
    // The policy's window closes.
    source.policy = {...source.policy, undo: null}; await host.rerender(); await host.flush();
    if (screenReader) {
      assert.ok(undo(), 'the note stays for a screen reader');
      const notice = descendants(tree).find(node => node.props.accessibilityActions?.some((action: any) => action.name === 'dismiss'));
      notice.props.onAccessibilityAction({nativeEvent: {actionName: 'activate'}}); await host.flush();
      assert.deepEqual(undos, [], 'the expired policy Undo is not called');
      assert.deepEqual(seeks, [[fence, 10]], 'Undo keeps the playback fence and returns to where the segment began');
      assert.equal(undo(), undefined);
    } else {
      assert.equal(undo(), undefined);
      assert.deepEqual(seeks, []);
    }
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

test('auto-skip Undo inside the policy window uses the policy, with or without a screen reader', async () => {
  const previousTV = isTV; isTV = false;
  const seeks: unknown[] = [], undos: unknown[] = [];
  const {NativeWatchChrome: Chrome} = await loadWatchChrome({
    ...chromeModules, '../../kit/useScreenReader': {useScreenReader: () => true},
    'react-native': {...chromeModules['react-native'], AccessibilityInfo: {announceForAccessibility: () => {}}},
  });
  const controls = new NativeWatchControls(false);
  const marker = {id: 'intro', kind: 'intro', startSeconds: 10, endSeconds: 20, automaticSafe: true};
  const source: any = {fence, retired: false, dock: {local: {expanded: true}}, queue: {},
    policy: {prompt: null, undo: {marker, remainingSeconds: 4}, markers: [marker], finished: false, replay: false, attention: null},
    capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 21, duration: 100}};
  const playback = {getSnapshot: () => source, seek: async (_expected: unknown, seconds: number) => {seeks.push(seconds);}, policyUndo: async (expected: unknown) => {undos.push(expected);}};
  controls.source(fence, {expanded: true, autoHide: false, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: true});
  let tree: any;
  const host = createFabricHookHost(() => {tree = Chrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 390, height: 844, compact: true,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    await host.flush();
    descendants(tree).find(node => node.props.testID === 'watch-skip-undo').props.onPress(); await host.flush();
    assert.deepEqual(undos, [fence]); assert.deepEqual(seeks, []);
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

test('a phone wait replaces the centre transport while leaving the edge controls available', async () => {
  const previousTV = isTV; isTV = false;
  const controls = new NativeWatchControls(false);
  const source: any = {fence, retired: false, dock: {local: {expanded: true}}, queue: {},
    capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 0, duration: 60}};
  const playback = {getSnapshot: () => source};
  controls.source(fence, {expanded: true, autoHide: false, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false}); controls.reveal(fence);
  let waiting = true, tree: any; const measured: number[] = [];
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, waiting, onPictureControlsLayout: (height: number) => measured.push(height), text: {t: defaultI18n.t}, quality: 'Original',
    width: 390, height: 219.375, compact: true, skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    const byId = (id: string) => descendants(tree).find(node => node.props.testID === id);
    for (const id of ['watch-toggle', 'watch-skip-back', 'watch-skip-forward']) assert.equal(byId(id), undefined, id);
    const page = descendants(tree).find(node => node.type === 'PlayerPage');
    assert.equal(typeof page.props.onMinimize, 'function');
    assert.equal(typeof page.props.onQuality, 'function');
    assert.ok(byId('watch-options'));
    assert.ok(descendants(tree).some(node => node.type === 'Timeline'), 'progress remains');
    page.props.onControlsLayout(46);
    page.props.onControlsLayout(90);
    assert.deepEqual(measured, [46, 90], 'the waiting column clears the actual footer, including a taller text layout');
    waiting = false; await host.rerender();
    for (const id of ['watch-toggle', 'watch-skip-back', 'watch-skip-forward']) assert.ok(byId(id), id);
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

test('TV: the remote\'s channel keys step a live channel as the on-screen channel buttons do; other playback ignores them', async () => {
  const channel = playbackFence({kind: 'channel', playback: {scope: {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'}, run: 1},
    sessionId: 'session', channelKind: 'live-source', sourceId: 'source', channelId: 'channel', channelGeneration: 'g', generation: 1});
  for (const live of [true, false]) {
    const current = live ? channel : fence, controls = new NativeWatchControls(true), tunes: unknown[] = [];
    const row = {kind: 'live', id: 'channel', sourceId: 'source', number: '2', name: 'Harbour Light', tuneAvailable: true, recordAvailable: false, mark: {text: 'HL', seed: 'channel'}, group: '', favorite: false, guide: 'full'};
    const previous = {channel: {...row, id: 'one', number: '1'}, step: -1, programmes: []}, next = {channel: {...row, id: 'three', number: '3'}, step: 1, programmes: []};
    const guideState = {fence: current, phase: 'ready', open: false, busy: false, rows: [previous, {channel: row, step: 0, programmes: []}, next], previous, next, timezone: 'UTC'};
    const liveGuide = {subscribe: () => () => {}, getSnapshot: () => guideState, restoreProof: () => () => true, tune: async (target: unknown) => {tunes.push(target);}, close() {}, fullGuide() {}};
    const source = {fence: current, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true},
      playback: {intent: 'playing', positionSeconds: 30, duration: 60, ...(live ? {linear: {name: row.name, media: {liveEdgeUs: '60000000'}, programme: {title: 'A Window onto Quiet Worlds', startMs: 0, endMs: 3600000}}} : {})}};
    controls.source(current, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
    const host = createFabricHookHost(() => {NativeWatchChrome({source, controls, playback: {getSnapshot: () => source}, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, liveGuide, reportError(error: unknown) {throw error;}});});
    await host.mount();
    try {
      event!({eventType: 'channelUp', eventKeyAction: 0}); event!({eventType: 'channelUp', eventKeyAction: 1});
      event!({eventType: 'channelDown', eventKeyAction: 0}); event!({eventType: 'channelDown', eventKeyAction: 1});
      assert.deepEqual(tunes, live ? [next, previous] : [], live ? 'up is the next channel, down the previous, with the controls hidden' : 'not a live channel');
    } finally {await host.unmount(); controls.dispose();}
  }
});

test('Wave 4 Android P1-3: TV chrome disables watch-surface guide while visible, clamps watch-seek-region with single-child order, and reclaims lost focus onto Play/Pause', async () => {
  const previousTV = isTV; isTV = true;
  const controls = new NativeWatchControls(true);
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'paused', positionSeconds: 45, duration: 200}};
  const playback = {getSnapshot: () => source};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: true, scrubbing: false, focusHeld: false});
  controls.reveal(fence);
  let tree: any;
  const toggleFocusRequests: number[] = [];
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    const findRegion = (id: string) => descendants(tree).find(node => node.props?.id === id);
    const seekRegion = findRegion('watch-seek-region');
    assert.deepEqual(seekRegion.props.order, ['watch-seek'], 'single-child order enables Android TV left/right/up self-clamping on the scrubber');
    const surfaceRegion = findRegion('watch-surface');
    assert.equal(surfaceRegion.props.enabled, false, 'watch-surface FocusRegion must be disabled while TV controls are visible');
    const toggleNode = descendants(tree).find(node => node.props?.testID === 'watch-toggle');
    const toggleRef = toggleNode.ref ?? toggleNode.props?.ref;
    if (typeof toggleRef === 'function') toggleRef({requestTVFocus: () => toggleFocusRequests.push(1)});
    else if (toggleRef && typeof toggleRef === 'object') toggleRef.current = {requestTVFocus: () => toggleFocusRequests.push(1)};

    // If focus slips onto watch-surface while TV chrome is visible, chrome immediately reclaims focus onto watch-toggle.
    focusRegistry.didFocus({regionId: 'watch-surface', childId: 'watch-picture'});
    await host.flush();
    assert.ok(toggleFocusRequests.length >= 1, 'watch-surface focus while chrome is visible is reclaimed onto watch-toggle');

    // If focus is lost completely and user presses UP/DOWN while chrome is visible, focus is reclaimed onto watch-toggle.
    const beforeKey = toggleFocusRequests.length;
    focusRegistry.didBlur({regionId: 'watch-surface', childId: 'watch-picture'});
    await host.flush();
    event!({eventType: 'up', eventKeyAction: 0});
    assert.ok(toggleFocusRequests.length > beforeKey, 'D-pad key with lost focus while chrome is visible reclaims focus onto watch-toggle');
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

test('TV seek bar focus extends the auto-hide idle window beyond 4s so Left/Right seeks do not race auto-hide', async t => {
  const previousTV = isTV; isTV = true;
  let now = 10_000, timerId = 0;
  const pending = new Map<number, {callback: () => void; at: number}>();
  const manualClock = {
    now: () => now,
    set: (callback: () => void, delay: number) => {const key = ++timerId; pending.set(key, {callback, at: now + delay}); return key;},
    clear: (key: unknown) => {pending.delete(key as number);},
  };
  const advance = (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
    for (const [key, job] of [...pending]) if (job.at <= now && pending.delete(key)) job.callback();
  };
  t.mock.timers.enable({apis: ['Date'], now});
  const controls = new NativeWatchControls(true, manualClock);
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 45, duration: 200}};
  const playback = {getSnapshot: () => source};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.reveal(fence);
  const host = createFabricHookHost(() => {NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, reportError: assert.fail});});
  await host.mount();
  try {
    focusRegistry.didFocus({regionId: 'watch-seek-region', childId: 'watch-seek'});
    await host.flush();
    // 4.5s after focusing the seek bar, controls remain visible instead of auto-hiding at 4s.
    advance(4500);
    await host.flush();
    assert.equal(controls.getSnapshot().visible, true, 'seek bar focus keeps controls awake past the 4s transport idle window');

    // Pressing Right refreshes the extended seek idle window.
    event!({eventType: 'right', eventKeyAction: 0});
    event!({eventType: 'right', eventKeyAction: 1});
    advance(4500);
    await host.flush();
    assert.equal(controls.getSnapshot().visible, true, 'directional press on the seek bar refreshes the extended idle window');

    // Leaving the seek bar idle past the full 8s window still auto-hides cleanly.
    advance(3600);
    await host.flush();
    assert.equal(controls.getSnapshot().visible, false, 'controls still auto-hide after extended seek idle window elapses');
  } finally {await host.unmount(); controls.dispose(); isTV = previousTV;}
});

test('TV loss notice shows once per playback session and does not reappear after Playback options closes', async t => {
  const previousTV = isTV; isTV = true;
  t.mock.timers.enable({apis: ['Date'], now: 50_000});
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const captured = new Map<number, () => void>();
  let nextCapturedId = 1_000_000;
  (globalThis as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === 'number' && ms >= 1000) {
      const id = ++nextCapturedId;
      captured.set(id, fn);
      return id;
    }
    return realSetTimeout(fn, ms, ...rest);
  };
  (globalThis as any).clearTimeout = (id: unknown) => {
    if (typeof id === 'number' && captured.delete(id)) return;
    realClearTimeout(id as ReturnType<typeof setTimeout>);
  };
  const controls = new NativeWatchControls(true);
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 45, duration: 200}};
  const playback = {getSnapshot: () => source};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  const noticeValue = {message: 'HDR isn’t available on this screen. Playing SDR.', lead: 'HDR isn’t available on this screen.', detail: 'Playing SDR.', icon: 'picture' as const};
  let notice = {key: JSON.stringify(fence), value: noticeValue, shownAt: 0};
  let tree: any;
  const host = createFabricHookHost(() => {tree = NativeWatchChrome({source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original', width: 1920, height: 1080, compact: false,
    skipBackSeconds: 10, skipForwardSeconds: 30, onMinimize() {}, notice, reportError: assert.fail});});
  await host.mount();
  try {
    const findLossNotice = () => descendants(tree).find(node => typeof node.type === 'function' && node.type.name === 'LossNotice');
    assert.ok(findLossNotice(), 'loss notice shows initially for the playback session');

    await act(() => {
      t.mock.timers.tick(6000);
      for (const [id, fn] of [...captured]) {captured.delete(id); fn();}
    });
    await host.flush();
    assert.equal(findLossNotice(), undefined, 'loss notice expires after 6 seconds');

    // Opening and closing Playback options must not replay the already-expired session notice.
    await act(() => {controls.open('options', fence);});
    await host.flush();
    assert.equal(findLossNotice(), undefined);
    await act(() => {controls.closePanel(fence);});
    await host.flush();
    assert.equal(findLossNotice(), undefined, 'closing Playback options never replays the expired loss notice');

    // A new playback fence gets its own one-time loss notice.
    const nextFence = {...fence, generation: fence.generation + 1};
    notice = {key: JSON.stringify(nextFence), value: noticeValue, shownAt: 0};
    await host.rerender();
    assert.equal(findLossNotice()?.props?.notice?.key, JSON.stringify(nextFence), 'a new playback session shows its own loss notice once');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    await host.unmount(); controls.dispose(); isTV = previousTV;
  }
});
