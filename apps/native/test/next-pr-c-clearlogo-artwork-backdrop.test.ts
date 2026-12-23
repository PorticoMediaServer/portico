// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import * as design from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import * as kitModel from '../../../packages/client-core/src/presentation/kit-model';
import * as kitText from '../../../packages/client-core/src/presentation/kit-model/text';
import * as errors from '../../../packages/client-core/src/presentation/errors';
import {createTheme, nativeType, textLines} from '../src-next/kit/theme.ts';
import {createTVBackdropStore} from '../src-next/shell/tv-backdrop.ts';
import {NativeTitleController} from '../src-next/screens/watch/title-controller.ts';
import {createFabricHookHost, act} from './helpers/fabric-hooks.mjs';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style ?? {};
const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node && typeof node === 'object' && 'props' in node
    ? [node, ...nodes(node.props?.children)]
    : [];

test('Lockup hasMidWordSplit prevents 4-step shrink on Android/Vega stripped-space wraps and tenFoot uses 10-foot rungs', async () => {
  const h = hooks(), theme = createTheme({isTV: true, width: 1920});
  const mod = await screenModule(new URL('../src-next/kit/layout/Lockup.tsx', import.meta.url), {
    react: h.react, 'react-native': {Text: 'Text', StyleSheet: {flatten: flat}}, '@portico/design': design,
    '../theme': {nativeType, useTheme: () => theme}, './types': {},
  });

  // Proper 10-foot scale rungs: no accidental handheld 64/58 rungs.
  assert.deepEqual(mod.titleSizes('tenFoot'), [100, 84, 72, 62, 44]);
  assert.equal(mod.hasMidWordSplit('Abbott Elementary', [{text: 'Abbott'}, {text: 'Elementary'}]), false);
  assert.equal(mod.hasMidWordSplit('Percy Jackson and the Olympians', [{text: 'Percy Jackson and'}, {text: 'the Olympians'}]), false);
  assert.equal(mod.hasMidWordSplit('Supercalifragilistic', [{text: 'Supercalifragil'}, {text: 'istic'}]), true);

  // Calling onTextLayout with Android/Fire TV/Vega lines (no trailing spaces) never shrinks "Abbott Elementary".
  let tree = h.render(() => mod.Lockup({title: 'Abbott Elementary', size: 100}));
  assert.equal(flat(tree.props.style).fontSize, 100);
  tree.props.onTextLayout({nativeEvent: {lines: [{text: 'Abbott'}, {text: 'Elementary'}]}});
  tree = h.render(() => mod.Lockup({title: 'Abbott Elementary', size: 100}));
  assert.equal(flat(tree.props.style).fontSize, 100, 'wrapped lines at word boundary never trigger shrink cascade');
});

