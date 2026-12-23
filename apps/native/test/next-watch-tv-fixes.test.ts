import {nativeSubtitleStyleKeys, nativeSubtitleStyleValue} from '../src-next/platform/playback/subtitle-style-choices.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';
import {watchHooks, descendants, flattenStyle} from './helpers/watch-hooks.mjs';
import * as playerCore from '../../../packages/player-core/src/index.ts';
import {createTVKeyAdapter} from '../src-next/platform/tv-key-adapter.ts';
import {createTVSeekRepeat} from '../src-next/platform/tv-seek-repeat.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {createFocusRegistry} from '../src-next/kit/focus/registry.ts';
import {sameAuthority} from '../src-next/shell/model.ts';
import {nativePostPlayNavigation} from '../src-next/screens/watch/post-play-navigation.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import {touchScrub} from '../src-next/platform/siri-remote.ts';

const fence = playerCore.playbackFence({kind: 'queue', playback: {scope: {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'}, run: 1}, sessionId: 'session', itemId: 'item', sourceId: 'version', entryId: 'entry', generation: 1});
const t = (key: string) => key;
const i18n = {defaultI18n: {t, number: String, locale: 'en-US'}};
const theme = {isTV: true, textScale: 1.2, platform: 'tv', colors: {text: 'white', white: 'white', textSecondary: 'grey', textTertiary: 'muted'}, type: {body: {}, bodyStrong: {}, caption: {}, captionStrong: {}, heading: {}, display: {fontSize: 62}, cardTitle: {}, cardSubtitle: {}}, space: {xs: 8, sm: 16, md: 24, lg: 32, tight: 6}};
const themed = {useTheme: () => theme, textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'}), nativeType: (value: any, scale: number) => ({fontSize: value.size * scale, ...(typeof value.lineHeight === 'number' ? {lineHeight: value.lineHeight * scale} : {}), fontFamily: `weight-${value.weight}`})};
const controlsAtoms = {Focusable: 'Focusable', Button: 'Button', TextField: 'TextField', Switch: 'Switch'};
const nativeAtoms = {View: 'View', Text: 'Text', ScrollView: 'ScrollView', ActivityIndicator: 'Spinner', StyleSheet: {absoluteFill: {}}, useWindowDimensions: () => ({width: 1920, height: 1080})};
const svg = {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Rect: 'Rect', Stop: 'Stop', Path: 'Path', Text: 'SvgText'};
const find = (tree: any, id: string) => descendants(tree).find((node: any) => node.props.testID === id || node.props.id === id);
const gesture = () => {const value: any = {}; for (const key of ['enabled', 'minDistance', 'onBegin', 'onUpdate', 'onEnd', 'onFinalize']) value[key] = (handler: unknown) => {if (typeof handler === 'function') ((globalThis as any).__w1PanHandlers ??= {})[key] = handler; return value;}; return value;};
const animation = (h: ReturnType<typeof watchHooks>) => ({default: {View: 'Animated'}, runOnJS: (f: unknown) => f, useSharedValue: (value: unknown) => h.react.useRef({value}).current,
  useAnimatedStyle: (read: () => unknown) => read(), withTiming: (value: unknown) => value, cancelAnimation() {}, Easing: {linear: (value: number) => value}});

async function timelineFixture(vega = false) {
  const h = watchHooks(), adapter = createTVKeyAdapter({source: vega ? 'vega' : 'native'}), controls = new NativeWatchControls(true);
  let back: (() => boolean) | undefined;
  let key: (value: any) => void = () => {}, now = 0, serial = 0, touch: (value: any) => void = () => {}, touchListening = false;
  const timers = new Map<number, {at: number; callback: () => void}>(), seeks: unknown[] = [], previews: (number | undefined)[] = [];
  const clock = {now: () => now, schedule: (callback: () => void, ms: number) => {const id = ++serial; timers.set(id, {at: now + ms, callback}); return id;}, cancel: (id: unknown) => {timers.delete(id as number);}};
  let source: any = {fence, retired: false, capabilities: {seek: true}, dock: {local: {expanded: true}}, playback: {positionSeconds: 100, duration: 1000, intent: 'paused'}, options: {itemId: 'item', markers: [{id: 'intro', type: 'intro', startMs: 10000, endMs: 20000}]}};
  const playback = {getSnapshot: () => source, seek: async (_fence: any, seconds: number) => {seeks.push(seconds);}, toggle: async () => {seeks.push('toggle');}};
  const props: any = {source, controls, playback, compact: false, enabled: true, focused: true, tv: true, skipBackSeconds: 5, skipForwardSeconds: 30, reportError: assert.fail, onPreview: (value: number | undefined) => previews.push(value)};
  controls.source(fence, {expanded: true, autoHide: false, hiddenByPanel: false, paused: true, scrubbing: false, focusHeld: false});
  const {NativeWatchTimeline} = await screenModule(new URL('../src-next/kit/player/WatchTimeline.tsx', import.meta.url), {
    react: h.react, 'react-native': nativeAtoms, 'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'Gesture'}, 'react-native-reanimated': animation(h),
    '../../../../../packages/player-core/src': playerCore, '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`}, '../../../../../packages/i18n/src': i18n,
    '../controls': controlsAtoms, '../theme': themed, './TrickplayStrip': {NativeTrickplayStrip: 'Trickplay', NativeScrubPreview: 'ScrubPreview', scrubCardCentre: (await import('../src-next/screens/watch/trickplay-frame.ts')).scrubCardCentre}, '../../screens/watch/landing-store': landingStoreModule, '../useMotion': {useMotion: () => ({timing: () => ({})})},
    '../../platform/tv-keys': {useTVKeyEvent: (handler: typeof key) => {key = handler;}},
    '../navigation/back': {registerBack: (handler: () => boolean) => {back = handler; return () => {back = undefined;};}},
    '../../platform/siri-remote': {touchScrub, useSiriRemoteTouch: (enabled: boolean, handler: typeof touch) => {touchListening = enabled; touch = handler;}}, '../../platform/tv-seek-repeat': {createTVSeekRepeat: (step: any) => createTVSeekRepeat(step, clock)},
  });
  const draw = () => {props.source = source; h.render(() => NativeWatchTimeline(props)); return h.flush();};
  draw();
  return {h, props, controls, seeks, previews, timers, draw, tree: () => h.flush(), back: () => back?.(),
    touch: (phase: string, x: number) => {touch({phase, x, y: 0}); h.flush();}, listening: () => touchListening,
    key: (eventType: string, eventKeyAction: number) => {const event = adapter.read({eventType, eventKeyAction}); if (event) key(event); h.flush();},
    advance: (ms: number) => {const end = now + ms; for (;;) {const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]; if (!due || due[1].at > end) break; now = due[1].at; timers.delete(due[0]); due[1].callback(); h.flush();} now = end;},
    replace: () => {source = {...source, fence: playerCore.playbackFence({...fence, generation: 2})}; draw();},
    close: () => {h.unmount(); controls.dispose();},
  };
}

test('native release-only seek enters preview once, keeps a fixed bar, and commits once', async () => {
  const f = await timelineFixture();
  try {
    f.key('right', 1); assert.equal(f.previews.at(-1), 130);
    const tree = f.tree(), seek = find(tree, 'watch-seek');
    assert.equal(seek.props.focusTreatment, 'none');
    assert.equal(tree.props.children.props.style.height, 40);
    assert.equal(descendants(tree).filter((node: any) => node.type === 'Text').length, 0, 'Chrome alone owns marker labels');
    seek.props.onPress(); await Promise.resolve(); assert.deepEqual(f.seeks, [130, 'toggle']);
  } finally {f.close();}
});

test('N3-3: a finger sliding on the Siri Remote moves the same preview, which OK commits once; the surface is read only while the bar has focus', async () => {
  const f = await timelineFixture();
  try {
    assert.equal(f.listening(), true);
    f.touch('began', 0); f.touch('changed', 0.02);
    assert.deepEqual(f.seeks, []); assert.equal(f.previews.filter(value => value !== undefined).length, 0, 'a rest or a wobble moves nothing');
    // 1000 s title: the whole surface (x -1 to 1) covers 333 s, so +0.6 is 100 s on from 100 s.
    f.touch('changed', 0.6); f.touch('ended', 0.6);
    assert.equal(Math.round(f.previews.at(-1)!), 200);
    assert.deepEqual(f.seeks, [], 'lifting keeps the preview; nothing seeks until OK');
    f.touch('began', 0.6); f.touch('changed', -1);
    assert.equal(Math.round(f.previews.at(-1)!), 0, 'a second slide carries on from the preview and stops at the start');
    find(f.tree(), 'watch-seek').props.onPress(); await Promise.resolve();
    assert.equal(f.seeks.length, 2); assert.equal(Math.round(f.seeks[0] as number), 0); assert.equal(f.seeks[1], 'toggle');
    f.props.focused = false; f.draw();
    assert.equal(f.listening(), false, 'focus elsewhere: the remote reports normally again');
  } finally {f.close();}
});

test('held seek uses ten-second steps and accelerates, then stops on native release', async () => {
  const f = await timelineFixture();
  try {
    f.key('longRight', 0); assert.equal(f.previews.at(-1), 110);
    f.advance(2000); const atTwo = f.previews.at(-1)!; assert.equal(atTwo, 190);
    f.advance(500); assert.equal(f.previews.at(-1), atTwo + 50);
    f.key('longRight', 1); assert.equal(f.timers.size, 0); const atRelease = f.previews.at(-1); f.advance(1000); assert.equal(f.previews.at(-1), atRelease);
  } finally {f.close();}
});

for (const change of ['blur', 'disabled', 'back', 'panel', 'fence', 'unmount'] as const) test(`held seek is cancelled by ${change}`, async () => {
  const f = await timelineFixture();
  try {
    f.key('longRight', 0); assert.equal(f.timers.size, 1);
    if (change === 'blur') {f.props.focused = false; f.draw();}
    if (change === 'disabled') {f.props.enabled = false; f.draw();}
    if (change === 'back') {assert.equal(f.back(), true); f.h.flush();}
    if (change === 'panel') {f.controls.open('options', fence);}
    if (change === 'fence') f.replace();
    if (change === 'unmount') f.h.unmount();
    const atChange = f.previews.at(-1); f.advance(1000); assert.equal(f.previews.at(-1), atChange); assert.equal(f.timers.size, 0); assert.deepEqual(f.seeks, []);
  } finally {f.close();}
});

test('Vega uses its repeated downs without a second timer or release command', async () => {
  const f = await timelineFixture(true);
  try {f.key('right', 0); f.key('right', 0); f.key('right', 0); assert.equal(f.previews.at(-1), 150); assert.equal(f.timers.size, 0);
    f.key('right', 1); assert.equal(f.previews.at(-1), 150);
  } finally {f.close();}
});

test('held seek stops at the retained-window boundary without committing playback', async () => {
  const f = await timelineFixture();
  try {f.key('longLeft', 0); f.advance(5000); assert.equal(f.previews.at(-1), 0); assert.equal(f.timers.size, 0); assert.deepEqual(f.seeks, []);}
  finally {f.close();}
});

test('Seasons has a stable sheet, selected-season entry, Done/Go identities and opener restoration', async () => {
  const h = watchHooks(), opener = {current: {}}, selected: string[] = [];
  // The sheet is the kit's (kit/layout/SeasonSheet.tsx); the screen's wrapper maps the show's seasons to its rows.
  const kit = await screenModule(new URL('../src-next/kit/layout/SeasonSheet.tsx', import.meta.url), {
    react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../controls': controlsAtoms, '../Icon': {Icon: 'Icon'}, '../overlays': {BottomSheet: 'BottomSheet'}, '../theme': themed,
  });
  const wrapper = await screenModule(new URL('../src-next/kit/layout/ShowSeasonsSheet.tsx', import.meta.url), {react: h.react, '../../../../../packages/i18n/src': i18n, './SeasonSheet': kit});
  const NativeSeasonsSheet = (props: any) => {const sheet = wrapper.NativeSeasonsSheet(props); return kit.SeasonSheet(sheet.props);};
  const props: any = {open: true, onOpenChange() {}, returnFocusRef: opener, total: 40, seasons: [{id: 'one', number: 1}, {id: 'two', number: 2}], selectedId: 'two', onSelect: (id: string) => selected.push(id), hideWatched: false, onHideWatched() {}};
  try {
    const tree = h.render(() => NativeSeasonsSheet(props));
    assert.equal(tree.props.testID, 'watch-seasons'); assert.equal(tree.props.returnFocusRef, opener);
    assert.equal(tree.props.initialFocusRef, find(tree, 'watch-season-two').props.ref);
    for (const id of ['watch-seasons-done', 'watch-seasons-go', 'watch-season-one', 'watch-season-two']) assert.equal(find(tree, id).props.focusId, id);
    find(tree, 'watch-season-one').props.onPress(); assert.deepEqual(selected, ['one']);
    props.seasons = []; const empty = h.render(); assert.equal(empty.props.initialFocusRef, find(empty, 'watch-seasons-done').props.ref);
  } finally {h.unmount();}
});

test('Episodes enters the playing row, and its season sheet returns to the actual opener', async () => {
  const h = watchHooks();
  const {WatchEpisodesPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchEpisodesPage.tsx', import.meta.url), {'../../../kit/states': {Quiet: ({children}: any) => children}, 
    react: h.react, 'react-native': nativeAtoms, '../../../../../../packages/i18n/src': i18n, '../../../kit/controls': controlsAtoms, '../../../kit/artwork': {Artwork: 'Artwork'}, '../../../kit/theme': {...themed, textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'})}, '../../../kit/shell/visual': {shellType: () => ({})},
    '../../../kit/focus': {FocusRegion: 'FocusRegion'}, '../../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => true}, '../../../kit/layout/ShowSeasonsSheet': {NativeSeasonsSheet: 'Seasons'},
    '../../../kit/cards': {EpisodeTile: 'EpisodeTile'}, 'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Rect: 'Rect', Stop: 'Stop'},
    '../../../../../../packages/client-core/src/presentation/kit-model': {episodeLabel: () => ''}, '../../../../../../packages/client-core/src/presentation/kit-model/text': {durationText: String},
  });
  const lease = {}, state = {workspace: {phase: 'ready', data: {selected: {seasonId: 'season'}}}, seasons: [{id: 'season', number: 1}], episodes: [{id: 'first', title: 'First'}, {id: 'playing', title: 'Playing'}], place: {hideWatched: false}};
  const controller = {getSnapshot: () => state, subscribe: () => () => {}, open: async () => {}, pageLease: () => lease};
  try {
    // The page draws the kit's WatchEpisodesView; draw it so the checks below see its tree.
    const drawn = (node: any) => typeof node?.type === 'function' ? node.type(node.props) : node;
    const tree = drawn(h.render(() => WatchEpisodesPage({controller, currentId: 'playing', playing: true, text: {}, artwork() {}, onPlay() {}, onClose() {}})));
    // tv-player 1: a band of title-page tiles over the picture, entered on the playing episode.
    assert.equal(tree.props.entry, 'episodes-playing');
    const tiles = descendants(tree).filter((node: any) => node.type === 'EpisodeTile');
    assert.deepEqual(tiles.map((node: any) => node.props.focusId), ['episodes-first', 'episodes-playing']);
    assert.equal(tiles[1].props.width, 384); assert.equal(tiles[1].props.status, i18n.defaultI18n.t('player.miniPlaying'));
    assert.ok(tiles[1].props.menuAnchorRef && !tiles[0].props.menuAnchorRef);
    const opener = find(tree, 'watch-episodes-seasons'); opener.props.onPress();
    const open = drawn(h.flush()), sheet = descendants(open).find((node: any) => node.type === 'Seasons');
    assert.equal(sheet.props.returnFocusRef, opener.props.ref); assert.equal(sheet.props.open, true); assert.equal(open.props.enabled, false);
  } finally {h.unmount();}
});

test('Playback Info missing comparison settles on a named, focused Retry and retries explicitly', async () => {
  const h = watchHooks(); let reads = 0;
  const {NativePlaybackInfoPanel} = await screenModule(new URL('../src-next/kit/player/PlaybackInfoPanel.tsx', import.meta.url), {'../states': {Quiet: ({children}: any) => children}, 
    react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/player-core/src': playerCore,
    '../../../../../packages/client-core/src/video-track-labels': {videoTrackWords: () => ({})}, '../../../../../packages/client-core/src/presentation/playback-info': {codecName: String}, '../../../../../packages/client-core/src/playback-info-projection': {playbackContainerName: String},
    '../controls': controlsAtoms, '../overlays/TVPanelMotion': {useTVPanelInteractive: () => true}, '../theme': themed, './PlaybackInfo': {PlaybackInfoComparison: 'PlaybackInfoComparison'}, '../../screens/watch/playback-info': {lossSentence: () => undefined},
  });
  const context: any = {fence, source: {lease: 'lease', fence}, state: {panel: 'playback-info', fence}, runtime: {}, panelCurrent: () => true};
  const read = async () => {reads++; return undefined;};
  try {
    h.render(() => NativePlaybackInfoPanel({context, read, renderError: assert.fail})); await Promise.resolve(); const tree = h.flush();
    const retry = find(tree, 'watch-info-retry'); assert.equal(retry.props.focusId, 'watch-info-retry'); assert.deepEqual(h.focused, ['watch-info-retry']);
    h.render(); assert.deepEqual(h.focused, ['watch-info-retry'], 'ordinary rerenders do not steal focus');
    retry.props.onPress(); h.flush(); await Promise.resolve(); h.flush(); assert.equal(reads, 2);
  } finally {h.unmount();}
});

test('Playback Info timeout settles on the same focused recovery without a render failure', async context => {
  const h = watchHooks();
  const {NativePlaybackInfoPanel} = await screenModule(new URL('../src-next/kit/player/PlaybackInfoPanel.tsx', import.meta.url), {'../states': {Quiet: ({children}: any) => children}, 
    react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/player-core/src': playerCore,
    '../../../../../packages/client-core/src/video-track-labels': {videoTrackWords: () => ({})}, '../../../../../packages/client-core/src/presentation/playback-info': {codecName: String}, '../../../../../packages/client-core/src/playback-info-projection': {playbackContainerName: String},
    '../controls': controlsAtoms, '../overlays/TVPanelMotion': {useTVPanelInteractive: () => true}, '../theme': themed, './PlaybackInfo': {PlaybackInfoComparison: 'PlaybackInfoComparison'}, '../../screens/watch/playback-info': {lossSentence: () => undefined},
  });
  const host: any = {fence, source: {lease: 'lease', fence}, state: {panel: 'playback-info', fence}, runtime: {}, panelCurrent: () => true};
  const read = () => new Promise(() => {});
  context.mock.timers.enable({apis: ['setTimeout']});
  try {
    h.render(() => NativePlaybackInfoPanel({context: host, read, renderError: assert.fail}));
    context.mock.timers.tick(14999); assert.equal(find(h.flush(), 'watch-info-retry'), undefined);
    context.mock.timers.tick(1); assert.ok(find(h.flush(), 'watch-info-retry')); assert.deepEqual(h.focused, ['watch-info-retry']);
  } finally {h.unmount();}
});

test('post-play rows stay horizontal, preserve card widths, connect both directions and put rating after actions', async () => {
  for (const compact of [false, true]) {
    const h = watchHooks(), entry: any = {id: 'item', title: 'Movie', duration: 600, year: 2026};
    const data = {item: entry, personal: {rating: null}, related: {rows: [{entries: [{id: 'a', title: 'A'}, {id: 'b', title: 'B'}]}]}};
    // The screen reads the title; the kit's PlayerEndCard draws it.
    const {PlayerEndCard} = await screenModule(new URL('../src-next/kit/player/PlayerEndCard.tsx', import.meta.url), {
      react: h.react, 'react-native': nativeAtoms, 'react-native-svg': svg, '../../../../../packages/i18n/src': i18n,
      '../artwork': {Artwork: 'Artwork'}, '../controls': controlsAtoms, '../focus': {FocusRegion: 'FocusRegion'}, '../Icon': {Icon: 'Icon'}, '../theme': themed,
    });
    const {usePostPlay} = await screenModule(new URL('../src-next/pages/shared/player/usePostPlay.ts', import.meta.url), {
      react: h.react, '../../../../../../packages/i18n/src': i18n,
      '../../../../../../packages/client-core/src/detail': {DetailService: class {getSnapshot = () => ({data}); subscribe = () => () => {}; dispose() {}}},
      '../../../shell/freshness': {viewerQueriesFor: () => ({})},
    });
    const {NativeWatchPostPlay} = await screenModule(new URL('../src-next/kit/player/WatchPostPlay.tsx', import.meta.url), {
      react: h.react, './PlayerEndCard': {PlayerEndCard}, '../../pages/shared/player/usePostPlay': {usePostPlay},
    });
    try {
      const card = h.render(() => NativeWatchPostPlay({entry, compact, current: () => true, artwork() {}, onReplay() {}, onClose() {}, onOpen() {}, reportError: assert.fail}));
      assert.equal(card.type, PlayerEndCard);
      const tree = h.render(() => PlayerEndCard(card.props));
      const actions = find(tree, 'watch-post'), row = find(tree, 'watch-post-related');
      assert.equal(actions.props.edges.down, row.props.id); assert.equal(row.props.edges.up, actions.props.id);
      assert.deepEqual(row.props.style, {flexDirection: 'row', gap: compact ? 10 : 28});
      const cards = descendants(row).filter((node: any) => node.type === 'Focusable');
      assert.equal(cards.length, 2); assert.equal(cards[0].props.style.width, compact ? 85 : 184);
      const art = descendants(cards[0]).find((node: any) => node.type === 'View' && node.props.style.overflow === 'hidden'); assert.equal(flattenStyle(art.props.style).borderRadius, compact ? 8 : 14);
      if (!compact) {
        const all = descendants(actions); assert.ok(all.findIndex((node: any) => node.props.testID === 'watch-post-replay') < all.findIndex((node: any) => node.props.testID === 'watch-post-star-1'));
        // R2: the film's name is the form's `display` role.
        assert.equal(flattenStyle(all.find((node: any) => node.type === 'Text' && node.props.children === 'Movie').props.style).fontSize, theme.type.display.fontSize);
      }
      // Without media artwork, PlayerEndCard leaves the host's StandardBackdrop ambient layer unoccluded (no backdrop Artwork or dark SVG scrims).
      const directChildren = Array.isArray(tree.props.children) ? tree.props.children.flat() : [tree.props.children];
      assert.equal(directChildren.some((node: any) => node?.type === 'Svg'), false, 'no dark scrim over ambient backdrop when artwork is absent');
      assert.equal(directChildren.some((node: any) => node?.type === 'Artwork'), false, 'no empty backdrop Artwork when artwork is absent');

      // With media artwork, PlayerEndCard layers the backdrop (without grey shimmer) and readability scrims on top,
      // and falls back cleanly to the ambient backdrop if the image errors.
      const backdropSource = {uri: 'https://example.invalid/bd.jpg', cacheKey: 'bd-1'};
      const withArt = h.render(() => PlayerEndCard({...card.props, backdrop: backdropSource}));
      const withArtChildren = descendants(withArt);
      const bdArt = withArtChildren.find((node: any) => node.type === 'Artwork' && node.props.source === backdropSource);
      assert.ok(bdArt, 'renders media backdrop Artwork when available');
      assert.equal(bdArt.props.shimmer, false, 'backdrop Artwork disables opaque grey shimmer');
      assert.ok(withArtChildren.some((node: any) => node.type === 'Svg'), 'renders readability scrims over media artwork');
      bdArt.props.onError();
      const afterError = h.flush();
      assert.equal(descendants(afterError).some((node: any) => node.type === 'Svg'), false, 'hides dark scrims when backdrop artwork fails to load');
    } finally {h.unmount();}
  }
});

test('TV failure keeps Retry as entry, exposes its real secondary actions and restores Details focus', async () => {
  const h = watchHooks(), calls: string[] = [];
  const {NativePlaybackFailed} = await screenModule(new URL('../src-next/kit/player/PlaybackFailed.tsx', import.meta.url), {
    react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`},
    '../../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: () => undefined}, '../controls': controlsAtoms, '../Icon': {Icon: 'Icon'}, '../theme': themed, '../shell/visual': {shellType: () => ({})},
    '../focus': {FocusRegion: 'FocusRegion'}, '../overlays': {SidePanel: 'SidePanel'},
  });
  const failure = {fence, positionSeconds: 12}, props: any = {context: {source: {}}, failure, chromeVisible: true, retry: () => calls.push('retry'), differentVersion: () => calls.push('version'), details: () => h.react.createElement('Facts', {})};
  try {
    let tree = h.render(() => NativePlaybackFailed(props)); assert.equal(find(tree, 'watch-failed').props.entry, 'watch-failed-retry');
    find(tree, 'watch-failed-version').props.onPress(); assert.deepEqual(calls, ['version']);
    const details = find(tree, 'watch-failed-details'); details.props.onPress(); tree = h.flush();
    const panel = find(tree, 'watch-failed-details-panel'); assert.equal(panel.props.open, true); assert.equal(panel.props.returnFocusRef, details.props.ref);
    assert.equal(find(tree, 'watch-failed').props.enabled, false);
    props.details = undefined; tree = h.render(); assert.equal(find(tree, 'watch-failed-details-panel').props.open, false); assert.equal(find(tree, 'watch-failed-details'), undefined);
    assert.equal(find(tree, 'watch-failed-retry').props.preferredFocus, true); assert.equal(find(tree, 'watch-failed-version').props.preferredFocus, false);
  } finally {h.unmount();}
});

test('a TV failure without Try again gives focus to its first action (a channel that failed shows only Details)', async () => {
  const h = watchHooks();
  const {NativePlaybackFailed} = await screenModule(new URL('../src-next/kit/player/PlaybackFailed.tsx', import.meta.url), {
    react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`},
    '../../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: () => undefined}, '../controls': controlsAtoms, '../Icon': {Icon: 'Icon'}, '../theme': themed, '../shell/visual': {shellType: () => ({})},
    '../focus': {FocusRegion: 'FocusRegion'}, '../overlays': {SidePanel: 'SidePanel'},
  });
  const props: any = {context: {source: {}}, failure: {fence, positionSeconds: 0}, chromeVisible: true, details: () => h.react.createElement('Facts', {})};
  try {
    let tree = h.render(() => NativePlaybackFailed(props));
    assert.equal(find(tree, 'watch-failed').props.entry, 'watch-failed-details');
    assert.equal(find(tree, 'watch-failed-details').props.preferredFocus, true);
    props.differentVersion = () => {}; tree = h.render();
    assert.equal(find(tree, 'watch-failed-version').props.preferredFocus, true); assert.equal(find(tree, 'watch-failed-details').props.preferredFocus, false);
  } finally {h.unmount();}
});

test('Episodes is contained by the held watch panel and an absent remembered option falls back to a rendered row', async () => {
  for (const panel of ['episodes', 'options']) {
    const h = watchHooks(), registry = createFocusRegistry();
    const {WatchPanelsPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchPanelsPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', {'../../kit/states': {Quiet: ({children}: any) => children}, 
      react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/player-core/src': playerCore,
      '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`}, '../../../../../packages/client-core/src/playback-v1/v1-queue-player': {queueVideoKind: () => undefined},
      '../../../../../packages/client-core/src/subtitles': {subtitleReason: () => ''}, '../../kit/artwork': {Artwork: 'Artwork'}, '../../kit/controls': controlsAtoms,
      '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => registry}, '../../kit/overlays': {Dialog: 'Dialog'}, '../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => true},
      '../../kit/overlays/OverlayHost': {OverlayLayer: {Provider: ({children}: any) => children}, useOverlayLifecycle() {}}, '../../kit/overlays/surface': {PanelBackground: 'PanelBackground'}, '../../kit/Icon': {Icon: 'Icon'}, '../../kit/theme': themed,
      '../../shell/model': {sameAuthority}, './minimize': {minimizeTarget: (dock: any, pressed: any) => dock.local?.expanded ? dock.local.fence : pressed}, './track-identity': {nativeWatchTracks: () => ({subtitlesOff: true})}, './panel-model': {nativeWatchPanelRows: () => ({})}, './subtitle-timing': {nativeWatchSubtitleTiming: () => undefined}, '../../kit/shell/visual': {shellType: () => ({})}}));
    const NativeWatchPanels = (props: any) => {const tree: any = WatchPanelsPage(props); return typeof tree?.type === 'function' ? tree.type(tree.props) : tree;};
    const source: any = {fence, capabilities: {}, queue: {}, playback: {positionSeconds: 0}, effectiveRate: 1};
    const context: any = {source, fence, panelCurrent: () => true, state: {panel, panelFocus: 'sleep', fence, panelOffset: 0}, renderer: {width: 1920, height: 1080}, layout: {}, runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({})}};
    const options = {subscribe: () => () => {}, getSnapshot: () => ({phase: 'loading'}), load: async () => {}, clear() {}};
    try {
      const tree = h.render(() => NativeWatchPanels({context, options, playback: {getSnapshot: () => source}, names: {}, copy: {}, reportError: assert.fail, renderError: assert.fail, episodes: () => h.react.createElement('Episodes', {})}));
      const region = find(tree, 'watch-panel'); assert.equal(region.props.hold, true);
      if (panel === 'episodes') assert.equal(region.props.entryRegion, 'watch-episodes');
      else {
        assert.equal(find(tree, 'watch-option-sleep'), undefined); assert.ok(find(tree, 'watch-option-subtitles').props.ref);
        // Asked again until the panel reports focus inside it, which these atoms never do.
        assert.deepEqual([...new Set(h.focused)], ['watch-option-subtitles']);
      }
    } finally {h.unmount();}
  }
});

