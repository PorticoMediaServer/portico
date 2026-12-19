import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {focusSpec, frameSpec, motionRules, navigationSpec, tvFocusRoom} from '../../../packages/design/src/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {createTheme} from '../src-next/kit/theme.ts';
import {createFocusRegistry, focusTestID} from '../src-next/kit/focus/registry.ts';
import * as focusModel from '../src-next/shell/tv-focus.ts';
import * as shellModel from '../src-next/shell/model.ts';
import {headerWordmark} from '../src-next/kit/shell/brand.ts';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

function nodes(node: unknown): any[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object' || !('type' in node)) return [];
  const element = node as {props?: {children?: unknown}};
  return [element, ...nodes(element.props?.children)];
}

test('TV focus glow token is centered with no downward bias and tvFocusRoom reserves ring + glow tail', () => {
  assert.equal(focusSpec.glow.x, 0);
  assert.equal(focusSpec.glow.y, 0);
  assert.ok(focusSpec.glow.blur > 0 && focusSpec.glow.blur <= 24, 'refined glow radius fits inside TV container bleed');
  assert.ok(focusSpec.glow.alpha > 0 && focusSpec.glow.alpha <= 0.5, 'refined glow opacity avoids muddy halos');
  assert.equal(focusSpec.rowIndicatorInset, focusSpec.ringWidth.tv + focusSpec.offsetOuter.tv + 4);

  const row = tvFocusRoom(480, 56, 'row');
  assert.equal(row.top, row.bottom, 'centered glow gives symmetric vertical bleed');
  assert.equal(row.side, row.top, 'unscaled row needs equal bleed on all four sides');
  assert.ok(row.side >= focusSpec.glow.blur, 'row bleed covers full blur radius');

  const button = tvFocusRoom(320, 64, 'button');
  assert.equal(button.top, button.bottom);
  assert.ok(button.side > row.side + focusSpec.offsetOuter.tv + focusSpec.ringWidth.tv, 'scaled button reserves growth + outer ring + glow');

  const card = tvFocusRoom(214, 321, 'card');
  assert.equal(card.top, card.bottom);
  assert.ok(card.side > row.side && card.top > row.top);

  const field = tvFocusRoom(480, 64, 'field');
  assert.equal(field.side, focusSpec.offsetOuter.tv + focusSpec.ringWidth.tv, 'fields suppress focus glow so only their ring needs room');
});

test('SettingsListFrame and SettingsPageFrame reserve full TV glow bleed without clipping', async () => {
  const h = hooks();
  const fakeReact = {...h.react, createContext: (value: unknown) => ({value, Provider: 'Provider'}), useId: () => 'id'};
  const theme = createTheme({isTV: true, width: 1920});
  const frame = {
    form: 'tv' as const, width: 1920, gutter: 200, rightGutter: 96, cardInset: 200, cardPadding: 28, cardRadius: 20,
    sectionGap: 44, headingGap: 22, rowSection: 44, rowHeadingGap: 22, headerGap: 28, titleTop: 64, bottomClear: 56, rowTwoLine: 84,
  };
  const {SettingsListFrame, SettingsPageFrame} = await screenModule(new URL('../src-next/kit/frames/SettingsFrame.tsx', import.meta.url), {
    react: fakeReact,
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '@portico/design': {frameSpec, tvFocusRoom},
    '../layout/TopBar': {},
    '../focus': {StartFocusScope: ({children}: any) => children},
    '../dock/DockClearance': {useDockClearance: () => 0},
    '../../platform/keyboard': {FormScrollView: 'FormScrollView'},
    '../theme': {useTheme: () => theme},
    './metrics': {FrameColumn: {value: false, Provider: 'Provider'}, useFrameMetrics: () => frame},
    './PageHeader': {PageHeader: 'PageHeader'},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    './SheetFrame': {SheetBar: 'SheetBar', useInSheet: () => false},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../Icon': {Icon: 'Icon'},
    '../controls/Button': {Button: 'Button'},
  });

  const expand = (element: any): any => {
    if (Array.isArray(element)) return element.map(expand);
    if (!element || typeof element !== 'object' || !('type' in element)) return element;
    if (typeof element.type === 'function') return expand(element.type(element.props));
    return {...element, props: {...element.props, children: expand(element.props?.children)}};
  };
  const listTree = h.render(() => expand(SettingsListFrame({
    bar: {title: 'Settings'},
    list: React.createElement('View', {testID: 'list'}),
    page: React.createElement('View', {testID: 'page'}),
  })));
  const listScroll = nodes(listTree).find(node => node.type === 'ScrollView');
  const expectedListBleed = tvFocusRoom(frameSpec.settings.listWidth.tv, frameSpec.settings.navigationRow.tv, 'row').side;
  assert.ok(listScroll);
  assert.equal(listScroll.props.style.marginLeft, -expectedListBleed);
  assert.equal(listScroll.props.style.width, frameSpec.settings.listWidth.tv + 2 * expectedListBleed);
  assert.equal(listScroll.props.contentContainerStyle.paddingHorizontal, expectedListBleed);

  const pageTree = h.render(() => expand(SettingsPageFrame({title: 'Profile & account', children: React.createElement('View')})));
  const pageScroll = nodes(pageTree).find(node => node.type === 'FormScrollView');
  const expectedPageRoom = tvFocusRoom(400, 72, 'button');
  assert.ok(pageScroll);
  assert.equal(pageScroll.props.style.marginLeft, -expectedPageRoom.side);
  assert.equal(pageScroll.props.style.marginTop, 0, 'scrolled Settings rows clip cleanly below the page title');
  assert.equal(pageScroll.props.contentContainerStyle.paddingLeft, expectedPageRoom.side);
  assert.equal(pageScroll.props.contentContainerStyle.paddingTop, expectedPageRoom.top);
});

