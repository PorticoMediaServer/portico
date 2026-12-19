import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import {focusSpec, layout as designLayout, navigationSpec} from '@portico/design';
import {activateCard, type CardActions} from '../src-next/kit/cards/model';
import {tvCollapsedRailInset, tvRowRailClip} from '../src-next/kit/layout/model';
import * as layoutModel from '../src-next/kit/layout/model';
import * as rowState from '../src-next/kit/layout/row-state';
import {createTheme} from '../src-next/kit/theme';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes)
  : node && typeof node === 'object' ? (typeof node.type === 'function' ? [node, ...nodes(node.type(node.props))] : [node, ...nodes(node.props?.children)]) : [];
const textOf = (node: any): string[] => Array.isArray(node) ? node.flatMap(textOf) : React.isValidElement<any>(node) ? textOf(node.props.children) : typeof node === 'string' ? [node] : [];
const flatStyle = (style: any): Record<string, any> => Array.isArray(style) ? Object.assign({}, ...style.map(flatStyle)) : style && typeof style === 'object' ? style : {};

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'avatar-1',
    libraryId: 'movies',
    kind: 'movie',
    title: 'Avatar',
    year: 2009,
    posterUrl: '/art/avatar.jpg',
    backdropUrl: '/art/avatar-bg.jpg',
    playback: {itemId: 'avatar-1'},
    ...overrides,
  };
}

async function loadHomeRows(isTV: boolean) {
  const react = {...React, default: React, useRef: () => ({current: null}), useMemo: (fn: () => unknown) => fn(), useSyncExternalStore: (_s: unknown, get: () => unknown) => get(), useEffect: () => {}};
  const theme = createTheme({isTV, width: isTV ? 1920 : 390});
  return screenModule(new URL('../src-next/kit/home/HomeRows.tsx', import.meta.url), {
    react,
    'react-native': {Text: 'Text', View: 'View'},
    '../../platform/home-action-diagnostics': {homeActionDiagnostics: {action() {}}},
    '../states': {LoadingPaint: 'LoadingPaint', SkeletonBlock: 'SkeletonBlock'},
    '../layout/types': {itemSelection: () => undefined},
    '../layout': {Row: 'Row'},
    '../cards/caption-metrics': {cardTitleLine: () => 20},
    '../../../../../packages/client-core/src/presentation/kit-model': {},
    '../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: () => 'Row'},
    '../../../../../packages/client-core/src/presentation/home-spotlight': {homeCollectionCaption: () => [], homeRowPresentation: () => ({title: {fallback: 'Row'}, cards: []})},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/continue-books': {continueBookFacts: () => ({reading: false, progress: .4})},
    '../../../../../packages/client-core/src/presentation/home-continuation': {homeContinuationCard: (_id: string, text: unknown) => text, homeContinuationSource: (entry: unknown) => entry},
    '../../../../../packages/client-core/src/presentation/home-card': {
      homeCardText: (entry: any) => ({title: entry.title, caption: [], detail: []}),
      homePlayTarget: (_row: unknown, entry: any) => entry,
    },
    '../../../../../packages/client-core/src/home-selection': {homeEntryCapabilities: () => ({playable: true, details: true})},
    '../theme': {useTheme: () => theme},
    '../artwork': {ArtworkArrivalContext: React.createContext(0), generatedPoster: () => undefined},
    '../../platform/ArtworkPipeline': {ArtworkPlacementContext: React.createContext(null)},
    '../cards': {ReadResumeCard: 'ReadResumeCard', ResumeCard: 'ResumeCard', PosterCard: 'PosterCard', RankedCard: 'RankedCard', WideCard: 'WideCard', SquareCard: 'SquareCard', LiveCard: 'LiveCard', CollectionBanner: 'CollectionBanner'},
  });
}