test('an options row keeps its label beside a long value, and Subtitle style reads its size and background', async () => {
  const h = watchHooks(), registry = createFocusRegistry();
    const {WatchPanelsPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchPanelsPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', {'../../kit/states': {Quiet: ({children}: any) => children}, 
      react: h.react, 'react-native': nativeAtoms, '../../../../../packages/i18n/src': i18n, '../../../../../packages/player-core/src': playerCore,
      '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`}, '../../../../../packages/client-core/src/playback-v1/v1-queue-player': {queueVideoKind: () => undefined},
      '../../../../../packages/client-core/src/subtitles': {subtitleReason: () => ''}, '../../kit/artwork': {Artwork: 'Artwork'}, '../../kit/controls': controlsAtoms,
      '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => registry}, '../../kit/overlays': {Dialog: 'Dialog'}, '../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => true},
      '../../kit/overlays/OverlayHost': {OverlayLayer: {Provider: ({children}: any) => children}, useOverlayLifecycle() {}}, '../../kit/overlays/surface': {PanelBackground: 'PanelBackground'}, '../../kit/Icon': {Icon: 'Icon'}, '../../kit/theme': themed,
      '../../shell/model': {sameAuthority}, './minimize': {minimizeTarget: (dock: any, pressed: any) => dock.local?.expanded ? dock.local.fence : pressed}, './track-identity': {nativeWatchTracks: () => ({subtitlesOff: true})}, './panel-model': {nativeWatchPanelRows: () => ({})}, './subtitle-timing': {nativeWatchSubtitleTiming: () => undefined}, '../../kit/shell/visual': {shellType: () => ({})}}));
    const NativeWatchPanels = (props: any) => {const tree: any = WatchPanelsPage(props); return typeof tree?.type === 'function' ? tree.type(tree.props) : tree;};
  const field = (key: string, label: string, current: string, valueLabel: string) => ({key, label, current, values: [{value: current, label: valueLabel}]});
  const style = {apply: async () => {}, fields: [field('playback.subtitleSize', 'Size', 'medium', 'Medium'), field('playback.subtitleColor', 'Colour', 'white', 'White'),
    field('playback.subtitleBackground', 'Background', 'translucent', 'Translucent'), field('playback.subtitlePosition', 'Position', 'bottom', 'Bottom'), field('playback.subtitleFont', 'Font', 'default', 'Default')]};
  const source: any = {fence, capabilities: {}, queue: {}, playback: {positionSeconds: 0}, effectiveRate: 1};
  const context: any = {source, fence, panelCurrent: () => true, state: {panel: 'options', fence, panelOffset: 0}, renderer: {width: 1920, height: 1080}, layout: {}, runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({})}};
  const options = {subscribe: () => () => {}, getSnapshot: () => ({phase: 'loading'}), load: async () => {}, clear() {}};
  try {
    const tree = h.render(() => NativeWatchPanels({context, options, style, playback: {getSnapshot: () => source}, names: {}, copy: {}, reportError: assert.fail, renderError: assert.fail}));
    const row = find(tree, 'watch-option-style');
    assert.ok(row, 'TV draws Subtitle style as its own row (tv-player #p4)');
    const texts: any[] = [];
    const walk = (node: any) => {if (Array.isArray(node)) node.forEach(walk); else if (node?.props) {if (node.type === 'Text') texts.push(node); walk(node.props.children);}};
    walk(row.props.children);
    const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style ?? {};
    const [label, value] = texts;
    assert.equal(label.props.children, 'player.opt.subtitleStyle');
    assert.equal(flat(label.props.style).flexShrink, 0, 'the label never gives way to its value');
    assert.equal(flat(label.props.style).flex, undefined, 'no zero flex basis on the label');
    assert.equal(value.props.children, 'Medium · Translucent', 'size and background, as drawn');
    assert.equal(value.props.numberOfLines, 1);
    assert.equal(flat(value.props.style).flexShrink, 1, 'a long value shortens instead of squeezing the label');
  } finally {h.unmount();}
});