test('HeroTitleLogo stays non-focusable on TV and falls back to Lockup after the 4500 ms safety timeout when onReady never arrives', async () => {
  const timers = new Map<number, {fn: () => void; ms: number}>();
  let nextId = 0;
  const origSetTimeout = globalThis.setTimeout, origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {const id = ++nextId; timers.set(id, {fn, ms}); return id as never;}) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {timers.delete(id);}) as typeof clearTimeout;
  try {
    const theme = createTheme({isTV: true, width: 1920});
    const mod = await screenModule(new URL('../src-next/kit/layout/HeroTitleLogo.tsx', import.meta.url), {
      react: {...React, default: React},
      'react-native': {StyleSheet: {create: (s: any) => s}, View: 'View'},
      '../artwork': {Artwork: 'Artwork'},
      '../theme': {useTheme: () => theme, textLines},
      './Lockup': {Lockup: 'Lockup'},
    });
    const logo = {uri: 'https://example.test/v1/images/abc', cacheKey: 'abc'};
    let tree: any;
    const host = createFabricHookHost(() => {tree = mod.HeroTitleLogo({title: 'Abbott Elementary', logo});});
    await host.mount();
    await act(() => {});
    try {
      const all = nodes(tree);
      assert.equal(all.some(n => n.type === 'Lockup'), false, 'zero Lockup flash while clearlogo loads');
      const artwork = all.find(n => n.type === 'Artwork')!;
      assert.equal(artwork.props.alt, undefined, 'TV HeroTitleLogo omits Image alt so Android TV ImageView never steals focus');
      assert.equal(all.some(n => n.props?.accessible === true), false, 'TV HeroTitleLogo wrapper is non-accessible/non-focusable');
      assert.equal(timers.size, 1);
      const pending = [...timers.values()][0]!;
      assert.equal(pending.ms, 4500);
      await act(() => pending.fn());
      assert.equal(nodes(tree).some(n => n.type === 'Lockup'), true, 'falls back to Lockup after 4500 ms timeout');
      assert.equal(nodes(tree).some(n => n.type === 'Artwork'), false);
    } finally {
      await host.unmount();
    }
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('PreviewText renders text immediately on Frame 0 with native numberOfLines clamp (zero blank-line jump)', async () => {
  const h = hooks();
  const {PreviewText} = await screenModule(new URL('../src-next/kit/layout/PreviewText.tsx', import.meta.url), {
    react: h.react, 'react-native': {Text: 'Text', View: 'View'}, '../theme': {textLines},
  });
  const text = 'A group of dedicated teachers navigate the Philadelphia public school system.';
  const tree = h.render(() => PreviewText({text, lines: 2, style: {fontSize: 24}}));
  const visibleText = tree.props.children[0];
  assert.equal(visibleText.props.children[0], text, 'renders text immediately on Frame 0');
  assert.equal(visibleText.props.numberOfLines, 2, 'natively clamped to requested lines before onTextLayout resolves');
});

test('Artwork keeps pictureSource and resizeMode strictly immutable across onLoad (single decode max) and skips JS fade on lite', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  let lite = false;
  let timings = 0;
  const slot = {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}};
  const {Artwork} = await screenModule(new URL('../src-next/kit/artwork/Artwork.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      View: 'View', Image: 'Image', PixelRatio: {get: () => 1},
      StyleSheet: {absoluteFillObject: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, create: (s: any) => s},
      Animated: {
        View: 'AnimatedView',
        Value: class {constructor(public value: number) {} stopAnimation() {} setValue(v: number) {this.value = v;}},
        timing: () => {timings++; return {start(done?: any) {done?.({finished: true});}};},
      },
    },
    '../../platform/ArtworkPipeline': {
      sizedUri: (uri: string) => `${uri}?size=large`,
      useArtworkPlacement: () => null,
      useArtworkSlot: () => slot,
    },
    '../../platform/artwork-arrival': {artworkArrivalScreen: () => ({register: () => ({ready(fn: () => void) {fn();}, move() {}, retire() {}})})},
    '../theme': {useTheme: () => theme, textLines},
    '../useMotion': {useReducedMotion: () => false, useLiteEffects: () => lite},
    '../../../../../packages/client-core/src/artwork/index': {artworkDescriptor: () => undefined},
    './model': await import('../src-next/kit/artwork/model.ts'),
    './Picture': {Picture: 'Picture'},
  });

  // Undescribed /v1/images/{hash} URL with custom hero position {x: 0.5, y: 0.3}.
  const source = {uri: 'https://server.test/v1/images/' + 'a'.repeat(64), cacheKey: 'bd-1'};
  let outerTree: any;
  const outerHost = createFabricHookHost(() => {
    outerTree = Artwork({source, width: 1500, height: 900, fit: 'cover', position: {x: 0.5, y: 0.3}, shimmer: false});
  });
  await outerHost.mount();
  await act(() => {});
  const scheduled = nodes(outerTree).find(n => typeof n.type === 'function')!;
  let innerTree: any;
  const innerHost = createFabricHookHost(() => {innerTree = scheduled.type(scheduled.props);});
  await innerHost.mount();
  await act(() => {});
  try {
    const before = nodes(innerTree).find(n => n.type === 'Picture')!;
    const sourceBefore = before.props.source;
    assert.equal(before.props.resizeMode, 'cover');
    assert.deepEqual([sourceBefore.width, sourceBefore.height], [1500, 900]);

    // Fire onLoad with 1920x1080 natural dimensions (would previously mutate source -> 1600x900 and flip resizeMode -> 'stretch'!).
    await act(() => before.props.onLoad({nativeEvent: {source: {width: 1920, height: 1080}}}));
    const after = nodes(innerTree).find(n => n.type === 'Picture')!;
    assert.strictEqual(after.props.source, sourceBefore, 'pictureSource reference MUST remain immutable across onLoad');
    assert.equal(after.props.resizeMode, 'cover', 'resizeMode MUST NOT flip from cover to stretch on onLoad');
    assert.equal(timings, 1);
  } finally {
    await innerHost.unmount();
    await outerHost.unmount();
  }

  // On motion.lite (Vega 1 GiB sticks): zero JS-thread Animated.timing fade on arrival.
  lite = true;
  timings = 0;
  let liteOuterTree: any;
  const liteOuterHost = createFabricHookHost(() => {liteOuterTree = Artwork({source, width: 1500, height: 900, shimmer: false});});
  await liteOuterHost.mount();
  await act(() => {});
  const liteScheduled = nodes(liteOuterTree).find(n => typeof n.type === 'function')!;
  let liteInnerTree: any;
  const liteInnerHost = createFabricHookHost(() => {liteInnerTree = liteScheduled.type(liteScheduled.props);});
  await liteInnerHost.mount();
  await act(() => {});
  try {
    const pic = nodes(liteInnerTree).find(n => n.type === 'Picture')!;
    await act(() => pic.props.onLoad({nativeEvent: {source: {width: 1920, height: 1080}}}));
    assert.equal(timings, 0, 'lite tier skips JS-thread Animated.timing completely');
  } finally {
    await liteInnerHost.unmount();
    await liteOuterHost.unmount();
  }
});