test('UX-11: pressing OK on Avatar in a TV recommendation or Recently Added row opens Detail, not playback', async () => {
  for (const isTV of [true, false]) {
    const {HomeCard} = await loadHomeRows(isTV);
    for (const [rowKind, rowId, entry] of [
      ['recommendations', 'because_aliens', makeEntry({id: 'avatar', title: 'Avatar', kind: 'movie'})],
      ['recent', 'recently_added_movies', makeEntry({id: 'dune', title: 'Dune', kind: 'movie'})],
      ['recent', 'recently_added_shows', makeEntry({id: 'andor', title: 'Andor', kind: 'show'})],
      ['recent', 'recently_added_music', makeEntry({id: 'ram', title: 'Random Access Memories', kind: 'album'})],
    ] as const) {
      const calls: string[] = [];
      const runtime = {
        text: {t: defaultI18n.t, locale: 'en-US'},
        playback: {subscribe: () => () => {}, getSnapshot: () => undefined},
        selection: () => ({}),
        artwork: () => undefined,
        actions: {
          navigate: (item: any) => calls.push(`navigate:${item.id}`),
          play: (item: any) => calls.push(`play:${item.id}`),
          more: () => calls.push('more'),
        },
      };
      const tree = HomeCard({
        runtime,
        row: {id: rowId, kind: rowKind, artworkShape: entry.kind === 'album' ? 'square' : 'poster', entries: [entry]},
        entry,
        context: {index: 0, id: entry.id, focusId: entry.id, onFocus() {}, onBlur() {}},
        width: 214,
        rowIndex: 1,
        visible: true,
        preferred: false,
        current: () => true,
      });
      const card = nodes(tree).find(node => ['PosterCard', 'SquareCard', 'WideCard', 'RankedCard'].includes(node.type));
      assert.ok(card, `${isTV ? 'TV' : 'touch'} ${rowId} renders a card`);
      assert.equal(card.props.primaryAction, 'navigate', `${isTV ? 'TV' : 'touch'} ${rowId} primaryAction must navigate to Detail`);
      activateCard(card.props as CardActions);
      assert.deepEqual(calls, [`navigate:${entry.id}`], `${isTV ? 'TV' : 'touch'} ${rowId} OK/tap opens Detail without playing`);
    }
  }
});

test('UX-11: Continue Watching / Continue Listening cards retain direct resume on both TV and touch', async () => {
  for (const isTV of [true, false]) {
    const {HomeCard} = await loadHomeRows(isTV);
    const entry = makeEntry({id: 'ep-1', kind: 'episode', title: 'Aliens', progressSeconds: 900, duration: 3600});
    const calls: string[] = [];
    const runtime = {
      text: {t: defaultI18n.t, locale: 'en-US'},
      playback: {subscribe: () => () => {}, getSnapshot: () => undefined},
      selection: () => ({}),
      artwork: () => undefined,
      actions: {
        navigate: (item: any) => calls.push(`navigate:${item.id}`),
        play: (item: any) => calls.push(`play:${item.id}`),
        more: () => calls.push('more'),
      },
    };
    const tree = HomeCard({
      runtime,
      row: {id: 'continue_watching', kind: 'continue', artworkShape: 'landscape', entries: [entry]},
      entry,
      context: {index: 0, id: entry.id, focusId: entry.id, onFocus() {}, onBlur() {}},
      width: 400,
      rowIndex: 0,
      visible: true,
      preferred: false,
      current: () => true,
    });
    const card = nodes(tree).find(node => node.type === 'WideCard');
    assert.ok(card);
    assert.equal(card.props.primaryAction, 'play');
    activateCard(card.props as CardActions);
    assert.deepEqual(calls, ['play:ep-1']);
  }
});

test('UX-11: HomeRemoteHint displays OK Details for browse/recommendation cards and OK Resume for continue cards', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const {HomeRemoteHint} = await screenModule(new URL('../src-next/kit/home/HeroFacts.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {View: 'View', Text: 'Text'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../theme': {useTheme: () => theme},
  });
  assert.deepEqual(
    textOf(HomeRemoteHint({resume: false, action: 'details'})),
    [defaultI18n.t('next.layout.ok'), defaultI18n.t('action.details'), defaultI18n.t('next.layout.holdOk'), defaultI18n.t('next.layout.moreOptions')],
  );
  assert.deepEqual(
    textOf(HomeRemoteHint({resume: true, action: 'resume'})),
    [defaultI18n.t('next.layout.ok'), defaultI18n.t('next.home.resume'), defaultI18n.t('next.layout.holdOk'), defaultI18n.t('next.layout.moreOptions')],
  );
});

