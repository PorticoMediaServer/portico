import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {frameSpec, heroSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme, measuredLineFloor, nativeType, textLines} from '../src-next/kit/theme';
const shellTypeStub = (size: number, weight: 400 | 500 | 600 | 700 | 800 = 600, lineHeight: number | 'normal' = 'normal', tracking = 0, textScale = 1) =>
  nativeType({size, weight, lineHeight, tracking}, textScale);
import {cardCaptionHeight} from '../src-next/kit/cards/caption-metrics';
import {createFocusRegistry} from '../src-next/kit/focus/registry';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const descendants = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(descendants)
  : node?.props ? [node, ...descendants(node.props.children)] : [];

test('TVFocusHero renders a fixed-height stage with 2-line title/overview clamps and retains last-focused media item on chrome focus', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const shared = (value: unknown) => ({value});
  const tvHeroMod = await screenModule(new URL('../src-next/kit/layout/TVFocusHero.tsx', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      cancelAnimation: () => {},
      runOnJS: (fn: unknown) => fn,
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (value: unknown) => h.react.useRef(shared(value)).current,
      withTiming: (value: unknown) => value,
    },
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {frameSpec, heroSpec},
    '../theme': {useTheme: () => theme, textLines},
    '../shell/visual': {shellType: shellTypeStub},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 200})})},
    './Hero': {HeroMetadata: 'HeroMetadata'},
    './Lockup': {Lockup: 'Lockup'},
    './model': await import('../src-next/kit/layout/model.ts'),
    './PreviewDebounce': {usePreviewDebounce: (entry: unknown) => entry},
  });

  const shortEntry = {id: 'a', title: 'Dune', overview: 'Desert planet.', facts: [{id: 'year', text: '2021', role: 'value' as const}]};
  const longEntry = {id: 'b', title: 'Harry Potter and the Philosopher\'s Stone Extended Edition', overview: 'A very long synopsis that spans multiple sentences so it must clamp cleanly to two lines.', facts: [{id: 'year', text: '2001', role: 'value' as const}]};

  const shortHome = h.render(() => tvHeroMod.TVFocusHero({entry: shortEntry, stage: 'home', testID: 'tv-hero'}));
  const longHome = h.render(() => tvHeroMod.TVFocusHero({entry: longEntry, stage: 'home', testID: 'tv-hero'}));
  assert.equal(shortHome.props.style[0].height, tvHeroMod.tvFocusHeroSpec.home.height);
  assert.equal(longHome.props.style[0].height, tvHeroMod.tvFocusHeroSpec.home.height, 'fixed height prevents vertical layout shift between 1-line and 2-line titles');
  assert.equal(shortHome.props.style[0].height, 376, 'UX-24: tightened Home hero height');
  assert.equal(tvHeroMod.tvFocusHeroSpec.home.copyTop, 36, 'UX-24: tightened Home copyTop');
  assert.equal(tvHeroMod.tvFocusHeroSpec.rowsTopBleed, 24, 'UX-24: tightened rowsTopBleed');
  const copyBox = descendants(shortHome).find(node => node.type === 'AnimatedView');
  assert.equal(copyBox.props.style[0].justifyContent, 'flex-end', 'UX-24: hero copy is bottom-anchored');
  assert.equal(copyBox.props.style[0].bottom, 12, 'UX-24: hero copy rests consistently 12px above the bottom edge');
  assert.equal(copyBox.props.style[0].top, 36);
  const shortLockup = descendants(shortHome).find(node => node.type === 'Lockup');
  assert.equal(shortLockup.props.size, tvHeroMod.tvFocusHeroSpec.home.titleSize, 'single-line hero titles keep full 64px rhythm');
  assert.equal(shortLockup.props.style.flexShrink, 0, 'hero title never shrinks vertically behind metadata');
  const lockup = descendants(longHome).find(node => node.type === 'Lockup');
  assert.equal(lockup.props.lines, 2, 'title clamps cleanly to 2 lines');
  assert.equal(lockup.props.size, tvHeroMod.tvFocusHeroSpec.home.compactTitleSize, 'long 2-line hero titles step to compact display size on frame 0 so line 2 never clips');
  assert.equal(lockup.props.style.flexShrink, 0, '2-line hero title never shrinks vertically');
  const overview = descendants(longHome).find(node => node.type === 'Text' && (node.props.children === longEntry.overview || node.props.children?.[0] === longEntry.overview));
  assert.equal(overview.props.numberOfLines, 3, 'overview allows up to 3 lines cleanly');
  assert.equal(overview.props.style[1].fontSize, tvHeroMod.tvFocusHeroSpec.home.synopsisSize);
  assert.equal(overview.props.style[1].lineHeight, tvHeroMod.tvFocusHeroSpec.home.synopsisLineHeight);
  assert.ok(tvHeroMod.tvFocusHeroSpec.home.synopsisLineHeight >= Math.ceil(tvHeroMod.tvFocusHeroSpec.home.synopsisSize * measuredLineFloor), 'Home synopsis lineHeight clears measuredLineFloor');
  assert.ok(tvHeroMod.tvFocusHeroSpec.discover.synopsisLineHeight >= Math.ceil(tvHeroMod.tvFocusHeroSpec.discover.synopsisSize * measuredLineFloor), 'Discover synopsis lineHeight clears measuredLineFloor');

  const discoverHero = h.render(() => tvHeroMod.TVFocusHero({entry: longEntry, stage: 'discover', testID: 'discover-hero'}));
  assert.equal(discoverHero.props.style[0].height, 272, 'UX-24: Discover hero uses its tightened 272px stage under the pinned LibraryHeader');
  assert.equal(tvHeroMod.tvFocusHeroSpec.discover.copyTop, 8, 'UX-24: tightened Discover copyTop');
  const discoverCopyBox = descendants(discoverHero).find(node => node.type === 'AnimatedView');
  assert.equal(discoverCopyBox.props.style[0].justifyContent, 'flex-end', 'UX-24: Discover hero copy is bottom-anchored');
  assert.equal(discoverCopyBox.props.style[0].bottom, 12);
  assert.equal(discoverCopyBox.props.style[0].top, 8);
  const discoverLockup = descendants(discoverHero).find(node => node.type === 'Lockup');
  assert.equal(discoverLockup.props.size, tvHeroMod.tvFocusHeroSpec.discover.compactTitleSize, 'long Discover 2-line titles step to compact display size');
  assert.equal(discoverLockup.props.style.flexShrink, 0);

  // Verify useTVFocusHero keeps the last-focused media item when focus moves onto non-media chrome,
  // and resets cleanly when switching libraries (resetKey change).
  const stateHost = hooks();
  const stateMod = await screenModule(new URL('../src-next/kit/layout/TVFocusHero.tsx', import.meta.url), {
    react: {...stateHost.react, useLayoutEffect: stateHost.react.useEffect},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'}, cancelAnimation: () => {}, runOnJS: (fn: unknown) => fn,
      useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: unknown) => stateHost.react.useRef(shared(v)).current, withTiming: (v: unknown) => v,
    },
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {frameSpec, heroSpec},
    '../theme': {useTheme: () => theme, textLines},
    '../shell/visual': {shellType: shellTypeStub},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 200})})},
    './Hero': {HeroMetadata: 'HeroMetadata'},
    './Lockup': {Lockup: 'Lockup'},
    './model': await import('../src-next/kit/layout/model.ts'),
    './PreviewDebounce': {usePreviewDebounce: (entry: unknown) => entry},
  });
  let current = stateHost.render(() => stateMod.useTVFocusHero({focusedEntry: longEntry, fallbackEntry: shortEntry, resetKey: 'lib-1'}));
  assert.equal(current?.id, 'b');
  // Focus moves to Customize Home / tab bar -> focusedEntry becomes undefined.
  current = stateHost.render(() => stateMod.useTVFocusHero({focusedEntry: undefined, fallbackEntry: shortEntry, resetKey: 'lib-1'}));
  assert.equal(current?.id, 'b', 'last-focused media item stays intact on non-media chrome');
  // Switching libraries resets retained item so the new library shows its own first item immediately.
  current = stateHost.render(() => stateMod.useTVFocusHero({focusedEntry: undefined, fallbackEntry: shortEntry, resetKey: 'lib-2'}));
  assert.equal(current?.id, 'a', 'switching libraries resets the retained hero item');
});

