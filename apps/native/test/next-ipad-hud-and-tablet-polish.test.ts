import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {hooks, screenModule} from './helpers/screen-harness.mjs';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';
import {playbackFence, sameFence} from '../../../packages/player-core/src/identity.ts';
import {followedByScene} from '../../../packages/player-core/src/segment-skip.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import {nativeWatchTracks} from '../src-next/screens/watch/track-identity.ts';
import {nativeWatchPanelRows} from '../src-next/screens/watch/panel-model.ts';
import {nativeWatchSubtitleTiming} from '../src-next/screens/watch/subtitle-timing.ts';
import {subtitleReason} from '../../../packages/client-core/src/subtitles.ts';

const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'props' in value
    ? [value, ...nodes(typeof value.props.children === 'function' ? value.props.children({focused: false}) : value.props.children)]
    : [];
const strings = (value: any): string => Array.isArray(value) ? value.map(strings).filter(Boolean).join(' ')
  : value && typeof value === 'object' && 'props' in value ? strings(value.props.children)
    : value == null || value === false || value === true ? '' : String(value);
const noopSubscription = () => () => {};
const scope = {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'} as const;
const queueFence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 'session', itemId: 'item', sourceId: 'version', entryId: 'entry', generation: 1});
const labels: Record<string, string> = {
  'player.opt.subtitles': 'Subtitles',
  'player.opt.off': 'Off',
  'title.audio': 'Audio',
  'player.opt.quality': 'Quality',
  'player.opt.menu': 'Playback options',
  'title.episodes': 'Episodes',
  'action.play': 'Play',
  'action.pause': 'Pause',
  'action.close': 'Close',
  'action.done': 'Done',
  'settings.subtitlePreview.line': 'This is how subtitles will look.',
};
const t = (key: string) => labels[key] ?? key;
const theme = {
  isTV: false,
  textScale: 1,
  colors: {
    ink: '#08121b',
    raised: '#10212d',
    raisedHigh: '#172d3d',
    line: '#264052',
    lineSoft: '#1b3140',
    text: '#edf5fa',
    textSecondary: '#bdccd6',
    textTertiary: '#96a9b5',
    accentStrong: '#5cb3e2',
    record: '#f17979',
    shadow: '#000',
  },
  type: {body: {}, bodyStrong: {fontFamily: 'Manrope-SemiBold'}, caption: {}, captionStrong: {}, heading: {}},
  space: {xs: 8, sm: 16, md: 24, lg: 32, tight: 6},
};