test('UX-11: HomeRowCard (See All & Genre Browse grids) always navigates to Detail on OK/tap across TV and touch', async () => {
  const react = {...React, default: React, useRef: () => ({current: null})};
  const {HomeRowCard} = await screenModule(new URL('../src-next/kit/browse/HomeRowCard.tsx', import.meta.url), {
    react,
    '../cards': {PosterCard: 'PosterCard', SquareCard: 'SquareCard'},
    '../artwork': {GeneratedArt: 'GeneratedArt', generatedPoster: () => undefined},
    '../../screens/home/model': {homeCardText: (entry: any) => ({title: entry.title, caption: [], detail: []})},
  });
  for (const square of [false, true]) {
    const calls: string[] = [];
    const entry = makeEntry({id: square ? 'album-1' : 'avatar', kind: square ? 'album' : 'movie'});
    const card = HomeRowCard({
      square,
      entry,
      runtime: {text: {t: defaultI18n.t}, playback: {}, artwork: () => undefined},
      width: 214,
      onOpen: () => calls.push('open'),
      onPlay: () => calls.push('play'),
      onFocus() {},
      onBlur() {},
    });
    assert.equal(card.props.primaryAction, 'navigate');
    activateCard(card.props as CardActions);
    assert.deepEqual(calls, ['open']);
  }
});

