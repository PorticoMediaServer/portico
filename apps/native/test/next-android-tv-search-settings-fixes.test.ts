// @fabric-react
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {focusSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import * as kitModel from '../../../packages/client-core/src/presentation/kit-model';
import {nativeSearchGenreTiles} from '../src-next/screens/search/genre-tiles';
import {nativeSearchEntryKey} from '../src-next/screens/search/model';
import * as keyboardModel from '../src-next/screens/search/keyboard';
import {nativeDestinationFocusIds} from '../src-next/screens/destinations/focus';
import {passthroughFormats} from '../src-next/platform/playback/passthrough-formats';
import * as registryModule from '../src-next/kit/focus/registry';
import * as layerStack from '../src-next/kit/focus/layer-stack';
import * as cellNav from '../src-next/kit/focus/cell-navigation';
import * as controlModel from '../src-next/kit/controls/control-model';
import {createTheme} from '../src-next/kit/theme';
import {hooks, liveOverlayPaint, screenModule} from './helpers/screen-harness.mjs';
import {tvFocusEngine} from './helpers/tv-focus-engine.mjs';

const nodes = (node: any): any[] =>
  Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
const ids = nativeDestinationFocusIds(authority);

const sampleGenres = [
  {id: 'action-adventure', name: 'Action & Adventure', count: 14, backdropPath: '/art/action.jpg', coverPaths: []},
  {id: 'comedy', name: 'Comedy', count: 22, backdropPath: '/art/comedy.jpg', coverPaths: []},
  {id: 'drama', name: 'Drama', count: 31, backdropPath: '/art/drama.jpg', coverPaths: []},
  {id: 'sci-fi', name: 'Sci-Fi', count: 9, backdropPath: '/art/scifi.jpg', coverPaths: []},
] as const;

async function buildTVSearchRig(platform: 'android' | 'tvos') {
  const engine = await tvFocusEngine({platform});
  const React = engine.React;
  const react = {...React, default: React};
  const e = React.createElement;
  const theme = createTheme({isTV: true, width: 1920});
  const motion = {reduce: true, transforms: false, timing: () => ({duration: 0})};

  const {useHostRef} = await screenModule(new URL('../src-next/kit/focus/useHostRef.ts', import.meta.url), {react});
  const covered = await screenModule(new URL('../src-next/kit/focus/CoveredLayer.tsx', import.meta.url), {
    react,
    'react-native': engine.native,
    '../theme': {useTheme: () => theme},
  });
  const regions = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react,
    'react-native': engine.native,
    '../theme': {useTheme: () => theme},
    './registry': registryModule,
    './cell-navigation': cellNav,
    './CoveredLayer': covered,
    './useHostRef': {useHostRef},
  });
  const focus = {
    ...regions,
    ...covered,
    ...registryModule,
    createTVLayerStack: layerStack.createTVLayerStack,
  };
  const pressableProps = new Map<string, Record<string, any>>();
  const SpyPressable = React.forwardRef(function SpyPressable(props: any, ref: any) {
    if (typeof props.testID === 'string') pressableProps.set(props.testID, props);
    return e(engine.native.Pressable, {...props, ref});
  });
  const nativeWithSpy = {...engine.native, Pressable: SpyPressable};

  const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react,
    'react-native': nativeWithSpy,
    'react-native-reanimated': engine.animated,
    '@portico/design': {focusSpec},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => motion},
    './control-model': controlModel,
    './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    '../overlays/OverlayPaintContext': liveOverlayPaint,
    '../focus': focus,
    '../dev-observation': {useNativeObservation: (_facts: unknown, ref: unknown) => ({ref, recordFocus() {}, recordDeclaredStyle() {}})},
  });
  const presentationStub = {
    alpha: (color: string) => color,
    browseType: (fontSize: number, fontWeight: number) => ({fontSize, fontWeight}),
  };
  const {NativeTVKeyboard} = await screenModule(new URL('../src-next/kit/search/TVKeyboard.tsx', import.meta.url), {
    react,
    'react-native': engine.native,
    '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {Focusable},
    '../focus': focus,
    '../focus/useDestinationEntryFocus': {useDestinationEntryFocus() {}},
    '../Icon': {Icon: 'Icon'},
    '../browse/presentation': presentationStub,
    '../theme': {useTheme: () => theme},
    '../../screens/search/keyboard': keyboardModel,
  });
  const ButtonStub = (props: any) => e(Focusable, {
    focusId: props.focusId,
    testID: props.testID,
    disabled: props.disabled,
    onPress: props.onPress,
    style: {width: 180, height: 56},
  }, props.children);
  const {TVSearchResults} = await screenModule(new URL('../src-next/kit/search/TVSearchContent.tsx', import.meta.url), {
    react,
    'react-native': engine.native,
    'react-native-svg': {
      default: 'Svg',
      Defs: 'Defs',
      LinearGradient: 'LinearGradient',
      Stop: 'Stop',
      Rect: 'Rect',
    },
    '../../../../../packages/client-core/src/presentation/kit-model': kitModel,
    '../../../../../packages/client-core/src/presentation/search-model': {},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../frames/metrics': {useFrameMetrics: () => ({width: 1140, rightGutter: 96, headingGap: 16, sectionGap: 32, bottomClear: 48, cardRadius: 12})},
    '../layout/ListEdgeFade': {
      useWholeItems: () => ({scroll: {}, container: {}, pad: 0, focus() {}, cut: () => false, item: () => ({})}),
    },
    './Search': {TopResult: 'TopResult'},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Focusable, Button: ButtonStub, Chip: ButtonStub},
    '../cards/primitives': {},
    '../focus': focus,
    '../Icon': {Icon: 'Icon'},
    '../states': {StateView: 'StateView'},
    '../browse/presentation': presentationStub,
    '../theme': {useTheme: () => theme},
    '../../screens/home/model': {},
    '../../screens/search/model': {nativeSearchEntryKey},
    './TVSearchSection': {TVSearchSection: 'TVSearchSection'},
    '../../screens/search/genre-tiles': {nativeSearchGenreTiles},
  });

  return {engine, React, e, focus, Focusable, NativeTVKeyboard, TVSearchResults, theme, pressableProps};
}