test('Surfaces AmbientArt on motion.lite skips RNCMaskedView, spans full-width sharp art with static SVG LinearGradient scrims, and skips fallback fade for cached backdrops', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  let lite = true;
  let timings = 0;
  const durationArgs: boolean[] = [];
  const mod = await screenModule(new URL('../src-next/kit/artwork/Surfaces.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      View: 'View', StyleSheet: {absoluteFillObject: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, create: (s: any) => s},
      Animated: {
        View: 'AnimatedView',
        Value: class {constructor(public value: number) {} stopAnimation() {} setValue(v: number) {this.value = v;}},
        timing: () => {timings++; return {start() {}};},
      },
    },
    'react-native-reanimated': {default: {View: 'ReanimatedView'}},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Mask: 'Mask', RadialGradient: 'RadialGradient', Rect: 'Rect', Stop: 'Stop'},
    '../theme': {useTheme: () => theme, textLines},
    '../useMotion': {useReducedMotion: () => false, useLiteEffects: () => lite},
    '../dev-observation': {useNativeObservation() {}},
    '../../platform/ArtworkAlphaMask': {ArtworkAlphaMask: 'ArtworkAlphaMask'},
    './Artwork': {Artwork: 'Artwork'},
    './model': {artworkArrivalDuration: (_req: any, std: number, _red: boolean, cached: boolean) => {durationArgs.push(cached); return cached ? 0 : std;}},
  });

  const art = {uri: 'https://example.test/bd', cacheKey: 'bd'};
  const ambient = {uri: 'https://example.test/amb', url: '/amb', cacheKey: 'amb', variant: 'ambient-v1', version: 'a'.repeat(64), maxEdge: 64};

  // Lite tier maskedHero -> 0 ArtworkAlphaMask (avoids Vega RNCMaskedView ANR), full-width sharp layer (zero left seam),
  // static dual-LinearGradient <Svg> (zero <Mask>, zero CSS linear-gradient), transparent fallback, and zero fallback fade.
  let tree: any;
  const host = createFabricHookHost(() => {tree = mod.AmbientArt({source: ambient, foreground: art, treatment: 'hero', width: 1920, height: 1080});});
  await host.mount();
  await act(() => {});
  try {
    const all = nodes(tree);
    assert.equal(all.filter(n => n.type === 'ArtworkAlphaMask').length, 0, 'lite tier mounts zero RNCMaskedView instances');
    const sharpArtwork = all.find(n => n.type === 'Artwork' && n.props.source === art)!;
    assert.equal(sharpArtwork.props.width, 1920, 'lite hero sharp backdrop spans full 1920px width (zero vertical left edge)');
    assert.equal(sharpArtwork.props.height, Math.round(1080 * 0.82), 'lite hero sharp backdrop matches 82% bottom dissolve height');
    const scrimEl = all.find(n => typeof n.type === 'object' && typeof n.type?.type === 'function')!;
    let scrimTree: any;
    const scrimHost = createFabricHookHost(() => {scrimTree = scrimEl.type.type(scrimEl.props);});
    await scrimHost.mount();
    await act(() => {});
    try {
      const scrimNodes = nodes(scrimTree);
      assert.equal(scrimNodes.some(n => n.type === 'Svg'), true, 'lite hero uses native Svg scrims');
      assert.equal(scrimNodes.some(n => n.type === 'Mask'), false, 'lite hero avoids unsupported SVG <Mask>');
      const gradients = scrimNodes.filter(n => n.type === 'LinearGradient');
      assert.deepEqual(gradients.map(g => g.props.id), ['lite-tv-left', 'lite-tv-bottom']);
    } finally {
      await scrimHost.unmount();
    }
    const fallbackView = all.find(n => n.type === 'AnimatedView')!;
    assert.equal(flat(fallbackView.props.style).backgroundColor, 'transparent', 'lite hero fallback stays transparent over StandardBackdrop');
    const ambientArt = all.find(n => n.type === 'Artwork' && n.props.sized === true)!;
    await act(() => ambientArt.props.onReady(ambient, false));
    assert.equal(timings, 0, 'lite tier skips JS-thread fallback Animated.timing');
  } finally {
    await host.unmount();
  }

  // Lite tier wash-only hero (e.g. showBackdrops === false) -> zero RNCMaskedView and full-canvas wash.
  let washOnlyTree: any;
  const washOnlyHost = createFabricHookHost(() => {washOnlyTree = mod.AmbientArt({source: ambient, treatment: 'hero', width: 1920, height: 1080});});
  await washOnlyHost.mount();
  await act(() => {});
  try {
    const washNodes = nodes(washOnlyTree);
    assert.equal(washNodes.filter(n => n.type === 'ArtworkAlphaMask').length, 0, 'lite wash-only hero mounts zero RNCMaskedView');
  } finally {
    await washOnlyHost.unmount();
  }

  // Cover treatment without an image (e.g. GenreTile) sits on raised card surface instead of sinking into page ink.
  let coverTree: any;
  const coverHost = createFabricHookHost(() => {coverTree = mod.AmbientArt({palette: {first: '#225577', second: '#225577'}, treatment: 'cover', width: 174, height: 84});});
  await coverHost.mount();
  await act(() => {});
  try {
    const fallbackView = nodes(coverTree).find(n => n.type === 'AnimatedView')!;
    assert.equal(flat(fallbackView.props.style).backgroundColor, theme.colors.raised, 'imageless cover cards use raised surface over ink');
  } finally {
    await coverHost.unmount();
  }

  // Full tier with cached ambient -> passes cached=true and skips fallback fade animation (timings === 0).
  lite = false;
  timings = 0;
  durationArgs.length = 0;
  let fullTree: any;
  const fullHost = createFabricHookHost(() => {fullTree = mod.AmbientArt({source: ambient, foreground: art, treatment: 'hero', width: 1920, height: 900});});
  await fullHost.mount();
  await act(() => {});
  try {
    const masks = nodes(fullTree).filter(n => n.type === 'ArtworkAlphaMask');
    assert.equal(masks.length, 2);
    assert.equal(masks[0]!.props.width, 1920, 'passes explicit width to ArtworkAlphaMask');
    assert.equal(masks[0]!.props.height, 900, 'passes explicit height to ArtworkAlphaMask');
    const ambientArt = nodes(fullTree).find(n => n.type === 'Artwork' && n.props.sized === true)!;
    await act(() => ambientArt.props.onReady(ambient, true));
    assert.deepEqual(durationArgs, [true], 'passes cached=true cleanly to artworkArrivalDuration');
    assert.equal(timings, 0, 'cached backdrop does not run fallback Animated.timing fade');
  } finally {
    await fullHost.unmount();
  }
});