test('UX-11: TV Saved square cards (albums/audiobooks) and History rows open Detail on OK instead of immediately playing', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const react = {...React, default: React};
  const {TVSavedHistoryRow} = await screenModule(new URL('../src-next/kit/saved/TVSavedParts.tsx', import.meta.url), {
    react,
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {durationText: () => '10m'},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Button: 'Button', Focusable: 'Focusable'},
    '../states': {StateView: 'StateView'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../theme': {useTheme: () => theme},
    '../../tv/layout/TVFocusGrid': {TVFocusGrid: 'TVFocusGrid'},
    '../../pages/shared/saved/useTVSavedPage': {emptyFor: {}, clock: () => '8:00 PM', historyLine: () => 'Movie'},
  });
  const historyCalls: string[] = [];
  const entry = makeEntry({id: 'album-saved', kind: 'album'});
  const historyRow = TVSavedHistoryRow({
    entry,
    runtime: {text: {t: defaultI18n.t, locale: 'en-US'}, artwork: () => undefined},
    actions: {play: () => historyCalls.push('play'), menu: () => historyCalls.push('menu')},
    openEntry: (item: any) => historyCalls.push(`open:${item.id}`),
  });
  historyRow.props.onPress();
  assert.deepEqual(historyCalls, ['open:album-saved']);

  const savedCalls: string[] = [];
  const stub = (name: string) => name;
  const {TVSavedPage} = await screenModule(new URL('../src-next/pages/tv/saved/SavedPage.tsx', import.meta.url), {
    react,
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/frames': {BrowseFrame: ({grid}: any) => grid},
    '../../../kit/controls': {Button: stub('Button'), Chip: stub('Chip')},
    '../../../kit/cards': {PosterCard: stub('PosterCard'), SquareCard: stub('SquareCard')},
    '../../../kit/overlays': {Menu: stub('Menu')},
    '../../../kit/states': {StateView: stub('StateView')},
    '../../../kit/layout': {AlphabetRail: stub('AlphabetRail')},
    '../../../kit/saved/TVSavedParts': {
      savedCardWidth: 200,
      TVSavedCardCell: ({children}: any) => children,
      TVSavedDirectoryPane: stub('TVSavedDirectoryPane'),
      TVSavedEmpty: stub('TVSavedEmpty'),
      TVSavedGrid: ({items, renderItem}: any) => React.createElement('Grid', {}, items.map((item: any, index: number) => renderItem(item, {index, onFocus() {}, top: 0}))),
      TVSavedHeading: stub('TVSavedHeading'),
      TVSavedHistoryDay: stub('TVSavedHistoryDay'),
      TVSavedHistoryRow: stub('TVSavedHistoryRow'),
      TVSavedResults: ({children}: any) => children,
      TVSavedScroll: ({children}: any) => children,
      TVSavedSection: ({children}: any) => children,
      TVSavedToolbar: stub('TVSavedToolbar'),
      TVSavedToolbarDivider: stub('TVSavedToolbarDivider'),
    },
    '../../../kit/saved/SavedForms': {SavedConfirmSheet: stub('SavedConfirmSheet')},
    '../../../kit/saved/SavedTVLoading': {SavedTVLoading: stub('SavedTVLoading')},
    './SavedDirectoryPage': {SavedTVDirectory: stub('SavedTVDirectory')},
    '../../shared/saved/useTVSavedPage': {
      dayLabel: () => 'Today',
      factLine: (value: string) => value ? [{id: 'fact', text: value, role: 'context'}] : [],
      filters: [],
      historyFocusable: () => true,
      historyLine: () => '',
      itemID: (item: any) => item.id,
      periods: [],
      periodLabel: {},
      sorts: [],
      useTVSavedPage: () => ({
        snapshot: {phase: 'ready', entries: []},
        ids: {savedGrid: 'grid', savedToolbar: 'toolbar', savedTabs: 'tabs', rail: 'rail'},
        active: {visible: true},
        tab: 'favorites',
        sort: 'recent',
        setSort() {},
        filter: 'all',
        setFilter() {},
        period: 'all',
        setPeriod() {},
        sortOpen: false,
        setSortOpen() {},
        filterOpen: false,
        setFilterOpen() {},
        sortAnchor: {current: null},
        filterAnchor: {current: null},
        tabs: {items: [], value: 'favorites', onValueChange() {}},
        posterRegion: 'posters',
        squareRegion: 'squares',
        historyRegion: 'history',
        posters: [makeEntry({id: 'movie-saved', kind: 'movie'})],
        squares: [entry],
        posterCount: 1,
        squareCount: 1,
        gridFocus: () => ({}),
        page: {current: null},
        contentRoot: {current: null},
        directoryPage: {current: null},
        scrollY: 0,
        setScrollY() {},
        viewportHeight: 1080,
        setViewportHeight() {},
        contentHeight: 1080,
        setContentHeight() {},
        count: 2,
        measurement: {cards: new Map(), grids: new Map(), section: 0, region: 0, body: 0},
        scope: 'favorites',
        posterGeometry() {},
        squareGeometry() {},
        firstSection: 'posters',
        directoryView: undefined,
        historyHeight: () => 104,
        publishedFilters: [],
        quickFilters: [],
        emptyEntry: undefined,
        alphabet: undefined,
        run() {},
        openClear() {},
        clearView: undefined,
        closeClear() {},
        confirmClear() {},
        clearing: false,
        sortLabel: 'saved.sort',
      }),
    },
  });
  const tree = TVSavedPage({
    controller: {},
    runtime: {artwork: () => undefined, text: {locale: 'en-US'}, error: () => ({}), getSnapshot: () => ({libraries: []})},
    actions: {play: () => savedCalls.push('play'), menu: () => savedCalls.push('menu'), isMenuOpen: () => false},
    activation: {},
    openSaved() {},
    openEntry: (item: any) => savedCalls.push(`open:${item.id}`),
    browseHome() {},
  });
  const squareCard = nodes(tree).find(node => node.type === 'SquareCard');
  assert.ok(squareCard, 'TV Saved renders the saved album/audiobook square card');
  assert.notEqual(squareCard.props.primaryAction, 'play', 'saved album/audiobook must not auto-play on OK');
  activateCard(squareCard.props as CardActions);
  assert.deepEqual(savedCalls, ['open:album-saved']);
});