async function chromeFixture(live = false) {
  const h = watchHooks(), registry = createFocusRegistry(), controls = new NativeWatchControls(true);
  const localFence = live ? playerCore.playbackFence({kind: 'channel', channelKind: 'live-source', channelGeneration: 'reference', playback: fence.playback, sessionId: 'live-session', channelId: 'channel', sourceId: 'input', generation: 1}) : fence;
  const source: any = {fence: localFence, retired: false, subject: {}, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true, subtitleTrack: true},
    playback: {phase: 'ready', intent: 'paused', positionSeconds: 100, duration: 1000, ...(live ? {linear: {name: 'Channel', media: {liveEdgeUs: '200000000'}}} : {})}};
  const liveState = {fence: localFence, offer: {channel: {kind: 'live', number: '1', recordAvailable: true}, programme: {}}};
  const liveActions = {subscribe: () => () => {}, getSnapshot: () => liveState, restoreProof: () => () => true};
  const identity = {title: 'Title', subtitle: [{id: 'episode', role: 'context', text: 'S1 E2'}, {id: 'episode-title', role: 'identity', text: 'Episode name'}]};
  const {NativeWatchChrome} = await loadWatchChrome({'../../kit/useScreenReader': {useScreenReader: () => false}, './landing-store': landingStoreModule, 
    react: h.react, 'react-native': nativeAtoms, 'react-native-svg': svg, 'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'Gesture'}, 'react-native-reanimated': animation(h),
    '../../../../../packages/player-core/src': playerCore, '../../../../../packages/client-core/src/up-next': {upNextCountdown: () => undefined, upNextOffer: () => undefined},
    '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds: (microseconds: string) => Number(microseconds) / 1000000},
    '../../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: () => identity}, '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`},
    '../../../../../packages/i18n/src': i18n, '../../kit/controls': controlsAtoms, '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => registry},
    '../../kit/Icon': {Icon: 'Icon'}, '../../pages/tv/player/GroupPillPage': {TVGroupPill: 'GroupPill'}, '../../kit/theme': themed,
    '../../kit/useMotion': {useMotion: () => ({duration: () => 0, timing: () => ({duration: 0})}), useReducedMotion: () => true}, './controls': {NativeWatchControls},
    '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'}, './useSkipPromptMotion': {useSkipPromptMotion: () => ({value: undefined, interactive: false, bodyStyle: {}, positionStyle: {}})},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined}, '../../kit/player/PlayerUpNext': {PlayerUpNext: 'UpNextCard'}, '../../kit/player/StillWatchingCard': {NativeStillWatchingCard: 'StillWatchingCard'}, '../../kit/artwork': {Artwork: 'Artwork'},
    './live-guide': {emptyLiveGuide: () => ({}), noLiveGuideSubscription: () => () => {}}, './live-actions': {emptyLiveActions: () => ({}), noLiveActionsSubscription: () => () => {}},
    '../../../../../packages/client-core/src/guide/now-next': {nowNext: () => ({})}, '../../../../../packages/client-core/src/playback-messages': {playbackUserMessage: () => ''},
    '../../kit/live/TVMiniGuide': {NativeMiniGuide: 'MiniGuide'}, '../../kit/player/PlayerLiveActions': {PlayerLiveActions: 'LiveActions'}, '../../pages/touch/player/PlayerPage': {PlayerPage: 'PlayerPage'}, '../../pages/touch/player/SidewaysPlayerPage': {SidewaysPlayerPage: 'SidewaysPlayerPage'}, '../../pages/tv/player/PlayerPage': {TVPlayerPage: 'TVPlayerPage'}, '../../kit/player/TVControlLabel': {TVControlLabel: 'Label'}, '../../platform/tv-keys': {useTVKeyEvent() {}},
  });
  controls.source(localFence, {expanded: true, autoHide: false, hiddenByPanel: false, paused: true, scrubbing: false, focusHeld: false});
  const props: any = {source, controls, playback: {getSnapshot: () => source}, width: 1920, height: 1080, compact: false, text: {locale: 'en-US'}, quality: 'Original', subtitle: 'A very long subtitle name', skipBackSeconds: 10, skipForwardSeconds: 30,
    skipModes: {intro: 'off', recap: 'off', credits: 'off'}, reportError: assert.fail, ...(live ? {liveActions, goLive() {}} : {})};
  h.render(() => NativeWatchChrome(props));
  return {h, tree: () => h.flush(), close: () => {h.unmount(); controls.dispose();}};
}

test('TV chrome sends the full identity and focus routes to the player frame', async () => {
  const f = await chromeFixture();
  try {
    const page = find(f.tree(), 'watch-tv-frame').props;
    assert.equal(page.identity.title, 'Title');
    assert.match(page.identity.subtitle, /S1 E2.*Episode name/);
    assert.equal(page.identity.accessory.props.edges.down, 'watch-seek-region');
    assert.equal(page.focus.transport.entry, 'watch-toggle');
    const option = find(page.trailing, 'watch-option-subtitles');
    const value = descendants(option.props.children({focused: true})).find((node: {props: {children: unknown}}) => node.props.children === 'A very long subtitle name');
    assert.equal(flattenStyle(value.props.style).color, 'white');
  } finally {f.close();}
});

test('Live Record/More and Go Live have reciprocal paths to seek and transport without a group pill', async () => {
  const f = await chromeFixture(true);
  try {
    const page = find(f.tree(), 'watch-tv-frame').props;
    const seek = page.scrubber, actions = page.tools, edge = page.timeAction;
    assert.equal(seek.props.stops.up, false); assert.equal(seek.props.edges.up, actions.props.id); assert.equal(actions.props.edges.down, seek.props.id);
    assert.equal(seek.props.edges.down, edge.props.id); assert.equal(edge.props.edges.up, seek.props.id); assert.equal(edge.props.edges.down, 'watch-transport');
    assert.equal(page.focus.transport.edges.up, edge.props.id);
  } finally {f.close();}
});

async function failureModuleFixture(owner = true) {
  const h = watchHooks(), authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'viewer'};
  let route = {revision: 1, authority}, role = owner ? 'owner' : 'member', live = true;
  let source: any = {fence, lease: 'lease', retired: false, dock: {local: {fence, expanded: true}}, capabilities: {retry: true},
    playback: {phase: 'error', error: 'private native diagnostic'}, entry: {id: 'item', title: 'Title', playback: {itemId: 'item'}},
    session: {id: fence.sessionId, itemId: 'item', versionId: 'version', playbackInfo: {route: 'converted', network: 'away'}}, options: {itemId: 'item', versions: [{id: 'version'}, {id: 'alternative'}]}};
  let player: any; const captures: any[] = [], versions: any[] = [], retries: any[] = [];
  const context: any = {current: () => live, authority: () => authority, session: () => ({viewer: {...authority, authority: 'local', role}}), api: {}, subscribeAuthority: () => () => {},
    navigation: {getSnapshot: () => route, subscribe: () => () => {}}, playback: {getSnapshot: () => source, subscribe: () => () => {}, retry: async (...args: unknown[]) => {retries.push(args);}}};
  const {createNativeWatchModule} = await screenModule(new URL('../src-next/shell/watch-module.tsx', import.meta.url), stubsFrom('screens/watch', 'shell', {
    react: h.react, 'react-native': {Platform: {isTV: true}}, '../settings-live/group-port': {groupPort: () => undefined, subscribeGroupPort: () => () => {}}, '../../platform/device-settings': {},
    '../../../../../packages/client-core/src/audiobook-preferences': {}, '../../../../../packages/player-core/src': playerCore, '../../../../../packages/i18n/src': i18n, '../../../../../packages/client-core/src/playback-v1/quality': {},
    '../../shell/watch-factory': {createNativeWatchScreens: (ports: any) => {player = ports.player; return {watch: {}, dispose() {}, capture: (entry: any, current: () => boolean) => {const value = {entry, current}; captures.push(value); return value;}, versions: async (...args: unknown[]) => {versions.push(args);}};}},
    '../../kit/player/PlaybackInfoPanel': {playbackInfoWords: () => ({network: (value: string) => value})}, '../../pages/shared/player/WatchPanelsPage': {}, './panel-options': {NativeWatchPanelOptions: class {dispose() {}}}, '../../shell/model': {sameAuthority},
    './minimize': {minimizeTarget: (dock: any, pressed: any) => dock.local?.expanded ? dock.local.fence : pressed}, './track-identity': {}, '../../shell/channel-route': {}, './live-guide': {NativeTVLiveGuide: class {dispose() {}}}, './live-actions': {NativeTVLiveActions: class {dispose() {}}}, '../../kit/player/LiveActionPanels': {},
    '../../kit/player/PlaybackFailed': {NativePlaybackFailed: 'Failure'}, '../../kit/player/HandheldPlaybackFailed': {}, '../../kit/player/WatchPostPlay': {}, '../../platform/device-platform': {}, './panel-names': {}, '../../platform/server-preferences': {},
    '../../../../../packages/client-core/src/presentation/browse-toolbar': {}, './system-media': {bindNativeVideoSystemMedia: () => () => {}}, './post-play-navigation': {nativePostPlayNavigation},
    '../../../../../packages/client-core/src/playback-messages': {playbackUserMessage: () => 'Public playback message'}, '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`},
    '../../kit/states/DetailsPanel': {DetailsPanel: 'DetailsPanel'}, '../../platform/playback/subtitle-style-choices': {nativeSubtitleStyleKeys, nativeSubtitleStyleValue},
  }));
  const module = createNativeWatchModule(context, {title: {owner, reportError: assert.fail}, openVersions() {}, beginVersions() {}, startVersion: async () => {}});
  const failure = {fence, sessionId: fence.sessionId, positionSeconds: 12};
  return {captures, versions, retries, draw: () => player.failed({runtime: {reportError: assert.fail}}, failure, true), actionable: () => player.failureAction({}, failure),
    source: () => source, change: (next: any) => {source = next;}, revoke: () => {role = 'member';}, route: () => {route = {...route, revision: 2};}, retire: () => {live = false;}, close: () => module.dispose()};
}