test('TVBackdropStore maintains 0 ms Home/Library -> Detail identity continuity and respects route > base > home precedence', () => {
  const store = createTVBackdropStore();
  let notifications = 0;
  const off = store.subscribe(() => {notifications++;});
  try {
    store.publish('home', {artPath: '/v1/images/percy', showBackdrops: true, visible: true});
    const homeSnap = store.getSnapshot();
    assert.equal(homeSnap?.artPath, '/v1/images/percy');
    assert.equal(store.hasLayer('route'), false);

    // Detail opens with identical artPath -> resolved snapshot stays referentially identical (zero re-decode / zero fade!).
    const beforeCount = notifications;
    store.publish('route', {artPath: '/v1/images/percy', showBackdrops: true, dimmed: false, visible: true});
    assert.equal(store.hasLayer('route'), true);
    assert.strictEqual(store.getSnapshot(), homeSnap, 'matching artPath across Home -> Detail keeps identical backdrop snapshot');
    assert.equal(notifications, beforeCount + 1, 'hasLayer(route) subscribers still update');

    // Folding TitleFrame publishes dimmed=true.
    store.publish('route', {artPath: '/v1/images/percy', showBackdrops: true, dimmed: true, visible: true});
    assert.equal(store.getSnapshot()?.dimmed, true);

    // Returning Back clears route -> restores Home with identical artPath.
    store.clear('route');
    assert.equal(store.hasLayer('route'), false);
    assert.equal(store.getSnapshot()?.artPath, '/v1/images/percy');
    assert.equal(store.getSnapshot()?.dimmed, false);

    // Switching to Library Discover overrides Home; switching to Library Grid hides backdrop without leaking Home's backdrop.
    store.publish('base', {artPath: '/v1/images/andor', showBackdrops: true, topScrim: true, visible: true});
    assert.equal(store.getSnapshot()?.artPath, '/v1/images/andor');
    assert.equal(store.getSnapshot()?.topScrim, true);
    store.publish('base', {artPath: undefined, showBackdrops: false, topScrim: false, visible: false});
    assert.equal(store.getSnapshot()?.artPath, undefined, 'Library grid tab never leaks Home backdrop');
  } finally {
    off();
  }
});

