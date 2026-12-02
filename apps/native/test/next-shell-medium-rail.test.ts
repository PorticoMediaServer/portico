import {headerWordmark} from '../src-next/kit/shell/brand';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTheme, nativeType} from '../src-next/kit/theme.ts';
import {hooks, screenModule} from './helpers/screen-harness.mjs';
import * as model from '../src-next/shell/model.ts';
import {sameDestination} from '../src-next/shell/tv-focus.ts';

type Node = {type: unknown; props?: Record<string, unknown>};

function tree(node: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {for (const child of node) tree(child, out); return out;}
  if (!node || typeof node !== 'object') return out;
  const element = node as Node;
  out.push(element);
  tree(element.props?.children, out);
  return out;
}

async function loadMediumRail(h: ReturnType<typeof hooks>, width = 840, edges = {top: false, bottom: false}) {
  const theme = createTheme({isTV: false, width});
  return screenModule(new URL('../src-next/shell/MediumRail.tsx', import.meta.url), {
    react: h.react, 'react-native': {Image: 'Image', ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 24, bottom: 20, left: 0, right: 0})},
    'react-native-svg': {default: 'Svg', Rect: 'Rect'},
    '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    '../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key, number: (value: number) => String(value)}},
    '../kit/controls': {Focusable: 'Focusable'}, '../kit/Icon': {Icon: 'Icon'}, '../kit/artwork': {ProfileFace: 'ProfileFace'},
    '../kit/shell/brand': {headerWordmark}, '../kit/theme': {nativeType, useTheme: () => theme}, '../platform/native-blur': {BlurView: 'BlurView'},
    '../kit/layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges, scroll: {}})},
    './model': model, './tv-focus': {sameDestination}, './ActivityGlyph': {ActivityGlyph: 'ActivityGlyph', activityGlyphLabel: () => 'Server activity: 2 streams'},
  });
}

const focusableIds = (nodes: Node[]) => nodes.filter(node => node.type === 'Focusable').map(node => node.props?.testID).filter((id): id is string => typeof id === 'string');

test('medium rail uses one unified ScrollView with Search -> Home -> Saved at top, Live TV inside libraries, and Settings + Profile at the bottom', async () => {
  const h = hooks();
  const {MediumRail, mediumRailSections} = await loadMediumRail(h, 840);
  const libraries = [{id: 'movies', name: 'Movies', kind: 'movie'}, {id: 'shows', name: 'TV Shows', kind: 'tv'},
    {id: 'tunes', name: 'Music', kind: 'music'}, {id: 'talks', name: 'Audiobooks', kind: 'audiobook'}, {id: 'comics', name: 'Comics', kind: 'comic'}];
  const sections = mediumRailSections(libraries, true);
  assert.deepEqual(sections.core.map((entry: {key: string}) => entry.key), ['search', 'home', 'saved']);
  assert.deepEqual(sections.libraries.map((entry: {key: string}) => entry.key), ['library:movies', 'library:shows', 'library:tunes', 'library:talks', 'library:comics', 'live']);

  const opened: unknown[] = [], profile: unknown[] = [];
  const element = h.render(() => MediumRail({libraries, hasLiveTV: true, destination: {kind: 'home'}, profile: {name: 'D', initial: 'D'} as never,
    unread: true, onNavigate: (next: unknown) => opened.push(next), onProfile: () => profile.push(true), profileRef: {current: null}, short: true}));
  const nodes = tree(element);
  assert.deepEqual(focusableIds(nodes), ['medium-rail-search', 'medium-rail-home', 'medium-rail-saved', 'medium-rail-library:movies', 'medium-rail-library:shows',
    'medium-rail-library:tunes', 'medium-rail-library:talks', 'medium-rail-library:comics', 'medium-rail-live',
    'medium-rail-settings', 'medium-rail-profile']);

  const scrollers = nodes.filter(node => node.type === 'ScrollView');
  assert.equal(scrollers.length, 1, 'one unified ScrollView replaces the nested library-only scroller');
  assert.equal((scrollers[0].props?.contentContainerStyle as {flexGrow?: number})?.flexGrow, 1);
  const inScroller = tree(scrollers[0]);
  assert.deepEqual(focusableIds(inScroller), focusableIds(nodes), 'every navigation destination and bottom control lives inside the unified ScrollView');

  const byId = (id: string) => nodes.find(node => node.props?.testID === id)!;
  assert.deepEqual(focusableIds(tree(byId('medium-rail-core'))), ['medium-rail-search', 'medium-rail-home', 'medium-rail-saved']);
  assert.deepEqual(focusableIds(tree(byId('medium-rail-libraries'))), ['medium-rail-library:movies', 'medium-rail-library:shows',
    'medium-rail-library:tunes', 'medium-rail-library:talks', 'medium-rail-library:comics', 'medium-rail-live']);
  assert.equal((byId('medium-rail-spacer').props?.style as {flexGrow?: number})?.flexGrow, 1);
  assert.deepEqual(focusableIds(tree(byId('medium-rail-bottom'))), ['medium-rail-settings', 'medium-rail-profile']);

  assert.equal((byId('medium-rail-home').props?.accessibilityState as {selected: boolean}).selected, true);
  assert.equal((byId('medium-rail-search').props?.accessibilityState as {selected: boolean}).selected, false);
  assert.equal(byId('medium-rail-library:talks').props?.accessibilityLabel, 'Audiobooks');
  (byId('medium-rail-library:movies').props?.onPress as () => void)();
  (byId('medium-rail-live').props?.onPress as () => void)();
  (byId('medium-rail-saved').props?.onPress as () => void)();
  assert.deepEqual(opened, [{kind: 'library', libraryId: 'movies'}, {kind: 'live'}, {kind: 'saved'}]);
  (byId('medium-rail-profile').props?.onPress as () => void)();
  assert.deepEqual(profile, [true]);
});