test('module exposes owner facts and actual alternate versions, without making ownership a version requirement', async () => {
  for (const owner of [true, false]) {
    const f = await failureModuleFixture(owner);
    try {
      const props = f.draw().props; assert.equal(typeof props.retry, 'function'); assert.equal(typeof props.differentVersion, 'function'); assert.equal(!!props.details, owner);
      if (owner) {const panel = props.details(); assert.equal(panel.type, 'DetailsPanel'); assert.equal(panel.props.facts[0].value, 'Public playback message'); assert.deepEqual(panel.props.facts.map((row: any) => row.id), ['reason', 'position', 'delivery', 'network']);}
      props.differentVersion(); assert.equal(f.versions.length, 1); assert.equal(f.versions[0][1], 'version'); assert.equal(f.captures[0].entry.id, 'item');
      f.change({...f.source(), playback: {phase: 'ready'}, fence: {...fence, generation: 2}});
      assert.equal(f.captures[0].current(), true, 'the chosen version may change its own phase and output while the original host stays open');
      props.differentVersion(); assert.equal(f.versions.length, 1, 'the retained failure button cannot open for the replacement');
      f.route(); assert.equal(f.captures[0].current(), false);
    } finally {f.close();}
  }
});

test('failure facts retire immediately when owner rights or the original route retire', async () => {
  const f = await failureModuleFixture();
  try {const details = f.draw().props.details; assert.ok(details()); f.revoke(); assert.equal(details(), null); f.route(); assert.equal(details(), null);}
  finally {f.close();}
});