test('useTitle treats phase=idle as loading on Frame 0 and unifies backdropUrl ?? stillUrl ?? posterUrl fallback', async () => {
  const h = hooks();
  const {useTitle} = await screenModule(new URL('../src-next/pages/shared/title/useTitle.ts', import.meta.url), {
    react: h.react,
    '../../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../../../../../../packages/client-core/src/presentation/kit-model/text': kitText,
    '../../../../../../packages/client-core/src/presentation/errors': errors,
    '../../../../../../packages/i18n/src': {defaultI18n},
  });
  const entry = {id: 'ep1', kind: 'episode', title: 'Pilot', libraryId: 'tv', stillUrl: '/v1/images/ep-still'} as any;
  const noop = () => Promise.resolve();
  const controller = {
    subscribe: () => () => {},
    getSnapshot: () => ({entry, retired: false, workspace: {phase: 'idle', data: null, error: null}, place: {tab: 'episodes'}, related: {}, recommendationRows: []}),
    open: noop, play: noop, remember() {}, moreCredits: noop, personal: noop, tab() {}, moreRelated() {},
    detail: {refresh: noop}, workspace: {retry: noop},
    episode: {subscribe: () => () => {}, getSnapshot: () => ({phase: 'idle'}), open() {}, close() {}, play: noop, personal: noop, retry() {}},
    pageLease: () => undefined, season: noop, group: noop, hideWatched: noop, moreSeasons: noop, moreEpisodes: noop,
    setShowMyList: noop, playSeason: noop, markSeason: noop,
  };
  const view = h.render(() => useTitle({
    controller, text: {t: defaultI18n.t, locale: 'en-US'},
    artwork: (path?: string) => path ? {uri: path, cacheKey: path} : undefined,
    ambient: (path?: string) => path ? {uri: path, cacheKey: path} : undefined,
    back() {}, navigate() {}, more() {}, reportError() {}, renderError: () => null, aboutLabel: 'About',
  }));
  assert.deepEqual(view.state, {kind: 'loading'}, 'Frame 0 idle phase reports loading=true (no loading=false -> loading=true jump)');
  assert.equal(view.art.path, '/v1/images/ep-still', 'falls back to stillUrl when backdropUrl is absent');
});