for (const platform of ['android', 'tvos'] as const) {
  test(`BUG-075 (${platform}): D-pad Right across TVKeyboard enters Browse by genre (never snaps back to 'a'/'b') and OK opens GenreBrowsePage`, async () => {
    const {engine, React, e, focus, NativeTVKeyboard, TVSearchResults} = await buildTVSearchRig(platform);
    const registry = registryModule.createFocusRegistry();
    const openedGenres: unknown[] = [];
    let genres: readonly (typeof sampleGenres)[number][] = [];
    let query = '';
    const activation = {visible: true, intent: 'enter' as const, revision: 1};
    const scrollRef = React.createRef();

    function Harness() {
      const view = {
        t: defaultI18n.t,
        state: {
          text: query,
          group: 'all',
          groups: [],
          recent: [],
          search: {phase: 'ready', data: undefined, error: undefined},
          totals: {},
          paging: {},
        },
        landing: {
          phase: genres.length ? 'ready' : 'loading',
          genres,
          initialHeading: 'next.search.browseByGenre',
          emptyHeading: 'next.search.browseInstead',
          error: undefined,
        },
        active: activation,
        typed: query.trim().length > 0,
        empty: false,
        emptyAll: false,
        emptyIn: undefined,
        top: undefined,
        groups: [],
        problem: undefined,
        chips: [],
        chipsDrawn: false,
      };
      return e(focus.FocusProvider, {registry},
        e(engine.native.View, {style: {position: 'absolute', left: 0, top: 0, width: 1920, height: 1080}},
          e(engine.native.View, {style: {position: 'absolute', left: 140, top: 120, width: 420, height: 700}},
            e(NativeTVKeyboard, {
              id: ids.searchKeyboard,
              value: query,
              onChangeText: (next: string) => {query = next;},
              activation,
              leftRegionId: ids.rail,
              rightRegionId: ids.searchResults,
            }),
          ),
          e(engine.native.View, {style: {position: 'absolute', left: 620, top: 120, width: 1180, height: 860}},
            e(TVSearchResults, {
              view,
              ids,
              keyboard: ids.searchKeyboard,
              scroll: scrollRef,
              destination: {selectGroup() {}, useRecent() {}, next: async () => {}, retry: async () => {}},
              runtime: {text: defaultI18n, artwork: () => undefined, reportError() {}, error: () => ({title: ''})},
              explore: {openGenre: (genre: unknown) => {openedGenres.push(genre);}, openAll() {}, load: async () => {}},
              actions: {},
            }),
          ),
        ),
      );
    }

    try {
      // 1. Mount while genres are still loading (empty) -> searchLanding must not mount an empty guide host.
      await engine.render(e(Harness));
      await engine.settle();
      assert.equal(registry.entryAddress(ids.searchLanding), undefined, 'no empty searchLanding region while loading');

      // 2. Genres arrive asynchronously -> FocusItem cells attach immediately inside searchLanding.
      genres = sampleGenres;
      await engine.render(e(Harness));
      await engine.settle();

      const actionGenreTestId = 'tv-search-genre-action-adventure';

      // 3. Verify interior keys ('c', 'd', 'e', 'm') NEVER leak nextFocusRight to searchResults!
      const destC = registry.destinations({regionId: `${ids.searchKeyboard}.row.0`, childId: 'c'});
      const destF = registry.destinations({regionId: `${ids.searchKeyboard}.row.0`, childId: 'f'});
      assert.deepEqual(destC.right, {childId: 'd'}, 'interior key c routes Right to d, not outer region');
      assert.deepEqual(destF.right, {regionId: ids.searchResults}, 'right-column key f routes Right to searchResults');

      // 4. D-pad Right from 'c' steps c -> d -> e -> f -> Action & Adventure (never snapping back to a/b!).
      await engine.focus('native-tv-keyboard-key-c');
      await engine.settle();
      await engine.press('right');
      assert.equal(engine.focused, 'native-tv-keyboard-key-d');
      await engine.press('right');
      assert.equal(engine.focused, 'native-tv-keyboard-key-e');
      await engine.press('right');
      assert.equal(engine.focused, 'native-tv-keyboard-key-f');
      await engine.press('right');
      await engine.settle();
      assert.equal(engine.focused, actionGenreTestId, 'Right from keyboard row 1 edge f enters Action & Adventure');

      // 5. OK/Select on focused Action & Adventure invokes onOpenGenre with the exact genre object.
      await engine.press('select');
      assert.equal(openedGenres.length, 1, 'Select on focused genre card opens GenreBrowsePage');
      assert.equal(openedGenres[0], sampleGenres[0], 'passes exact genre identity to explore.openGenre');

      // 6. D-pad Right from 'm' across row 3 also reaches Action & Adventure (never snapping back to a/b!).
      await engine.focus('native-tv-keyboard-key-m');
      await engine.settle();
      for (const expected of ['n', 'o', 'p', 'q', 'r']) {
        await engine.press('right');
        assert.equal(engine.focused, `native-tv-keyboard-key-${expected}`);
      }
      await engine.press('right');
      await engine.settle();
      assert.equal(engine.focused, actionGenreTestId, 'Right from keyboard row 3 edge r enters Action & Adventure');

      // 7. Right from Clear action button also reaches Action & Adventure and Select opens it.
      await engine.focus('native-tv-keyboard-key-clear');
      await engine.settle();
      await engine.press('right');
      await engine.settle();
      assert.equal(engine.focused, actionGenreTestId, 'Right from Clear enters Action & Adventure');
      await engine.press('select');
      assert.equal(openedGenres.length, 2);
      assert.equal(openedGenres[1], sampleGenres[0]);
    } finally {
      await engine.unmount();
    }
  });
}