test('UX-13: tvRowRailClip clips strictly right of the collapsed TV rail while preserving focus-ring and glow room', () => {
  const collapsedRailRightEdge = navigationSpec.tv.insetLeft + navigationSpec.tv.itemSize; // 72 + 64 = 136
  const tvGutter = designLayout.gutter.tv; // 200
  const clip = tvRowRailClip(true, tvGutter, tvGutter);
  assert.equal(clip.clipLeft, tvGutter - tvCollapsedRailInset);
  assert.equal(clip.trackLeading, tvCollapsedRailInset);
  assert.ok(clip.clipLeft > collapsedRailRightEdge, 'clip edge sits cleanly to the right of collapsed rail icons');
  assert.equal(clip.clipLeft + clip.trackLeading, tvGutter, 'resting first card stays aligned to the 200px TV gutter');
  // Every TV card width up to Continue your books (560px) keeps its full 1.08x scale + outer ring inside trackLeading.
  for (const width of [200, 214, 318, 400, 560]) {
    const ringReach = Math.ceil(width * (focusSpec.scale.card.tv - 1) / 2 + (focusSpec.offsetOuter.tv + focusSpec.ringWidth.tv) * focusSpec.scale.card.tv);
    assert.ok(clip.trackLeading >= ringReach, `card width ${width} ring reach (${ringReach}px) fits unclipped inside ${clip.trackLeading}px inset`);
  }
  // Inset rows (TVShelf / TVSearchSection) and touch rows never double-clip.
  assert.deepEqual(tvRowRailClip(true, 24, tvGutter), {clipLeft: 0, trackLeading: 24});
  assert.deepEqual(tvRowRailClip(false, 20, tvGutter), {clipLeft: 0, trackLeading: 20});
});