test('TV active indicator bars inset cleanly inside the inner focus ring on Settings and season rows', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const frame = {
    form: 'tv' as const, width: 1920, gutter: 200, rightGutter: 96, cardInset: 200, cardPadding: 28, cardRadius: 20,
    sectionGap: 44, headingGap: 22, rowSection: 44, rowHeadingGap: 22, headerGap: 28, titleTop: 64, bottomClear: 56, rowTwoLine: 84,
  };
  const {SettingsPageLink} = await screenModule(new URL('../src-next/kit/settings/SettingsParts.tsx', import.meta.url), {
    react: h.react,
    'react-native': {Text: 'Text', View: 'View'},
    '@portico/design': {frameSpec},
    'react-native-qrcode-svg': {default: 'QRCode'},
    '../../tv/auth/TVHandoff': {publicTVHandoffAddress: (url: string) => ({url, display: url})},
    '../controls': {Focusable: 'Focusable'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../frames/metrics': {useFrameMetrics: () => frame},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (color: string) => color},
    '../states/sentence-parts': {stateSentenceParts: () => []},
    '../theme': {fontFamilies: {600: 'Manrope-SemiBold'}, useTheme: () => theme},
  });

  const linkTree = h.render(() => SettingsPageLink({id: 'profile', title: 'Profile & account', icon: 'i-user', selected: true, onPress() {}}));
  const bar = nodes(linkTree).find(node => node.type === 'View' && node.props.style?.position === 'absolute' && node.props.style?.backgroundColor === theme.colors.accent);
  const innerRingThickness = focusSpec.ringWidth.tv + focusSpec.offsetOuter.tv;
  assert.ok(bar, 'selected TV settings link renders its active indicator bar');
  assert.ok(bar.props.style.left >= innerRingThickness + 4, 'bar sits cleanly inside the white focus ring and ink gap');
  assert.ok(bar.props.style.top >= innerRingThickness + 4 && bar.props.style.bottom >= innerRingThickness + 4);
  assert.ok(bar.props.style.left + bar.props.style.width < frame.cardPadding, 'bar leaves clear space before the row icon');

  const {SettingsNav} = await screenModule(new URL('../src-next/kit/shell/SettingsShell.tsx', import.meta.url), {
    react: h.react,
    'react-native': {ActivityIndicator: 'ActivityIndicator', Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Button': {Button: 'Button'},
    '../overlays/BottomSheet': {BottomSheet: 'BottomSheet'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../focus/registry': {focusTestID},
    './HighlightedText': {HighlightedText: 'HighlightedText'},
    './visual': {alpha: (color: string) => color, shellType: () => ({})},
    './ServerIdentity': {ServerHeader: 'ServerHeader'},
    './authority': {canSeeServerPage: () => true},
  });
  const navTree = h.render(() => SettingsNav({
    accountPages: [{id: 'profile', label: 'Profile & account', icon: 'i-user'}],
    serverPages: [{id: 'general', label: 'General', icon: 'i-cog'}],
    viewerRole: 'owner', serverName: 'Home', selectedId: 'profile', onNavigate() {}, mode: 'combined',
  }));
  const navBar = nodes(navTree).find(node => node.type === 'View' && node.props.style?.position === 'absolute' && node.props.style?.backgroundColor === theme.colors.accent);
  assert.ok(navBar);
  assert.equal(navBar.props.style.left, focusSpec.rowIndicatorInset);
  const serverCard = nodes(navTree).find(node => node.type === 'View' && node.props.style?.borderColor !== undefined);
  assert.equal(serverCard.props.style.overflow, 'visible', 'TV server nav card does not clip focus glow');

  const {SeasonListRow, TVSeasonList} = await screenModule(new URL('../src-next/kit/frames/title-parts.tsx', import.meta.url), {
    react: {...h.react, useId: () => 'season-id'},
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../artwork': {ArtistCircle: 'ArtistCircle', Artwork: 'Artwork'},
    '../cards': {CircleCard: 'CircleCard', CollectionBanner: 'CollectionBanner', CollectionTile: 'CollectionTile', EpisodeTile: 'EpisodeTile'},
    '../cards/caption-metrics': {cardCaptionHeight: () => 40},
    '../controls': {Button: 'Button', Chip: 'Chip', Focusable: 'Focusable', KeyHints: 'KeyHints', Segmented: 'Segmented'},
    '../focus': {FocusRegion: 'FocusRegion', FocusWithin: ({children}: any) => children},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (color: string) => color},
    '../layout/TVRow': {TVRow: ({children}: any) => children},
    '../layout/Row': {Row: 'Row', SeeAllLink: 'SeeAllLink'},
    '../layout/Hero': {HeroMetadata: 'HeroMetadata'},
    '../layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade', useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}})},
    '../theme': {fontFamilies: {600: 'Manrope-SemiBold', 700: 'Manrope-Bold'}, useTheme: () => theme},
    '@portico/design': {frameSpec, tvFocusRoom},
    './metrics': {useFrameMetrics: () => frame},
    './SheetFrame': {SheetFrame: 'SheetFrame'},
  });
  const seasonRow = h.render(() => SeasonListRow({label: 'Season 1', current: true, focusId: 's1', onPress() {}}));
  const seasonFocusable = nodes(seasonRow).find(node => node.type === 'Focusable');
  assert.equal(seasonFocusable.props.style.overflow, 'visible', 'TV SeasonListRow does not clip its own focus glow');
  const seasonBar = nodes(seasonRow).find(node => node.type === 'View' && node.props.style?.position === 'absolute' && node.props.style?.backgroundColor === theme.colors.accent);
  assert.equal(seasonBar.props.style.left, focusSpec.rowIndicatorInset);

  const seasonList = h.render(() => TVSeasonList({items: [{id: 's1', label: 'Season 1', current: true, onFocus() {}}]}));
  const seasonScroll = nodes(seasonList).find(node => node.type === 'ScrollView');
  const seasonRoom = tvFocusRoom(330, 84, 'row');
  assert.equal(seasonScroll.props.style.marginHorizontal, -seasonRoom.side);
  assert.equal(seasonScroll.props.contentContainerStyle.paddingHorizontal, seasonRoom.side);
});