test('BrowseFrame pins TVFocusHero outside the clipped ScrollView viewport with inner top focus-ring bleed room', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const registry = createFocusRegistry();
  const {BrowseFrame} = await screenModule(new URL('../src-next/kit/frames/BrowseFrame.tsx', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect},
    'react-native': {
      Platform: {OS: 'ios', isTV: true},
      RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080}),
    },
    'react-native-reanimated': {default: {ScrollView: 'AnimatedScrollView', View: 'AnimatedView'}},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    '@portico/design': {frameSpec},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../focus': {FocusRegion: 'FocusRegion', StartFocusScope: ({children}: any) => children, TVLoadingFocusHold: 'TVLoadingFocusHold', useOptionalFocusRegistry: () => registry, useRegionOpen: () => false, TV_MINI_PLAYER_REGION: 'tv.mini-player'},
    '../browse': {FiltersDock: 'FiltersDock', FiltersOver: 'FiltersOver', FiltersPane: 'FiltersPane', LibraryExpandedHeader: 'LibraryExpandedHeader',
      LibraryHeader: 'LibraryHeader', LibraryMediumHeader: 'LibraryMediumHeader', StickyBrowseHeader: 'StickyBrowseHeader', libraryFiltersTabletPane: {}},
    '../controls': {Button: 'Button', Tabs: 'Tabs'},
    '../overlays': {BottomSheet: 'BottomSheet', SidePanel: 'SidePanel'},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../theme': {useTheme: () => theme, textLines},
    '../shell/visual': {shellType: shellTypeStub},
    './metrics': {FrameRhythm: {Provider: ({children}: any) => children}, useFrameMetrics: () => ({form: 'tv', width: 1920, gutter: 200, rightGutter: 96, headerGap: 28, titleTop: 64, rowSection: 44, rowHeadingGap: 22, bottomClear: 56})},
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageHeader': {PageHeader: 'PageHeader'},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    '../layout/Hero': {HeroWordsTop: {Provider: ({children}: any) => children}},
    '../layout/TVFocusHero': {tvFocusHeroSpec: {rowsTopBleed: 24, rowsBottomClear: 240}},
    '../layout/page-inset': {pageInsetElement: (_inset: number, node: unknown) => node, usePageInset: () => 0},
  });

  const backdrop = React.createElement('TVFocusHeroBackdrop', {key: 'bd'});
  const pinnedHero = React.createElement('TVFocusHero', {key: 'hero', stage: 'home'});
  const row = React.createElement('Row', {key: 'row-1'});
  const outer = h.render(() => BrowseFrame({
    testID: 'home-frame',
    hero: null,
    backdrop,
    pinnedHero,
    scroll: {testID: 'native-home', onScroll: () => {}},
    children: row,
  }));
  const unwrapped = outer.type(outer.props);
  const pageNode = Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
  const tree = h.render(() => pageNode.type(pageNode.props));
  const all = descendants(tree);
  const viewport = all.find(node => node.props?.testID === 'home-frame-rows-viewport');
  assert.ok(viewport, 'BrowseFrame renders the clipped rows viewport');
  assert.equal(viewport.props.style.overflow, 'hidden', 'the lower rows viewport clips cleanly');
  assert.equal(descendants(viewport).some(node => node.type === 'TVFocusHero'), false, 'pinnedHero stays outside the clipped scrolling viewport');
  assert.equal(descendants(viewport).some(node => node.type === 'TVFocusHeroBackdrop'), false, 'Layer 0 backdrop stays outside the clipped scrolling viewport');
  assert.ok(all.some(node => node.type === 'TVFocusHero'), 'pinnedHero is rendered at the page level');
  assert.ok(all.some(node => node.type === 'TVFocusHeroBackdrop'), 'Layer 0 backdrop is rendered at the page level');
  const scroller = descendants(viewport).find(node => node.type === 'AnimatedScrollView');
  assert.equal(scroller.props.contentContainerStyle[0].paddingTop, 24, 'inner top focus-ring bleed room is preserved inside the clipped viewport');
});