test('UX-13: TV Row clips its horizontal ScrollView at the collapsed rail boundary and preserves card alignment and anchoring', async () => {
  const h = hooks();
  const anchored: unknown[][] = [];
  const anchor = {
    scrollRef: {},
    offset: {value: 0},
    anchor: (...args: unknown[]) => anchored.push(args),
    move() {},
    stop() {},
    repeating: false,
  };
  const theme = createTheme({isTV: true, width: 1920});
  const react = {...h.react, useLayoutEffect: () => {}};
  const {Row} = await screenModule(new URL('../src-next/kit/layout/Row.tsx', import.meta.url), {
    react,
    'react-native': {Pressable: 'Pressable', Text: 'Text', View: 'View'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    'react-native-reanimated': {
      default: {ScrollView: 'ScrollView'},
      runOnJS: (fn: unknown) => fn,
      useAnimatedScrollHandler: (fn: unknown) => fn,
      useSharedValue: (value: unknown) => h.react.useRef({value}).current,
    },
    '../../../../../packages/i18n/src': {defaultI18n},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../focus': {FocusProvider: ({children}: any) => children, FocusItem: ({children}: any) => children, FocusRegion: ({children}: any) => children, focusTestID: (r: string, c: string) => `${r}:${c}`, useCovered: () => false, useOptionalFocusRegistry: () => undefined},
    './row-state': rowState,
    '../focus/page-boundary': {useRowPageBoundary() {}},
    './FocusAnchor': {useFocusAnchor: () => anchor},
    './model': layoutModel,
    './MotionItem': {MotionItem: ({style, children}: any) => h.react.createElement('MotionItem', {style}, children)},
    './types': {itemSelection: () => undefined},
    './TVRow': {TVRow: ({children}: any) => children},
  });
  const items = [{id: 'terminator'}, {id: 'avatar'}, {id: 'aliens'}];
  const tree = h.render(() => {
    const inner = Row({
      title: 'Because you watched Aliens',
      items,
      getKey: (item: any) => item.id,
      renderItem: (item: any, ctx: any) => h.react.createElement('Card', {id: item.id, onFocus: ctx.onFocus}),
      itemWidth: 214,
      itemHeight: 321,
      initialViewportWidth: 1920,
      selection: {active: false, isSelected: () => false, onToggle() {}, onEnter() {}},
    }).props.children[0];
    return inner.type(inner.props);
  });
  const scroller = nodes(tree).find(node => node.type === 'ScrollView');
  assert.ok(scroller, 'Row renders horizontal ScrollView');
  const style = flatStyle(scroller.props.style);
  assert.equal(style.marginLeft, 160, 'TV horizontal ScrollView clips at x = 160 (clear of collapsed rail icons)');
  assert.equal(style.overflow, 'hidden', 'TV horizontal ScrollView clips scrolled cards cleanly');
  const slots = nodes(scroller).filter(node => node.type === 'MotionItem');
  assert.equal(slots[0].props.style.left, 40, 'card 0 starts at trackLeading = 40 (screen x = 160 + 40 = 200)');
  assert.equal(slots[1].props.style.left, 40 + 214 + 28, 'card 1 sits one stride after card 0');
  // Heading stays aligned at the 200px page gutter.
  const headingRow = nodes(tree).find(node => node.type === 'View' && node.props.style?.paddingLeft === 200);
  assert.ok(headingRow, 'row heading remains aligned at the 200px page gutter');
});

test('UX-13: WindowedRow, MusicMixesRow, and LiveFrame clip horizontal TV tracks at the collapsed rail boundary', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const h = hooks();
  const {WindowedRow} = await screenModule(new URL('../src-next/kit/layout/WindowedRow.tsx', import.meta.url), {
    react: h.react,
    'react-native': {View: 'View'},
    'react-native-reanimated': {
      default: {ScrollView: 'ScrollView'},
      runOnJS: (fn: unknown) => fn,
      useAnimatedScrollHandler: (fn: unknown) => fn,
      useSharedValue: (value: unknown) => h.react.useRef({value}).current,
    },
    '../theme': {useTheme: () => theme},
    './FocusAnchor': {useFocusAnchor: () => ({scrollRef: {}, scrollStyle: {}, offset: {value: 0}, anchor() {}, stop() {}})},
    './model': layoutModel,
    './types': {itemSelection: () => undefined},
    './TVRow': {TVRow: ({children}: any) => children},
  });
  const collection = {
    subscribe: () => () => {},
    getSnapshot: () => ({total: 3}),
    pageOf: () => 0,
    subscribePage: () => () => {},
    getPageVersion: () => 1,
    ensureRange() {},
    pin() {},
    slotAt: (index: number) => ({kind: 'item', item: {id: `film-${index}`}}),
  };
  const windowedTree = h.render(() => WindowedRow({
    collection,
    getKey: (item: any) => item.id,
    renderItem: (item: any) => h.react.createElement('Poster', {id: item.id}),
    renderPlaceholder: () => null,
    itemWidth: 214,
    itemHeight: 321,
    gutter: 200,
    rightGutter: 96,
  }));
  const windowedScroller = nodes(windowedTree).find(node => node.type === 'ScrollView');
  assert.equal(flatStyle(windowedScroller.props.style).marginLeft, 160);
  assert.equal(flatStyle(windowedScroller.props.style).overflow, 'hidden');
  const firstCell = nodes(windowedScroller).find(node => node.type === 'View' && node.props.style?.position === 'absolute');
  assert.equal(firstCell.props.style.left, 40, 'WindowedRow cell 0 starts at screen x = 160 + 40 = 200');

  // MusicMixesRow on TV clips its horizontal ScrollView at x = 160 with 40px left inset.
  const mh = hooks();
  const mreact = {...mh.react, useLayoutEffect: () => {}};
  const {MusicMixesRow} = await screenModule(new URL('../src-next/kit/music/MusicMixesRow.tsx', import.meta.url), {
    react: mreact,
    'react-native': {ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', RadialGradient: 'RadialGradient', Rect: 'Rect', Stop: 'Stop'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/music-mixes-controller': {mixSaveOnServer: false},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Focusable: 'Focusable'},
    '../theme': {useTheme: () => theme, textLines: () => ({})},
    '../browse/presentation': {browseType: () => ({})},
    '../focus': {FocusRegion: ({children}: any) => children},
    '../overlays': {MenuRow: 'MenuRow', SidePanel: 'SidePanel'},
    '../layout/TVRow': {TVRow: ({children}: any) => children},
    '../layout/model': layoutModel,
  });
  const mixesPort = {
    subscribe: () => () => {},
    getSnapshot: () => ({phase: 'ready', rows: [{id: 'mix-1', name: 'Chill', tint: '#336699', artists: [], more: false, covers: []}]}),
    subscribeRevision: () => () => {},
    getRevision: () => 1,
    captureCaller: () => ({lifetime: {isCurrent: () => true}, dispose() {}}),
    load: async () => {},
    play: async () => {},
    save: async () => {},
  };
  const mixesTree = mh.render(() => MusicMixesRow({port: mixesPort, artwork: () => undefined, reportError() {}}));
  const mixesScroller = nodes(mixesTree).find(node => node.type === 'ScrollView');
  assert.equal(flatStyle(mixesScroller.props.style).marginLeft, 160, 'TV MusicMixesRow clips at x = 160');
  assert.equal(flatStyle(mixesScroller.props.style).overflow, 'hidden');
  assert.equal(mixesScroller.props.contentContainerStyle.paddingLeft, 40, 'TV MusicMixesRow aligns first tile to screen x = 200');

  // LiveFrame on TV clips its horizontal chip ScrollView at x = 160 with 40px left inset.
  const {LiveFrame} = await screenModule(new URL('../src-next/kit/frames/LiveFrame.tsx', import.meta.url), {
    react: h.react,
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    '../layout/TopBar': {TopBar: 'TopBar'},
    '../theme': {useTheme: () => theme},
    '../layout/TVRow': {TVRow: ({children}: any) => children},
    '../layout/model': layoutModel,
    './metrics': {useFrameMetrics: () => ({form: 'tv', gutter: 200, rightGutter: 96, titleTop: 56, headingGap: 20, sectionGap: 44, bottomClear: 96})},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    './SplitFrame': {SplitFrame: ({children}: any) => children},
  });
  const liveTree = LiveFrame({title: 'Live TV', chips: React.createElement('Chip'), list: React.createElement('Guide')});
  const liveChipScroller = nodes(liveTree).find(node => node.type === 'ScrollView' && node.props.horizontal);
  assert.equal(flatStyle(liveChipScroller.props.style).marginLeft, 160, 'TV LiveFrame chips clip at x = 160');
  assert.equal(flatStyle(liveChipScroller.props.style).overflow, 'hidden');
  assert.equal(flatStyle(liveChipScroller.props.contentContainerStyle).paddingLeft, 40, 'TV LiveFrame chips align to screen x = 200');

  // Layer 0 check: TVHomeSpotlight keeps full-bleed hero/preview backdrop at left: 0 (unclipped by rail).
  const {TVHomeSpotlight} = await screenModule(new URL('../src-next/kit/home/HomeTVParts.tsx', import.meta.url), {
    react: h.react,
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, cancelAnimation() {}, useAnimatedStyle: () => ({}), useSharedValue: () => ({value: 0}), withTiming: (v: unknown) => v},
    '../controls': {Button: 'Button'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../frames/metrics': {useFrameMetrics: () => ({gutter: 200, rightGutter: 96})},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({transforms: true, timing: () => ({})})},
  });
  const spotlightTree = TVHomeSpotlight({hero: React.createElement('Hero'), preview: React.createElement('Preview')});
  const previewWrap = nodes(spotlightTree).find(node => node.type === 'View' && node.props.style?.position === 'absolute');
  assert.deepEqual([previewWrap.props.style.top, previewWrap.props.style.right, previewWrap.props.style.bottom, previewWrap.props.style.left], [0, 0, 0, 0], 'Layer 0 hero ambient backdrop remains full-bleed from left: 0 behind the collapsed rail');
  assert.equal(previewWrap.props.style.marginLeft, undefined);
});