test('BUG-075: Focusable omits Pressable onLongPress when no long-press handler is supplied so slow TV frames never cancel onPress', async () => {
  const {engine, e, focus, Focusable, pressableProps} = await buildTVSearchRig('android');
  const registry = registryModule.createFocusRegistry();
  let pressed = 0;
  let longPressed = 0;

  try {
    await engine.render(
      e(focus.FocusProvider, {registry},
        e(focus.FocusRegion, {id: 'test-region', order: ['plain', 'with-long'], entry: 'plain'},
          e(Focusable, {
            focusId: 'plain',
            testID: 'btn-plain',
            style: {width: 200, height: 80},
            onPress: () => {pressed++;},
          }, 'Plain'),
          e(Focusable, {
            focusId: 'with-long',
            testID: 'btn-long',
            style: {width: 200, height: 80},
            onPress: () => {pressed++;},
            onLongPressAction: () => {longPressed++;},
          }, 'With Long'),
        ),
      ),
    );
    await engine.settle();

    const plainPressable = pressableProps.get('btn-plain');
    const longPressable = pressableProps.get('btn-long');
    assert.ok(plainPressable, 'plain Pressable mounted');
    assert.ok(longPressable, 'long-press Pressable mounted');
    assert.equal(plainPressable.onLongPress, undefined, 'no-op onLongPress is omitted so Pressability cannot cancel onPress');
    assert.equal(typeof longPressable.onLongPress, 'function', 'explicit onLongPressAction still binds onLongPress');

    await engine.focus('btn-plain');
    await engine.press('select');
    assert.equal(pressed, 1);
    longPressable.onLongPress();
    assert.equal(longPressed, 1);
  } finally {
    await engine.unmount();
  }
});