test('NativeTitleController skips duplicate GET /v1/items/{showId} when workspace show already includes state.inList', async () => {
  const requests: string[] = [];
  const api: any = {
    request: async (path: string) => {
      requests.push(path);
      return {};
    },
  };
  const controller = new NativeTitleController({
    entry: {id: 'show-1', kind: 'show', title: 'Abbott Elementary', libraryId: 'tv'} as any,
    api,
    scope: {serverId: 'srv-1', viewerId: 'viewer-1'},
    authority: {serverId: 'srv-1', viewerFence: 'v1'} as any,
    current: () => ({serverId: 'srv-1', viewerFence: 'v1'} as any),
    subscribeCurrent: () => () => {},
    requestId: async () => 'req-1',
    playback: {start: async () => {}},
  });
  try {
    // Stub workspace.select to populate show with embedded state.inList.
    const showData: any = {
      scope: {serverId: 'srv-1', libraryId: 'tv'},
      show: {id: 'show-1', libraryId: 'tv', title: 'Abbott Elementary', libraryKind: 'tv', providerMatchStatus: '', state: {inList: true, watched: false, favorite: false}},
      seasons: [], seasonTotalCount: 0, nextSeasonCursor: '', groups: [],
      selected: {seasonId: null},
      episodes: {sections: []},
      settings: {hideSeasons: false, absoluteNumbering: false, ranges: false, newestFirst: false, revision: 0},
    };
    (controller.workspace as any).select = async () => {
      (controller.workspace as any).getSnapshot = () => ({
        phase: 'ready', data: showData, route: {libraryId: 'tv', showId: 'show-1'},
        pagination: {cursor: null, history: [], nextCursor: null, canPrevious: false},
        seasonPagination: {cursor: null, history: [], nextCursor: null, canPrevious: false},
        anchor: {expandedEpisodeId: null, focusedEpisodeId: null, scrollOffset: 0}, error: null,
      });
    };
    await controller.open();
    assert.equal(controller.getSnapshot().showState?.watchlisted, true, 'reads My List state directly from workspace show');
    assert.equal(requests.some(path => path.includes('/v1/items/show-1') && !path.includes('/related')), false, 'does not fire duplicate readShowState GET /v1/items/{showId}');
  } finally {
    controller.dispose();
  }
});