test('tvFocusHeroCandidate includes year, contentRating badge, genres, and duration/seasons cleanly', async () => {
  const {tvFocusHeroCandidate} = await import('../src-next/kit/home/tv-focus-candidate.ts');
  const movie = {
    id: 'm1', libraryId: 'movies', kind: 'movie' as const, title: 'Arrival', year: 2016,
    contentRating: 'PG-13', genres: ['Sci-Fi', 'Drama'], duration: 6960,
    overview: 'A linguist works with the military.', playback: {itemId: 'm1'},
  };
  const candidate = tvFocusHeroCandidate(movie, defaultI18n);
  assert.equal(candidate.title, 'Arrival');
  assert.equal(candidate.overview, movie.overview);
  assert.deepEqual(candidate.facts?.map(fact => [fact.id, fact.text]), [
    ['year', '2016'],
    ['content-rating', 'PG-13'],
    ['genres', 'Sci-Fi, Drama'],
    ['duration', '1 h 56 min'],
  ]);
  assert.equal(candidate.target, movie);
});

test('useTVLibrary provides Discover Focus-Stage Hero with D-pad focus integrity and omits hero on grid tabs', async () => {
  const h = hooks();
  const registry = createFocusRegistry();
  const anchorCalls: number[][] = [];
  const moveCalls: [number, boolean][] = [];
  const frames: FrameRequestCallback[] = [];
  const previousFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = callback => {frames.push(callback); return frames.length;};
  try {
    const showA = {id: 'show-1', libraryId: 'tv-1', kind: 'show', title: 'Andor', year: 2022, seasonCount: 2, overview: 'Rebellion rises.', backdropUrl: '/andor.jpg'};
    const showB = {id: 'show-2', libraryId: 'tv-1', kind: 'show', title: 'Severance', year: 2022, seasonCount: 2, overview: 'Work-life split.', backdropUrl: '/sev.jpg'};
    let state: any = {
      library: {id: 'tv-1', name: 'TV Shows', kind: 'tv'},
      tab: {id: 'discover', label: 'library.tab.discover', shows: 'rows'},
      phase: 'ready', predicates: [], queryRevision: 0,
      discover: {
        appended: [
          {id: 'continue', heading: {fallback: 'Continue Watching'}, shape: 'landscape', entries: [showA]},
          {id: 'popular', heading: {fallback: 'Popular'}, shape: 'poster', entries: [showB]},
        ],
      },
      memory: {firstVisibleIndex: 0, offset: 0},
    };
    const {useTVLibrary} = await screenModule(new URL('../src-next/pages/shared/library/useLibrary.ts', import.meta.url), {
      react: {...h.react, useLayoutEffect: h.react.useEffect},
      'react-native': {},
      '@portico/design': {heroSpec},
      '../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../../../packages/client-core/src/presentation/card-shape': await import('../../../packages/client-core/src/presentation/card-shape.ts'),
      '../../../../../../packages/client-core/src/presentation/kit-model': {},
      '../../../../../../packages/client-core/src/presentation/library-tabs': await import('../../../packages/client-core/src/presentation/library-tabs.ts'),
      '../../../../../../packages/client-core/src/presentation/server-text': await import('../../../packages/client-core/src/presentation/server-text.ts'),
      '../../../../../../packages/client-core/src/library-summary': await import('../../../packages/client-core/src/library-summary.ts'),
      '../../../screens/share/share-actions': {shareLinkActions: () => []},
      '../../../screens/library/model': {nativeLibraryCanSave: () => false, nativeLibraryEntryKey: (entry: any) => JSON.stringify([entry.kind, entry.libraryId, entry.id])},
      '../../../screens/library/applied-filters': {libraryAppliedFilters: () => []},
      '../../../screens/library/jump': {libraryAlphabetRail: () => false},
      '../../../screens/destinations/focus': await import('../src-next/screens/destinations/focus.ts'),
      '../../../screens/destinations/useTVPageBack': {useTVPageBack: () => {}},
      '../../../kit/focus/useDestinationEntryFocus': {useDestinationEntryFocus: () => {}},
      '../../../kit/focus': {useFocusRegistry: () => registry},
      '../../../screens/read/platform': {hiddenReadingLibraryOnTV: () => false},
      '../../../kit/home/tv-focus-candidate': await import('../src-next/kit/home/tv-focus-candidate.ts'),
      '../../../kit/layout': {
        tvFocusHeroSpec: {home: {height: 376}, discover: {height: 272}, rowsTopBleed: 24, rowsBottomClear: 240},
        useFocusAnchor: () => ({
          scrollRef: {}, scrollStyle: {}, offset: {value: 0}, repeating: false, onScroll: () => {}, stop: () => {},
          anchor: (...args: number[]) => anchorCalls.push(args),
          move: (next: number, immediate = false) => moveCalls.push([next, immediate]),
        }),
      },
      '../../../kit/states/usePullRefresh': {usePullRefresh: () => ({})},
      './useFirstScanning': {useFirstScanning: () => false},
    });
    const props: any = {
      activation: {subscribe: () => () => {}, getSnapshot: () => ({visible: true, intent: 'enter', revision: 1})},
      destination: {subscribe: () => () => {}, getSnapshot: () => state, load: async () => {}, nextDiscover: async () => {}, retry: () => {}, createFilters: () => ({dispose() {}})},
      directory: {subscribe: () => () => {}, getSnapshot: () => ({phase: 'ready', libraries: []}), load: async () => {}},
      runtime: {getSnapshot: () => ({authority: {serverId: 's', viewerFence: 'v'}}), text: defaultI18n, reportError: () => {}, onDestination: () => {}, ambient: () => undefined, libraryMenu: () => ({}), appearanceShowBackdrops: true},
      libraries: [{id: 'tv-1', name: 'TV Shows', kind: 'tv'}],
      actions: {}, labels: {}, owner: false, onSeeAll: () => {},
    };
    let view = h.render(() => useTVLibrary(props));
    assert.ok(view.discoverHero, 'Discover tab enables the pinned Focus-Stage Hero');
    assert.equal(view.discoverHero.preview.id, 'show-1', 'initial Discover hero shows the first card of Row 1');
    // Verify D-pad focus edges: Up from Row 1 reaches tabs, Down from tabs reaches Row 1, Left reaches rail.
    assert.equal(view.shelves[0].focus.edges.up, view.tabsId, 'Up from Row 1 reaches the tab strip');
    assert.equal(view.tabs.region.edges.down, view.shelves[0].focus.id, 'Down from tab strip lands on Row 1');
    assert.ok(view.shelves[0].focus.edges.left.endsWith('.rail'), 'Left from Row 1 reaches the rail');
    // Focusing a card in Row 2 updates the Discover hero and anchors Row 2 into the clipped viewport.
    view.shelves[1].onLayout({nativeEvent: {layout: {y: 340, height: 460}}});
    view.shelves[1].onCardFocus(showB);
    frames.shift()!(0);
    assert.equal(anchorCalls.length, 1);
    assert.equal(anchorCalls[0][0], 340 + 24);
    view = h.render(() => useTVLibrary(props));
    assert.equal(view.discoverHero.preview.id, 'show-2', 'Discover hero updates live as focus moves across rows');
    // Switching to a dense grid tab (Shows) removes the Focus-Stage Hero so the grid gets full height.
    state = {...state, tab: {id: 'browse', label: 'library.tab.shows', pivot: 'shows', shows: 'titles'}, collection: {}};
    view = h.render(() => useTVLibrary(props));
    assert.equal(view.discoverHero, undefined, 'dense grid tabs omit the Focus-Stage Hero');
  } finally {
    globalThis.requestAnimationFrame = previousFrame;
  }
});