test('failure bar edges follow real recovery actions and no invented alternate is offered', async () => {
  const f = await failureModuleFixture(false);
  try {
    f.change({...f.source(), capabilities: {retry: false}}); assert.equal(f.actionable(), true, 'the real version action remains reachable without Retry');
    f.change({...f.source(), options: {itemId: 'item', versions: [{id: 'version'}]}}); assert.equal(f.draw().props.differentVersion, undefined); assert.equal(f.actionable(), false);
    f.change({...f.source(), options: {itemId: 'item', versions: [{id: 'version'}, {id: 'alternative'}, {id: 'alternative'}]}}); assert.equal(f.draw().props.differentVersion, undefined);
    f.change({...f.source(), entry: undefined}); assert.equal(f.draw().props.differentVersion, undefined, 'a channel or missing entry cannot invent a version target');
  } finally {f.close();}
});

test('while a phone or tablet drags, the card above the knob shows the picture there and its time; with no picture the time bubble stays', async () => {
  const h = watchHooks();
  const {NativeScrubPreview} = await screenModule(new URL('../src-next/kit/player/TrickplayStrip.tsx', import.meta.url), {
    react: h.react, 'react-native': {...nativeAtoms, Image: 'Image', StyleSheet: {absoluteFill: {}, create: (value: unknown) => value}}, 'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Rect: 'Rect', Stop: 'Stop'},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (seconds: number) => `t${seconds}`}, '../theme': themed, '../shell/visual': {shellType: () => ({})}, './parts': {PlayerFilmstrip: 'Filmstrip'}, '@portico/design': {frameSpec: {player: {filmstrip: {small: {width: 256, height: 144}, large: {width: 480, height: 270}}}}},
    '../../screens/watch/trickplay-frame': await import('../src-next/screens/watch/trickplay-frame.ts'),
  });
  const set = {id: 's', sourceId: 'src', sourceRevision: 'r', width: 3200, height: 1800, tileWidth: 320, tileHeight: 180, columns: 10, rows: 10, intervalSeconds: 10, durationSeconds: 1000,
    sourceOffsetSeconds: 0, tileCount: 1, frameCount: 100, stale: false, revision: 'r', tilesUrl: '/v1/items/i/trickplay/s/tiles', thumbnailsUrl: ''};
  const draw = (props: Record<string, unknown>) => {h.render(() => NativeScrubPreview({seconds: 125, left: 160, fallback: 'Bubble', ...props})); return h.flush();};
  try {
    const card = draw({set, artwork: (path: string) => ({uri: `https://server${path}`, cacheKey: path, headers: {Authorization: 'Bearer x'}})});
    assert.equal(card.props.testID, 'scrub-preview');
    assert.equal(flattenStyle(card.props.style).width, 178); assert.equal(flattenStyle(card.props.style).height, 100);
    const imageOf = (tree: any) => {const picture = descendants(tree).find((node: any) => typeof node.type === 'function'); return descendants(picture.type(picture.props)).find((node: any) => node.type === 'Image');};
    const image = imageOf(card);
    assert.equal(image.props.source.uri, 'https://server/v1/items/i/trickplay/s/tiles/0.jpg');
    assert.deepEqual(image.props.source.headers, {Authorization: 'Bearer x'}, 'the sheet is read with the authority\'s own headers');
    assert.ok(descendants(card).some((node: any) => node.type === 'Text' && node.props.children === 't125'), 'its time sits on the picture');
    const local = draw({set: {...set, tileUrls: ['file:///d/extras/trickplay-0']}, artwork: () => assert.fail('a downloaded sheet never goes through the server resolver')});
    assert.equal(imageOf(local).props.source.uri, 'file:///d/extras/trickplay-0');
    assert.equal(draw({set: null}), 'Bubble', 'no preview set: the plain time bubble');
    assert.equal(draw({set, artwork: undefined}), 'Bubble', 'no artwork resolver for a server sheet: the time bubble, never a broken picture');
    assert.equal(flattenStyle(card.props.style).left, 160); assert.equal(flattenStyle(card.props.style).marginLeft, -89, 'centred on the point it is given');
  } finally {h.unmount();}
});