test('BUG-075: registry.resolveEntry clears stale detached descendant and falls back across live enabled child regions', () => {
  const registry = registryModule.createFocusRegistry();
  const host = (id: string) => ({requestTVFocus() {}, id});

  registry.configure({id: 'searchResults', entryRegion: 'emptyLanding'});
  registry.configure({id: 'emptyLanding', parent: 'searchResults'});
  registry.configure({id: 'liveSection', parent: 'searchResults', order: ['first'], entry: 'first'});
  registry.attach({regionId: 'liveSection', childId: 'first'}, host('first'));

  // Simulate stale remembered descendant that was unmounted.
  registry.attach({regionId: 'emptyLanding', childId: 'ghost'}, host('ghost'));
  registry.didFocus({regionId: 'emptyLanding', childId: 'ghost'});
  registry.attach({regionId: 'emptyLanding', childId: 'ghost'}, null);

  assert.deepEqual(
    registry.entryAddress('searchResults'),
    {regionId: 'liveSection', childId: 'first'},
    'empty entryRegion falls back to enabled direct child region with an attached leaf',
  );
});

test('BUG-075: shared TV search and focus edits never use CSS inset shorthand (Vega OS compatibility)', () => {
  const files = [
    '../src-next/kit/focus/FocusRegion.tsx',
    '../src-next/kit/focus/registry.ts',
    '../src-next/kit/search/TVSearchContent.tsx',
    '../src-next/kit/controls/Focusable.tsx',
    '../src-next/shell/search-route.tsx',
  ];
  for (const rel of files) {
    const source = fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(/\binset\s*:/.test(source), false, `${rel} must not use CSS inset shorthand`);
  }
});

test('BUG-096: retained TV Search/Genre hosts hide via plain View opacity+display around CoveredLayer so TVFocusGuideView never bleeds through', () => {
  const source = fs.readFileSync(new URL('../src-next/shell/search-route.tsx', import.meta.url), 'utf8');
  assert.equal(/<CoveredLayer[^>]*display:/.test(source), false, 'display: none must live on a plain outer View, never directly on TVFocusGuideView/CoveredLayer');
  assert.match(source, /opacity:\s*active\.visible \|\| stacked \? 1 : 0,\s*display:\s*active\.visible \|\| stacked \? 'flex' : 'none'/);
  assert.match(source, /opacity:\s*live \|\| stackedAll \? 1 : 0,\s*display:\s*live \|\| stackedAll \? 'flex' : 'none'/);
  assert.match(source, /opacity:\s*active \? 1 : 0,\s*display:\s*active \? 'flex' : 'none'/);
});