test('TVFocusHero fits overflowing copy deterministically without clipping 2-line titles or disturbing clearlogos (BUG-024)', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const shared = (value: unknown) => ({value});
  const tvHeroMod = await screenModule(new URL('../src-next/kit/layout/TVFocusHero.tsx', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect},
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      cancelAnimation: () => {},
      runOnJS: (fn: unknown) => fn,
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (value: unknown) => h.react.useRef(shared(value)).current,
      withTiming: (value: unknown) => value,
    },
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {frameSpec, heroSpec},
    '../theme': {useTheme: () => theme, textLines},
    '../shell/visual': {shellType: shellTypeStub},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 200})})},
    './Hero': {HeroMetadata: 'HeroMetadata'},
    './HeroTitleLogo': {HeroTitleLogo: 'HeroTitleLogo'},
    './Lockup': {Lockup: 'Lockup'},
    './model': await import('../src-next/kit/layout/model.ts'),
    './PreviewDebounce': {usePreviewDebounce: (entry: unknown) => entry},
  });

  // Preemptive compact title sizing distinguishes 1-line and 2-line titles cleanly on both stages.
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle('Hunter x Hunter', 'home', 1), false);
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle('The Shawshank Redemption', 'home', 1), false);
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle('Percy Jackson and the Olympians', 'home', 1), true);
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle("Harry Potter and the Philosopher's Stone", 'home', 1), true);
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle('Andor', 'discover', 1), false);
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle("Harry Potter and the Philosopher's Stone", 'discover', 1), true);
  // Large TV text scale (1.2x) narrows the single-line budget proportionally.
  assert.equal(tvHeroMod.tvFocusHeroCompactTitle('The Shawshank Redemption', 'home', 1.2), true);

  // Pure fit state transitions: step title down first, then trim synopsis lines only if still overflowing.
  assert.deepEqual(
    tvHeroMod.tvFocusHeroNextFit({compactTitle: false, synopsisLines: 2}, 365, 328, {hasLogo: false, hasOverview: true, synopsisLineHeight: 30}),
    {compactTitle: true, synopsisLines: 2},
    'wide short title wrapping onto 2 lines steps title size down before sacrificing synopsis lines',
  );
  assert.deepEqual(
    tvHeroMod.tvFocusHeroNextFit({compactTitle: true, synopsisLines: 2}, 354, 328, {hasLogo: false, hasOverview: true, synopsisLineHeight: 30}),
    {compactTitle: true, synopsisLines: 1},
    'small remaining overflow trims one synopsis line',
  );
  assert.deepEqual(
    tvHeroMod.tvFocusHeroNextFit({compactTitle: true, synopsisLines: 2}, 291, 252, {hasLogo: false, hasOverview: true, synopsisLineHeight: 29}),
    {compactTitle: true, synopsisLines: 0},
    'larger Discover overflow with eyebrow drops synopsis lines in one pass so title and hints stay intact',
  );
  assert.deepEqual(
    tvHeroMod.tvFocusHeroNextFit({compactTitle: false, synopsisLines: 2}, 337, 328, {hasLogo: true, hasOverview: true, synopsisLineHeight: 30}),
    {compactTitle: true, synopsisLines: 1},
    'tall clearlogo with eyebrow trims synopsis directly without touching logo placement',
  );

  // Verify live onLayout overflow reaction inside TVFocusHero and reset on entry change.
  const wideShort = {id: 'wide', title: 'WWWWWWWWWWWWWWWWWWWW', overview: 'Wide uppercase glyphs wrap early.'};
  let tree = h.render(() => tvHeroMod.TVFocusHero({entry: wideShort, stage: 'home'}));
  assert.equal(descendants(tree).find(node => node.type === 'Lockup').props.size, 64);
  const measureView = descendants(tree).find(node => node.type === 'View' && typeof node.props.onLayout === 'function');
  assert.ok(measureView, 'inner copy container measures natural height');
  assert.equal(measureView.props.style.flexShrink, 0, 'measurement container never shrinks vertically');
  measureView.props.onLayout({nativeEvent: {layout: {height: 365}}});
  tree = h.render(() => tvHeroMod.TVFocusHero({entry: wideShort, stage: 'home'}));
  assert.equal(descendants(tree).find(node => node.type === 'Lockup').props.size, 46, 'post-layout overflow steps wide title to compact size');
  assert.equal(descendants(tree).find(node => node.type === 'Text' && (node.props.children === wideShort.overview || node.props.children?.[0] === wideShort.overview)).props.numberOfLines, 3);

  // Clearlogo entry keeps its exact bounds (560x104 on Home) and non-shrinking slot.
  const logoEntry = {id: 'logo-item', title: 'Dune', logo: {uri: 'https://example.test/logo.png', cacheKey: 'dune-logo'}, overview: 'Desert planet.'};
  const logoTree = h.render(() => tvHeroMod.TVFocusHero({entry: logoEntry, stage: 'home'}));
  const logoNode = descendants(logoTree).find(node => node.type === 'HeroTitleLogo');
  assert.ok(logoNode, 'clearlogo entry still renders HeroTitleLogo');
  assert.equal(logoNode.props.maxWidth, 560);
  assert.equal(logoNode.props.maxHeight, 104);
  assert.equal(logoNode.props.style.flexShrink, 0);
  assert.equal(logoNode.props.lockupStyle.flexShrink, 0);

  // Discover synopsis 1 -> 0 drop unmounts both the 27px line AND its synopsisGap marginBottom.
  // Re-measuring the shrunk height MUST NOT restore synopsisLines back to 1 (prevents 0 <-> 1 flicker).
  const discoverEntry = {id: 'percy', title: 'Percy Jackson', logo: {uri: 'https://example.test/percy.png', cacheKey: 'percy-logo'}, overview: 'Percy finds his place at Camp Half-Blood.'};
  let discoverTree = h.render(() => tvHeroMod.TVFocusHero({entry: discoverEntry, stage: 'discover'}));
  const discoverLogo = descendants(discoverTree).find(node => node.type === 'HeroTitleLogo');
  assert.equal(discoverLogo.props.maxHeight, 72, 'Discover clearlogo reserves comfortable room for a 2-3 line synopsis');
  let discoverMeasure = descendants(discoverTree).find(node => node.type === 'View' && typeof node.props.onLayout === 'function');
  // 3 lines overflow by 45px (297 > 252) -> drops 2 lines to 1 line.
  discoverMeasure.props.onLayout({nativeEvent: {layout: {height: 297}}});
  discoverTree = h.render(() => tvHeroMod.TVFocusHero({entry: discoverEntry, stage: 'discover'}));
  let discoverSynopsis = descendants(discoverTree).find(node => node.type === 'Text' && (node.props.children === discoverEntry.overview || node.props.children?.[0] === discoverEntry.overview));
  assert.equal(discoverSynopsis.props.numberOfLines, 1);
  // 1 line overflows slightly (255 > 252) -> drops to 0 lines.
  discoverMeasure = descendants(discoverTree).find(node => node.type === 'View' && typeof node.props.onLayout === 'function');
  discoverMeasure.props.onLayout({nativeEvent: {layout: {height: 255}}});
  discoverTree = h.render(() => tvHeroMod.TVFocusHero({entry: discoverEntry, stage: 'discover'}));
  assert.equal(descendants(discoverTree).find(node => node.type === 'Text' && (node.props.children === discoverEntry.overview || node.props.children?.[0] === discoverEntry.overview)), undefined);
  // Unmounting 1 line + 10px synopsisGap shrinks measured height to 218 (34px below 252).
  // Must stay at 0 lines instead of oscillating back to 1!
  discoverMeasure = descendants(discoverTree).find(node => node.type === 'View' && typeof node.props.onLayout === 'function');
  discoverMeasure.props.onLayout({nativeEvent: {layout: {height: 218}}});
  discoverTree = h.render(() => tvHeroMod.TVFocusHero({entry: discoverEntry, stage: 'discover'}));
  assert.equal(descendants(discoverTree).find(node => node.type === 'Text' && (node.props.children === discoverEntry.overview || node.props.children?.[0] === discoverEntry.overview)), undefined, 'shrinking after 1 -> 0 drop never oscillates back to 1');
});