test('the phone scrub card stays whole inside a 390-wide timeline at both ends', async () => {
  const {scrubCardCentre} = await import('../src-next/screens/watch/trickplay-frame.ts');
  for (const fraction of [0, 0.01, 0.5, 0.99, 1]) {
    const centre = scrubCardCentre(fraction, 390);
    assert.ok(centre - 89 >= 0 && centre + 89 <= 390, `${fraction}: ${centre}`);
  }
  assert.equal(scrubCardCentre(0.5, 390), 195, 'over the knob in the middle');
  assert.equal(scrubCardCentre(0, 390), 89); assert.equal(scrubCardCentre(1, 390), 301);
  assert.equal(scrubCardCentre(0.9, 1200), 1080, 'a wide timeline keeps it over the knob');
  assert.equal(scrubCardCentre(0.3, 150), 75, 'a timeline narrower than the card centres it');
});

test('a phone drag gives the scrub card the session\'s preview set, clamped to the timeline; with no set it falls back to the time bubble', async () => {
  for (const offered of [true, false]) {
    const f = await timelineFixture();
    const handlers: Record<string, (event: any, success?: boolean) => void> = {};
    try {
      const set = {id: 's', tileWidth: 320, tileHeight: 180, columns: 10, rows: 10, intervalSeconds: 10, durationSeconds: 1000, sourceOffsetSeconds: 0, tileCount: 1, frameCount: 100};
      let reads = 0;
      f.props.tv = false; f.props.playback.trickplay = async () => {reads++; return offered ? set : null;};
      f.draw();
      // Record the pan handlers the timeline installs, then measure a 390-wide phone timeline.
      const root = f.tree();
      const view = root.props.children; view.props.onLayout({nativeEvent: {layout: {width: 390}}});
      Object.assign(handlers, (globalThis as any).__w1PanHandlers ?? {});
      assert.ok(handlers.onBegin, 'the timeline installs its pan handlers');
      handlers.onBegin({x: 388}); f.draw(); await new Promise(resolve => setImmediate(resolve)); f.draw();
      const card = descendants(f.tree()).find((node: any) => node.type === 'ScrubPreview');
      assert.ok(card, 'dragging draws the scrub card');
      assert.equal(reads, 1, 'the set is read once, when the drag starts');
      if (offered) assert.equal(card.props.set, set, 'the card gets the session\'s preview set'); else assert.equal(card.props.set, null, 'no set: the card falls back to its time bubble');
      assert.ok(card.props.fallback, 'the time bubble is its fallback');
      assert.equal(card.props.left, 301, 'near the end the card is kept whole inside the 390 timeline');
    } finally {f.close(); delete (globalThis as any).__w1PanHandlers;}
  }
});