test('BUG-066: iPad landscape bar HUD separates center transport and right pills into non-overlapping flex tracks', async () => {
  const h = hooks();
  const calls: unknown[][] = [];
  const controlState = {fence: queueFence, visible: true};
  const source: any = {
    fence: queueFence,
    retired: false,
    dock: {local: {expanded: true}},
    queue: {},
    capabilities: {play: true, pause: true, seek: true, audioTrack: true, subtitleTrack: true},
    options: {itemId: 'item', versions: [{id: 'version', audio: [{id: 'a1'}, {id: 'a2'}], subtitles: []}]},
    session: {versionId: 'version'},
    playback: {intent: 'paused', positionSeconds: 62, duration: 180},
  };
  const controls = {
    subscribe: noopSubscription,
    getSnapshot: () => controlState,
    reveal: () => {},
    canFullWindow: () => false,
    hide: () => {},
    open: (panel: string) => {calls.push(['panel', panel]); return true;},
    toggleVisibility: () => {},
    holdOverlay: () => {},
  };
  const playback = {
    getSnapshot: () => source,
    toggle: async () => {calls.push(['toggle']);},
    seek: async () => {},
    skip: async (_f: unknown, delta: number) => {calls.push(['skip', delta]);},
    previous: async () => {},
    next: async () => {},
    replay: async () => {},
    stop: async () => {},
  };
  const {NativeWatchChrome} = await loadWatchChrome({
    '../../platform/tv-keys': {useTVKeyEvent: () => {}},
    react: {...h.react, useLayoutEffect: () => {}},
    'react-native': {View: 'View', Text: 'Text', useTVEventHandler: () => {}},
    'react-native-reanimated': {default: {View: 'Animated'}, Easing: {linear: (x: number) => x}, cancelAnimation() {}, useAnimatedStyle: (run: () => unknown) => run(), useSharedValue: (value: unknown) => h.react.useRef({value}).current, withTiming: (value: unknown) => value},
    'react-native-gesture-handler': {Gesture: {Pan: () => ({enabled: () => ({})})}, GestureDetector: 'GestureDetector'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Path: 'Path', Rect: 'Rect', Stop: 'Stop', Text: 'SvgText'},
    '../../../../../packages/player-core/src': {sameFence, UNDO_SECONDS: 6, followedByScene},
    '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds: (value: string) => Number(value) / 1_000_000},
    '../../../../../packages/client-core/src/presentation/kit-model': {channelTint: () => '#7d5a2a', playbackIdentity: () => ({title: 'Timecode HEVC 10bit', subtitle: []})},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: String},
    '../../../../../packages/i18n/src': {defaultI18n: {t}},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
    '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => ({subscribe: noopSubscription, getSnapshot: () => ({}), capture: () => undefined})},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/theme': {useTheme: () => theme, nativeType: () => ({}), textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'})},
    '../../kit/useScreenReader': {useScreenReader: () => false},
    '../../kit/useMotion': {useMotion: () => ({reduce: true, timing: () => ({}), duration: () => 0}), useReducedMotion: () => true},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    '../../pages/touch/player/PlayerPage': {PlayerPage: 'PlayerPage'},
    '../../pages/touch/player/SidewaysPlayerPage': {SidewaysPlayerPage: 'SidewaysPlayerPage'},
    '../../pages/tv/player/PlayerPage': {TVPlayerPage: 'TVPlayerPage'},
    '../../kit/player/TVControlLabel': {TVControlLabel: 'TVControlLabel'},
    './landing-store': landingStoreModule,
    '../../pages/tv/player/GroupPillPage': {TVGroupPill: 'GroupPill'},
    './controls': {},
    '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
    './useSkipPromptMotion': {useSkipPromptMotion: () => ({value: undefined, interactive: false, bodyStyle: {}, positionStyle: {}})},
    '../../kit/player/PlayerUpNext': {PlayerUpNext: 'UpNextCard'},
    '../../kit/player/StillWatchingCard': {NativeStillWatchingCard: 'StillWatchingCard'},
    '../../kit/artwork': {Artwork: 'Artwork'},
    './live-guide': {emptyLiveGuide: () => ({}), noLiveGuideSubscription: noopSubscription},
    './live-actions': {emptyLiveActions: () => ({}), noLiveActionsSubscription: noopSubscription},
    '../../../../../packages/client-core/src/guide/now-next': {nowNext: () => ({})},
    '../../../../../packages/client-core/src/playback-messages': {playbackUserMessage: String},
    '../../kit/live/TVMiniGuide': {NativeMiniGuide: 'MiniGuide'},
    '../../kit/player/PlayerLiveActions': {PlayerLiveActions: 'LiveActions'},
  });

  const tree = h.render(() => NativeWatchChrome({
    source,
    controls,
    playback,
    text: {locale: 'en-US', t},
    quality: 'Original',
    audio: 'English EAC3 5.1',
    subtitle: 'English Styled ASS',
    width: 1180,
    height: 820,
    compact: false,
    tablet: true,
    bar: true,
    skipBackSeconds: 10,
    skipForwardSeconds: 30,
    onMinimize() {},
    reportError: assert.fail,
  }));

  const all = nodes(tree);
  const row = all.find(node => node.props.testID === 'watch-bar-controls');
  const leading = all.find(node => node.props.testID === 'watch-bar-leading');
  const transport = all.find(node => node.props.testID === 'watch-bar-transport');
  const trailing = all.find(node => node.props.testID === 'watch-bar-trailing');

  assert.ok(row && leading && transport && trailing, 'bar bottom row uses three explicit flex tracks');
  assert.equal(row.props.style.flexDirection, 'row');
  assert.equal(leading.props.style.position, undefined, 'leading track is in normal flex flow, not absolute');
  assert.equal(transport.props.style.position, undefined, 'transport track is in normal flex flow, not overlaying pills');
  assert.equal(trailing.props.style.position, undefined, 'trailing track is in normal flex flow, not under transport');
  assert.equal(leading.props.style.flex, 1);
  assert.equal(transport.props.style.flexShrink, 0);
  assert.equal(trailing.props.style.flex, 1);
  assert.equal(trailing.props.style.minWidth, 0);
  assert.equal(trailing.props.style.overflow, 'hidden');

  const subtitles = nodes(trailing).find(node => node.props.testID === 'watch-option-subtitles');
  const audio = nodes(trailing).find(node => node.props.testID === 'watch-option-audio');
  const quality = nodes(trailing).find(node => node.props.testID === 'watch-option-quality');
  assert.ok(subtitles && audio && quality, 'all three trailing pills live inside the trailing flex track');
  assert.equal(subtitles.props.accessibilityLabel, 'Subtitles English Styled ASS');
  assert.equal(audio.props.accessibilityLabel, 'Audio English EAC3 5.1');
  assert.equal(quality.props.accessibilityLabel, 'Quality Original');
  assert.equal(strings(subtitles), 'English Styled ASS', 'bar pill stays compact by showing icon + value');
  assert.equal(strings(audio), 'English EAC3 5.1');
  assert.equal(strings(quality), 'Original');
  assert.ok(subtitles.props.style.flexShrink > 0 && subtitles.props.style.minWidth >= 44 && subtitles.props.style.overflow === 'hidden');
  const subtitleText = nodes(subtitles).find(node => node.type === 'Text');
  assert.equal(subtitleText.props.numberOfLines, 1);
  assert.equal(subtitleText.props.ellipsizeMode, 'tail');

  subtitles.props.onPress();
  const skipForward = nodes(transport).find(node => node.props.testID === 'watch-skip-forward');
  skipForward.props.onPress();
  assert.deepEqual(calls, [['panel', 'subtitles'], ['skip', 30]]);
});