test('BUG-092: TV Settings This device (Match frame rate, Audio passthrough) and Server connection render descriptions inside SettingsRow cards', async () => {
  const host = hooks();
  const react = {...host.react, default: host.react};
  const runtime = {text: defaultI18n};
  const fakeUseDeviceRows = {
    nativeFrameRateFocusId: 'settings-device-match-frame-rate',
    nativeDynamicRangeFocusId: 'settings-device-match-dynamic-range',
    nativePassthroughFocusId: 'settings-device-audio-passthrough',
    nativeLossNoticesFocusId: 'settings-device-loss-notices',
    nativeSafeModeFocusId: 'settings-device-safe-mode',
    useDisplayMatch: () => ({
      value: 'auto',
      busy: false,
      error: undefined,
      clearError: () => {},
      choose: () => {},
    }),
    usePassthrough: () => ({
      value: 'auto',
      busy: false,
      error: undefined,
      clearError: () => {},
      choose: () => {},
    }),
    useApplePassthrough: () => ({available: false}),
    useLossNotices: () => ({value: false, busy: false, error: undefined, clearError: () => {}, set: () => {}}),
    useSafeMode: () => ({value: false, busy: false, error: undefined, clearError: () => {}, set: () => {}}),
  };

  const playbackRows = await screenModule(new URL('../src-next/pages/shared/settings/DevicePlaybackRows.tsx', import.meta.url), {
    react,
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/controls': {Select: 'StandaloneSelect', Switch: 'Switch'},
    '../../../kit/shell': {SettingsRow: 'SettingsRow'},
    '../../../kit/settings/DeviceRows': {
      DeviceRowBlock: ({children}: {children: unknown}) => children,
      RowValueSelect: 'RowValueSelect',
    },
    '../../../platform/playback/passthrough-formats': {passthroughFormats},
    './useDeviceRows': fakeUseDeviceRows,
  });

  const frameRateTree = host.render(() => playbackRows.NativeFrameRateRow({context: {}, runtime, first: true}));
  const frameRateNodes = nodes(frameRateTree);
  assert.equal(frameRateNodes.some(n => n.type === 'StandaloneSelect'), false, 'Match frame rate must not render standalone Select pill');
  const frameRateRow = frameRateNodes.find(n => n.type === 'SettingsRow');
  assert.ok(frameRateRow, 'Match frame rate renders inside SettingsRow');
  assert.equal(frameRateRow.props.first, true);
  assert.equal(frameRateRow.props.label, defaultI18n.t('next.settingsSpec.account.device.groups.1.rows.0.label'));
  assert.equal(frameRateRow.props.description, defaultI18n.t('next.settingsSpec.account.device.groups.1.rows.0.help'));
  assert.equal(frameRateRow.props.scope, defaultI18n.t('settings.thisDevice'));
  assert.equal(frameRateRow.props.control.type, 'RowValueSelect');
  assert.equal(frameRateRow.props.control.props.focusId, 'settings-device-match-frame-rate');

  const passthroughTree = host.render(() => playbackRows.NativePassthroughRow({context: {}, runtime}));
  const passthroughNodes = nodes(passthroughTree);
  assert.equal(passthroughNodes.some(n => n.type === 'StandaloneSelect'), false, 'Audio passthrough must not render standalone Select pill');
  const passthroughRow = passthroughNodes.find(n => n.type === 'SettingsRow');
  assert.ok(passthroughRow, 'Audio passthrough renders inside SettingsRow');
  assert.equal(passthroughRow.props.label, defaultI18n.t('next.settingsSpec.account.device.groups.1.rows.6.label'));
  assert.equal(passthroughRow.props.description, defaultI18n.t('next.settingsSpec.account.device.groups.1.rows.6.help'));
  assert.equal(passthroughRow.props.scope, defaultI18n.t('settings.thisDevice'));
  assert.equal(passthroughRow.props.control.type, 'RowValueSelect');
  assert.equal(passthroughRow.props.control.props.focusId, 'settings-device-audio-passthrough');

  const formatTree = host.render(() => playbackRows.NativePassthroughRow({context: {}, runtime, format: passthroughFormats[0], first: true}));
  const formatRow = nodes(formatTree).find(n => n.type === 'SettingsRow');
  assert.ok(formatRow, 'Per-format Audio passthrough renders inside SettingsRow');
  assert.equal(formatRow.props.first, true);
  assert.equal(formatRow.props.control.type, 'RowValueSelect');

  const connectionRows = await screenModule(new URL('../src-next/pages/shared/settings/ConnectionRows.tsx', import.meta.url), {
    react,
    '../../../kit/controls': {Button: 'Button', Select: 'StandaloneSelect'},
    '../../../kit/shell': {SettingsRow: 'SettingsRow'},
    '../../../kit/settings/DeviceRows': {
      DeviceRowBlock: ({children}: {children: unknown}) => children,
      RowValueSelect: 'RowValueSelect',
    },
    '../../../pages/shared/settings/useConnectionRows': {
      useConnectionAddress: () => undefined,
      useConnectionStatus: () => undefined,
      useTestConnection: () => ({busy: false, result: undefined, error: undefined, clearError: () => {}, run: () => {}}),
      useInsecureConnections: () => ({
        shown: true,
        value: 'local',
        busy: false,
        error: undefined,
        clearError: () => {},
        options: [{value: 'local', labelKey: 'next.settingsSpec.account.device.advanced.groups.4.rows.3.control.options.1.label'}],
        choose: () => {},
      }),
    },
  });
  const insecureTree = host.render(() => connectionRows.NativeInsecureConnectionsRow({context: {}, t: defaultI18n.t, runtime}));
  const insecureNodes = nodes(insecureTree);
  assert.equal(insecureNodes.some(n => n.type === 'StandaloneSelect'), false, 'Insecure connections must not render standalone Select pill');
  const insecureRow = insecureNodes.find(n => n.type === 'SettingsRow');
  assert.ok(insecureRow, 'Insecure connections renders inside SettingsRow');
  assert.equal(insecureRow.props.first, true);
  assert.equal(insecureRow.props.label, defaultI18n.t('next.settingsSpec.account.device.advanced.groups.4.rows.3.label'));
  assert.equal(insecureRow.props.control.type, 'RowValueSelect');
  assert.equal(insecureRow.props.control.props.focusId, 'settings-device-insecure-connections');
});