test('usePostPlay switches titles while mounted without disposing its DetailService and disposes once on unmount', async () => {
  const h = watchHooks();
  const selects: {libraryId: string; itemId: string}[] = [];
  let cancels = 0;
  let disposes = 0;
  let instances = 0;
  class StrictDetailService {
    disposed = false;
    constructor() {instances++;}
    getSnapshot = () => ({phase: 'ready', data: null});
    subscribe = () => () => {};
    select(target: {libraryId: string; itemId: string}) {
      if (this.disposed) throw new Error('Detail service is disposed.');
      selects.push(target);
      return Promise.resolve();
    }
    cancel() {
      if (this.disposed) throw new Error('Detail service is disposed.');
      cancels++;
    }
    dispose() {this.disposed = true; disposes++;}
  }
  const {usePostPlay} = await screenModule(new URL('../src-next/pages/shared/player/usePostPlay.ts', import.meta.url), {
    react: h.react, '../../../../../../packages/i18n/src': i18n,
    '../../../../../../packages/client-core/src/detail': {DetailService: StrictDetailService},
    '../../../shell/freshness': {viewerQueriesFor: () => ({})},
  });
  const api: any = {};
  const scope: any = {serverId: 'srv-1', viewerId: 'viewer-1'};
  const requestId = async () => 'req-1';
  const entryA: any = {id: 'ep-1', libraryId: 'lib-tv', title: 'Episode 1'};
  const entryB: any = {id: 'ep-2', libraryId: 'lib-tv', title: 'Episode 2'};
  const entryNoLib: any = {id: 'ep-3', title: 'Episode 3'};
  let currentEntry = entryA;
  let renderTick = 0;
  const draw = () => {
    renderTick++;
    h.render(() => usePostPlay({
      entry: currentEntry, api, scope, requestId,
      artwork: () => undefined,
      current: () => renderTick > 0,
      reportError: assert.fail,
    }));
  };
  try {
    draw();
    assert.equal(instances, 1);
    assert.equal(disposes, 0);
    assert.deepEqual(selects, [{libraryId: 'lib-tv', itemId: 'ep-1'}]);

    // Callback identity churn alone must not dispose or re-select.
    draw();
    assert.equal(disposes, 0);
    assert.deepEqual(selects, [{libraryId: 'lib-tv', itemId: 'ep-1'}]);

    // Deep-linking to another title while Finished/PostPlay is mounted must not throw "Detail service is disposed."
    currentEntry = entryB;
    draw();
    assert.equal(instances, 1);
    assert.equal(disposes, 0);
    assert.deepEqual(selects, [{libraryId: 'lib-tv', itemId: 'ep-1'}, {libraryId: 'lib-tv', itemId: 'ep-2'}]);

    // An entry without a libraryId cancels in-flight detail reads without disposing the service.
    currentEntry = entryNoLib;
    draw();
    assert.equal(disposes, 0);
    assert.equal(cancels, 1);
  } finally {
    h.unmount();
  }
  assert.equal(disposes, 1, 'unmounting disposes the DetailService exactly once');
});