test('BUG-066 (2a): docked iPad side panel respects top/right/bottom safe-area insets to clear status bar battery icon', async () => {
  const h = hooks();
  const {WatchPanelsPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchPanelsPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', {
    react: {...h.react, useLayoutEffect: () => {}},
    'react-native': {ActivityIndicator: 'Loading', ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '../../../../../packages/player-core/src': {sameFence},
    '../../../../../packages/i18n/src': {defaultI18n: {t, number: String}},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String},
    '../../../../../packages/client-core/src/playback-v1/v1-queue-player': {queueVideoKind: () => false},
    '../../kit/overlays': {Dialog: 'Dialog'},
    '../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => true},
    '../../kit/overlays/OverlayHost': {OverlayLayer: {Provider: ({children}: any) => children}, useOverlayLifecycle() {}},
    '../../kit/overlays/surface': {PanelBackground: 'PanelBackground'},
    '../../shell/model': {sameAuthority: () => false},
    '../../kit/artwork': {Artwork: 'Artwork'},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
    '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => ({focus: () => false})},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/states': {Quiet: ({children}: any) => children},
    '../../kit/theme': {useTheme: () => theme, textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'})},
    '../../kit/shell/visual': {shellType: () => ({})},
    './track-identity': {nativeWatchTracks},
    './panel-model': {nativeWatchPanelRows},
    './subtitle-timing': {nativeWatchSubtitleTiming},
    '../../../../../packages/client-core/src/subtitles': {subtitleReason},
  }));
  const draw = (props: any) => h.render(() => {
    const el: any = WatchPanelsPage(props);
    return typeof el?.type === 'function' ? el.type(el.props) : el;
  });
  const baseSource: any = {fence: queueFence, retired: false, dock: {local: {fence: queueFence, expanded: true}}, playback: {positionSeconds: 10}, queue: {}, capabilities: {}, supportedRates: [1], effectiveRate: 1};
  const options = {subscribe: noopSubscription, getSnapshot: () => ({phase: 'ready', fence: queueFence, options: {itemId: 'item', versions: [], qualities: [], chapters: []}}), load: async () => {}, clear() {}};
  const playback: any = {getSnapshot: () => baseSource};
  const names: any = {audio: () => ({primary: 'English'}), subtitle: () => ({primary: 'Off'}), quality: () => ({primary: 'Original'}), audioFooter: () => [], qualityFooter: () => []};

  const dockedTree = draw({
    context: {
      source: baseSource,
      fence: queueFence,
      state: {fence: queueFence, panel: 'options', panelOffset: 0},
      layout: {mode: 'full-window', surface: {x: 0, y: 0, width: 800, height: 820}, panel: {x: 800, y: 0, width: 380, height: 820}},
      renderer: {width: 1180, height: 820, scale: 1, panel: {x: 800, y: 0, width: 380, height: 820}},
      safeInsets: {top: 24, right: 0, bottom: 20, left: 0},
      runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({serverName: 'Local'})},
      closePanel() {},
      backPanel() {},
      openPanel() {},
      rememberPanel() {},
      panelCurrent: () => true,
      panelExited() {},
    },
    options,
    playback,
    names,
    copy: {sessionLead: 'Lead', audioContinues: ''},
    reportError: assert.fail,
    renderError: assert.fail,
  });
  const dockedRoot = nodes(dockedTree).find(node => node.props.testID === 'watch-panels');
  assert.ok(dockedRoot);
  assert.ok(dockedRoot.props.style.paddingTop >= 32, 'docked iPad side panel clears the 24pt status bar');
  assert.ok(dockedRoot.props.style.paddingRight >= 10, 'docked iPad side panel clears the right edge');
  assert.equal(dockedRoot.props.style.borderRadius, 0, 'docked side panel sits flush with the window edges');

  const uprightTree = draw({
    context: {
      source: baseSource,
      fence: queueFence,
      state: {fence: queueFence, panel: 'options', panelOffset: 0},
      layout: {mode: 'watch', surface: {x: 0, y: 47, width: 390, height: 219}, panel: {x: 0, y: 266, width: 390, height: 578}},
      renderer: {width: 390, height: 844, scale: 1, panel: {x: 0, y: 266, width: 390, height: 578}},
      safeInsets: {top: 47, right: 0, bottom: 34, left: 0},
      runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({serverName: 'Local'})},
      closePanel() {},
      backPanel() {},
      openPanel() {},
      rememberPanel() {},
      panelCurrent: () => true,
      panelExited() {},
    },
    options,
    playback,
    names,
    copy: {sessionLead: 'Lead', audioContinues: ''},
    reportError: assert.fail,
    renderError: assert.fail,
  });
  const uprightRoot = nodes(uprightTree).find(node => node.props.testID === 'watch-panels');
  assert.equal(uprightRoot.props.style.paddingTop, 8, 'upright sheet below the picture keeps standard top padding');
  assert.equal(uprightRoot.props.style.borderRadius, 20);
});