test('TV Home poster row metrics reserve the full 2-line poster caption height so prior-row year text never peeks above lower rails (BUG-024)', async () => {
  const {homeRowsSpec} = await import('@portico/design');
  const tvTheme = createTheme({isTV: true, width: 1920});
  const phoneTheme = createTheme({isTV: false, width: 390});
  const {homeRowMetrics} = await screenModule(new URL('../src-next/kit/home/metrics.ts', import.meta.url), {
    react: {default: React},
    '@portico/design': {homeRowsSpec},
    '../cards': {wideDetailHeight: () => 0},
    '../cards/caption-metrics': await import('../src-next/kit/cards/caption-metrics.ts'),
    './HomeRows': {booksCardSize: () => ({width: 500, height: 196})},
  });

  const tvPoster = homeRowMetrics(tvTheme, {id: 'tense', artworkShape: 'poster'}, {ranked: false, cardScale: 1});
  const expectedTwoLineCaption = cardCaptionHeight(tvTheme, 2);
  assert.equal(expectedTwoLineCaption, 112, 'TV 2-line poster caption slot is 15 + 32*2 + 29 + 4 = 112px');
  assert.equal(tvPoster.captionHeight, expectedTwoLineCaption, 'TV Home poster rows reserve both title lines + year so year text stays inside itemHeight');
  assert.equal(tvPoster.itemHeight, tvPoster.itemWidth / tvTheme.spec.card.aspect.poster + expectedTwoLineCaption);
  assert.ok(frameSpec.rhythm.rowSection.tv > 24, 'rowSection (44px) cleanly clears rowsTopBleed (24px) once cards stay inside itemHeight');

  const tvSquare = homeRowMetrics(tvTheme, {id: 'albums', artworkShape: 'square'}, {ranked: false, cardScale: 1});
  assert.equal(tvSquare.captionHeight, homeRowsSpec.caption.square.tv, 'TV square rows retain their 1-line caption height');

  const phonePoster = homeRowMetrics(phoneTheme, {id: 'tense', artworkShape: 'poster'}, {ranked: false, cardScale: 1});
  assert.equal(phonePoster.captionHeight, homeRowsSpec.caption.poster.touch + Math.ceil((phoneTheme.type.cardTitle.fontSize ?? 13) * 1.35), 'touch poster caption metrics stay unchanged');
});