test('medium rail drops Live TV when unavailable, omits empty libraries section, and keeps the current library selected', async () => {
  const h = hooks();
  const {MediumRail} = await loadMediumRail(h, 890);
  const element = h.render(() => MediumRail({libraries: [{id: 'shows', name: 'TV Shows', kind: 'tv'}], hasLiveTV: false,
    destination: {kind: 'library', libraryId: 'shows'}, profile: {name: 'D', initial: 'D'} as never, unread: false,
    onNavigate: () => {}, onProfile: () => {}, profileRef: {current: null}, short: false}));
  const nodes = tree(element), ids = focusableIds(nodes);
  assert.deepEqual(ids, ['medium-rail-search', 'medium-rail-home', 'medium-rail-saved', 'medium-rail-library:shows', 'medium-rail-settings', 'medium-rail-profile']);
  const shows = nodes.find(node => node.props?.testID === 'medium-rail-library:shows')!;
  assert.equal((shows.props?.accessibilityState as {selected: boolean}).selected, true);

  const empty = tree(h.render(() => MediumRail({libraries: [], hasLiveTV: false, destination: {kind: 'home'},
    profile: {name: 'D', initial: 'D'} as never, unread: false, onNavigate: () => {}, onProfile: () => {}, profileRef: {current: null}, short: false})));
  assert.equal(empty.some(node => node.props?.testID === 'medium-rail-libraries'), false);

  const liveOnly = tree(h.render(() => MediumRail({libraries: [], hasLiveTV: true, destination: {kind: 'live'},
    profile: {name: 'D', initial: 'D'} as never, unread: false, onNavigate: () => {}, onProfile: () => {}, profileRef: {current: null}, short: false})));
  const liveSection = liveOnly.find(node => node.props?.testID === 'medium-rail-libraries')!;
  assert.deepEqual(focusableIds(tree(liveSection)), ['medium-rail-live']);
});

test('medium rail keeps Notifications, Server activity, Settings, and Profile together at the bottom of the unified rail and renders edge fades on overflow', async () => {
  const prevRequire = Object.getOwnPropertyDescriptor(globalThis, 'require');
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (path: string) => {assert.equal(path, '../../assets/wordmark.png'); return 1;}});
  try {
    const h = hooks();
    const {MediumRail} = await loadMediumRail(h, 1180, {top: true, bottom: true});
    const opened: unknown[] = [];
    const libraries = Array.from({length: 15}, (_, index) => ({id: `lib-${index}`, name: `Library ${index}`, kind: 'movie'}));
    const element = h.render(() => MediumRail({libraries, hasLiveTV: true, destination: {kind: 'home'}, expanded: true, onToggle: () => {},
      profile: {name: 'D', initial: 'D'} as never, unread: true,
      notificationAction: {label: 'Notifications', onPress: () => opened.push('notifications')},
      serverAction: {id: 'server', label: 'Dashboard', onPress: () => opened.push('server')},
      onNavigate: () => {}, onProfile: () => {}, profileRef: {current: null}, short: false}));
    const nodes = tree(element);
    const byId = (id: string) => nodes.find(node => node.props?.testID === id)!;
    assert.equal(nodes.filter(node => node.type === 'ScrollView').length, 1);
    assert.deepEqual(focusableIds(tree(byId('medium-rail-bottom'))), ['medium-rail-notifications', 'medium-rail-server', 'medium-rail-settings', 'medium-rail-profile']);
    assert.equal(focusableIds(tree(byId('medium-rail-libraries'))).length, 16, '15 libraries plus Live TV peer item');
    assert.equal(focusableIds(tree(byId('medium-rail-libraries'))).at(-1), 'medium-rail-live');
    assert.ok(byId('medium-rail-fade-top'));
    assert.ok(byId('medium-rail-fade-bottom'));
    (byId('medium-rail-notifications').props?.onPress as () => void)();
    (byId('medium-rail-server').props?.onPress as () => void)();
    assert.deepEqual(opened, ['notifications', 'server']);

    // Without notificationAction, no dead-end Notifications button is drawn.
    const withoutNotifications = tree(h.render(() => MediumRail({libraries: [{id: 'movies', name: 'Movies', kind: 'movie'}], hasLiveTV: true, destination: {kind: 'home'},
      profile: {name: 'D', initial: 'D'} as never, unread: false, serverAction: {id: 'server', label: 'Dashboard', onPress: () => {}},
      onNavigate: () => {}, onProfile: () => {}, profileRef: {current: null}, short: false})));
    assert.deepEqual(focusableIds(withoutNotifications), ['medium-rail-search', 'medium-rail-home', 'medium-rail-saved', 'medium-rail-library:movies', 'medium-rail-live',
      'medium-rail-server', 'medium-rail-settings', 'medium-rail-profile']);
  } finally {
    if (prevRequire) Object.defineProperty(globalThis, 'require', prevRequire);
    else delete (globalThis as {require?: unknown}).require;
  }
});