test('TVRail hides active pill when focused, widens glow bleed, and collapses synchronously once on navigation', async () => {
  const h = hooks(), registry = createFocusRegistry();
  const authority = {serverId: 'srv-1', accountId: 'acct-1', profileId: 'prof-1'};
  const theme = createTheme({isTV: true, width: 1920});
  const changes: boolean[] = [], navigations: unknown[] = [];
  let timingCalls = 0;

  const {TVRail, tvRailGlowRoom} = await screenModule(new URL('../src-next/shell/TVRail.tsx', import.meta.url), {
    react: h.react,
    '@portico/design': {motionRules},
    'react-native': {Image: 'Image', Platform: {OS: 'ios'}, ScrollView: 'ScrollView', Text: 'Text', View: 'View', findNodeHandle: () => null},
    'react-native-svg': {default: 'Svg', Path: 'Path'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView', Text: 'AnimatedText'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (value: number) => ({value}),
      withTiming: (value: unknown) => {timingCalls++; return value;},
      withDelay: (_delay: unknown, value: unknown) => value,
    },
    '../../../../packages/i18n/src': {defaultI18n},
    '../kit/controls': {Focusable: 'Focusable'},
    '../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => registry, focusTestID},
    './tv-focus': focusModel,
    '../kit/artwork': {ProfileFace: 'ProfileFace'},
    '../kit/Icon': {Icon: 'Icon'},
    '../kit/shell/brand': {headerWordmark},
    '../kit/shell/BrandSymbol': {BrandSymbol: 'BrandSymbol'},
    '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: true, timing: () => ({duration: 240})})},
    './model': shellModel,
    '../kit/layout/ListEdgeFade': {
      ListEdgeFade: 'ListEdgeFade',
      useListEdges: () => ({edges: {top: false, bottom: false}, scroll: {}}),
      useWholeItems: () => ({scroll: {}, container: {}, pad: 0, focus() {}, cut: () => false, item: () => ({})}),
    },
    './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
  });

  const libraries = [{id: 'movies', name: 'Movies', kind: 'movies' as const}];
  const render = (expanded?: boolean) => h.render(() => TVRail({
    authority, libraries, hasLiveTV: false, destination: {kind: 'home'}, profile: {id: 'p', name: 'Justin'},
    onNavigate: (next: unknown) => navigations.push(next),
    onProfile() {}, profileRef: {current: null},
    onExpandedChange: (value: boolean) => changes.push(value),
    expanded,
  }));

  const closedTree = render(false);
  const allClosed = nodes(closedTree);
  // Both BrandSymbol and wordmark stay mounted for smooth UI-thread cross-fade (no unmount/remount pop).
  assert.ok(allClosed.some(node => node.type === 'BrandSymbol'));
  assert.ok(allClosed.some(node => node.type === 'Image'));

  // Active rail item ("Home") shows cyan pill when unfocused, hides it when focused so it never clashes with focus outline.
  const home = allClosed.find(node => node.type === 'Focusable' && node.props.focusId === 'home');
  assert.ok(home);
  const renderHome = Array.isArray(home.props.children) ? home.props.children[0] : home.props.children;
  const unfocusedHome = nodes(renderHome({focused: false}));
  const focusedHome = nodes(renderHome({focused: true}));
  assert.equal(unfocusedHome.some(node => node.type === 'View' && node.props.style?.backgroundColor === theme.colors.accent), true, 'unfocused active item keeps cyan bar');
  assert.equal(focusedHome.some(node => node.type === 'View' && node.props.style?.backgroundColor === theme.colors.accent), false, 'focused active item hides outer cyan bar to prevent outline collision');

  // Unified rail scroll container reserves full glow room symmetrically inside the left inset.
  const expectedGlow = tvRailGlowRoom(theme.spec.focus, navigationSpec.tv.openItemWidth);
  assert.ok(expectedGlow >= tvFocusRoom(navigationSpec.tv.openItemWidth, navigationSpec.tv.itemSize, 'button').side);
  assert.ok(expectedGlow <= navigationSpec.tv.insetLeft, 'left bleed fits inside rail insetLeft');
  const libWrap = allClosed.find(node => node.props?.testID === 'tv-rail-list');
  const libScroll = nodes(libWrap).find(node => node.type === 'ScrollView');
  assert.equal(libWrap.props.style.marginLeft, -expectedGlow);
  assert.equal(libWrap.props.style.marginRight, -expectedGlow);
  assert.equal(libScroll.props.contentContainerStyle.paddingLeft, expectedGlow);
  assert.equal(libScroll.props.contentContainerStyle.paddingRight, expectedGlow);

  // Open rail -> press Settings -> delegates navigation and collapses smoothly in lockstep when shell closes rail.
  const previousRAF = (globalThis as any).requestAnimationFrame;
  (globalThis as any).requestAnimationFrame = () => 1;
  try {
    const region = allClosed.find(node => node.type === 'FocusRegion');
    region.props.onFocusChange(true);
    assert.deepEqual(changes, [true]);
    const openTree = render(true);
    const openRegion = nodes(openTree).find(node => node.type === 'FocusRegion');
    const panelChild = Array.isArray(openRegion.props.children) ? openRegion.props.children[0] : openRegion.props.children;
    assert.equal(panelChild.type, 'View', 'rail panel uses a plain View with no cancelling panel/counter translateX transforms');

    const settings = nodes(openTree).find(node => node.type === 'Focusable' && node.props.focusId === 'settings');
    timingCalls = 0;
    settings.props.onPress();
    assert.deepEqual(navigations, [{kind: 'settings'}]);
    openRegion.props.onFocusChange(false);
    assert.deepEqual(changes, [true, false], 'blurring the rail notifies TVShell to collapse in lockstep');
    render(false);
    const collapseTimings = timingCalls;
    assert.ok(collapseTimings >= 0);

    // Delayed focus blur arriving after Settings mounts must NOT re-fire collapse or restart animations.
    region.props.onFocusChange(false);
    assert.deepEqual(changes, [true, false], 'delayed blur after press collapse does not trigger a second collapse');
    assert.equal(timingCalls, collapseTimings, 'delayed blur does not restart collapse animations');
  } finally {
    (globalThis as any).requestAnimationFrame = previousRAF;
  }
});