test('TV TitleFrame tightens clearlogo maxHeight to 160px, keeps actionsId stable across title arrival, and uses native 2-line Text synopsis', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const shared = (v: unknown) => ({value: v});
  const {TitleFrame} = await screenModule(new URL('../src-next/kit/frames/TitleFrame.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      ScrollView: 'ScrollView',
      StyleSheet: {absoluteFill: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, flatten: flat},
      TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text',
      View: 'View',
      useWindowDimensions: () => ({width: 1920, height: 1080}),
    },
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (v: unknown) => React.useRef(shared(v)).current,
      withTiming: (v: unknown) => v,
    },
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': design,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../layout/PreviewText': {PreviewText: 'PreviewText'},
    '../controls/Button': {Button: 'Button'},
    '../controls/ActionRow': {ActionRow: 'ActionRow'},
    '../controls/Tabs': {Tabs: 'Tabs'},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Chip': {Chip: 'Chip'},
    '../artwork/Circles': {PersonCircle: 'PersonCircle'},
    '../Icon': {Icon: 'Icon'},
    '../layout/Lockup': {Lockup: 'Lockup'},
    '../layout/HeroTitleLogo': {HeroTitleLogo: 'HeroTitleLogo'},
    '../layout/Hero': {HeroFactsCentred: React.createContext(false)},
    '../layout/TopBar': {BarSurface: 'BarSurface', RoundBarButton: 'RoundBarButton', roundBarSize: 38},
    '../shell/visual': {alpha: (c: string, o: number) => `${c}@${o}`},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../controls/control-model': {buttonGeometry: () => ({height: 44})},
    '../theme': {useTheme: () => theme, textLines},
    '../focus': {usePageRail: () => undefined, FocusRegion: 'FocusRegion', FocusWithin: ({children}: any) => children, StartFocusScope: ({children}: any) => children, TVLoadingFocusHold: 'TVLoadingFocusHold'},
    '../useMotion': {useMotion: () => ({reduce: false, lite: true, transforms: true, timing: () => ({duration: 180})})},
    './metrics': {FrameReveal: React.createContext(() => {}), useFrameMetrics: () => ({form: 'tv', width: 1920, gutter: 200, rightGutter: 96, headerGap: 28, titleTop: 64, headingGap: 16, sectionGap: 44, bottomClear: 56, cardRadius: 14})},
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    './title-parts': {QuoteBlock: 'QuoteBlock', seasonColumn: {width: 300, gap: 40}},
  });

  const renderInner = async (props: Record<string, unknown>) => {
    const outer = TitleFrame(props);
    const innerComponent = outer.props.children.type;
    let tree: any;
    const host = createFabricHookHost(() => {tree = innerComponent(outer.props.children.props);});
    await host.mount();
    await act(() => {});
    const all = nodes(tree);
    await host.unmount();
    return all;
  };

  const baseProps = {
    testID: 'watch-title-screen',
    focusScope: 'show-abbott',
    back: {label: 'Back', onPress() {}},
    primary: {icon: 'i-play', label: 'Play', onPress() {}},
    logo: {uri: 'https://example.test/logo.png', cacheKey: 'abbott-logo'},
    synopsis: 'Dedicated teachers at a Philadelphia public school.',
  };
  const loadingNodes = await renderInner({...baseProps, title: '', state: {kind: 'loading'}});
  const readyNodes = await renderInner({...baseProps, title: 'Abbott Elementary', state: undefined});

  const loadingActions = loadingNodes.find(n => n.type === 'FocusRegion' && String(n.props.id).startsWith('title.actions.'))!;
  const readyActions = readyNodes.find(n => n.type === 'FocusRegion' && String(n.props.id).startsWith('title.actions.'))!;
  assert.equal(loadingActions.props.id, readyActions.props.id, 'FocusRegion actionsId stays stable across loading -> ready title arrival');
  assert.equal(readyActions.props.id, 'title.actions.watch-title-screen.show-abbott');

  const logoNode = readyNodes.find(n => n.type === 'HeroTitleLogo')!;
  assert.equal(logoNode.props.maxHeight, 160, 'TV TitleFrame tightens clearlogo maxHeight to 160px');
  assert.equal(readyNodes.some(n => n.type === 'PreviewText'), false, 'TV synopsis uses native Text instead of PreviewText');
  const synopsisText = readyNodes.find(n => n.type === 'Text' && n.props.children === baseProps.synopsis)!;
  assert.equal(synopsisText.props.numberOfLines, 2, 'TV synopsis is natively clamped to 2 lines');
});