test('BUG-066 (2b): OwnerStreamCards uses full width for 1 stream and 2-column grid for 2+ streams on iPad landscape', async () => {
  const h = hooks();
  const {OwnerStreamCards} = await screenModule(new URL('../src-next/kit/dashboard/OwnerStreams.tsx', import.meta.url), {
    react: h.react,
    'react-native': {Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n: {t, list: (items: string[]) => items.join(', ')}},
    '../artwork': {ProfileFace: 'ProfileFace'},
    '../cards': {SessionCard: 'SessionCard'},
    '../controls': {Focusable: 'Focusable'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme, textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'})},
    '../shell/visual': {alpha: (c: string) => c, shellType: () => ({})},
    '../../screens/settings-live/owner-dashboard/model': {OWNER_COMPACT_ROW_PX: 64},
    './OwnerParts': {OwnerCalm: 'OwnerCalm'},
  });
  const stream = (id: string) => ({
    view: {
      id,
      title: `Title ${id}`,
      identity: [],
      facts: [],
      viewer: {name: 'Owner', username: 'qaweekend', device: 'iPad (A16)'},
      paused: false,
    },
  });

  // 4 streams on iPad landscape (900pt content width) -> 2-column grid of 444pt cards
  let tree = h.render(() => OwnerStreamCards({streams: [stream('1'), stream('2'), stream('3'), stream('4')], loading: false, onRetry() {}, onStop() {}, onMenu() {}, t}));
  const layoutHost = nodes(tree).find(node => typeof node.props.onLayout === 'function');
  assert.ok(layoutHost);
  layoutHost.props.onLayout({nativeEvent: {layout: {width: 900}}});
  tree = h.render(() => OwnerStreamCards({streams: [stream('1'), stream('2'), stream('3'), stream('4')], loading: false, onRetry() {}, onStop() {}, onMenu() {}, t}));
  const grid = nodes(tree).find(node => node.props.testID === 'owner-stream-cards');
  assert.equal(grid.props.style.flexDirection, 'row');
  assert.equal(grid.props.style.flexWrap, 'wrap');
  const cards = nodes(grid).filter(node => node.type === 'SessionCard');
  assert.equal(cards.length, 4);
  assert.deepEqual(cards.map(c => c.props.width), [444, 444, 444, 444]);

  // 1 stream on iPad landscape (900pt content width) -> single full-width card
  tree = h.render(() => OwnerStreamCards({streams: [stream('1')], loading: false, onRetry() {}, onStop() {}, onMenu() {}, t}));
  assert.equal(nodes(tree).find(node => node.type === 'SessionCard').props.width, 900);

  // Phone width (358pt) -> single column at 358pt even with multiple streams
  nodes(tree).find(node => typeof node.props.onLayout === 'function').props.onLayout({nativeEvent: {layout: {width: 358}}});
  tree = h.render(() => OwnerStreamCards({streams: [stream('1'), stream('2')], loading: false, onRetry() {}, onStop() {}, onMenu() {}, t}));
  assert.deepEqual(nodes(tree).filter(node => node.type === 'SessionCard').map(c => c.props.width), [358, 358]);
});

test('BUG-066 (2e): SubtitlePreview stretches to full card width without 480pt cap', async () => {
  const h = hooks();
  const {SubtitlePreview} = await screenModule(new URL('../src-next/kit/shell/SettingsControls.tsx', import.meta.url), {
    react: h.react,
    'react-native': {StyleSheet: {create: (s: unknown) => s}, Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1180, height: 820})},
    '../../../../../packages/i18n/src/index': {defaultI18n: {t}},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Select': {Select: 'Select'},
    '../controls/row-control': {RowControlContext: React.createContext(false)},
    '../overlays/Menu': {Menu: 'Menu'},
    '../artwork/Artwork': {Artwork: 'Artwork'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../focus/registry': {focusTestID: (...p: string[]) => p.join('-')},
    './HighlightedText': {HighlightedText: 'HighlightedText'},
    './visual': {alpha: (c: string) => c, shellType: () => ({})},
    './SettingsRowTarget': {SettingsRowFlash: 'SettingsRowFlash', SettingsRowTargetContext: React.createContext({})},
  });
  const tree = h.render(() => SubtitlePreview({
    testID: 'settings-subtitle-preview',
    paint: {scale: 1, color: '#fff', backgroundColor: '#000', edge: 'none', position: 'bottom'},
  }));
  const preview = nodes(tree).find(node => node.props.testID === 'settings-subtitle-preview');
  assert.ok(preview);
  assert.equal(preview.props.style.width, '100%');
  assert.equal(preview.props.style.alignSelf, 'stretch');
  assert.equal(preview.props.style.maxWidth, undefined);
});
