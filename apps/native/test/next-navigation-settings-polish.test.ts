import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {frameSpec, tvFocusRoom} from '../../../packages/design/src/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {createWindowedCollection} from '../../../packages/client-core/src/collections/windowed.ts';
import {createTheme} from '../src-next/kit/theme.ts';
import * as layoutModel from '../src-next/kit/layout/model.ts';
import {itemSelection} from '../src-next/kit/layout/types.ts';
import {nativeSlotOwnerKey, projectNativeSlots} from '../src-next/kit/focus/windowed-slots.ts';
import {createFocusRegistry} from '../src-next/kit/focus/registry.ts';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const nodes = (node: unknown): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : node && typeof node === 'object' && 'type' in node
    ? [node, ...nodes((node as {props?: {children?: unknown}}).props?.children)]
    : [];

const expand = (element: any): any => {
  if (Array.isArray(element)) return element.map(expand);
  if (!element || typeof element !== 'object' || !('type' in element)) return element;
  if (typeof element.type === 'function') return expand(element.type(element.props));
  return {...element, props: {...element.props, children: expand(element.props?.children)}};
};

// BUG-025 (1/3): Late onDismissed after programmatic Back must not bump ScreenStack generation.
test('BUG-025: TouchStacks ignores late onDismissed for an already-popped occurrence without remounting the stack', async () => {
  const h = hooks();
  let resyncs = 0;
  const popped: string[] = [];
  const root = {occurrence: 'nav:1', route: {kind: 'shell', destination: {kind: 'library', libraryId: 'films'}}, destination: {kind: 'library', libraryId: 'films'}};
  const detail = {occurrence: 'nav:2', route: {kind: 'title', entry: {id: 'm1'}}, destination: {kind: 'library', libraryId: 'films'}};
  let snapshot = {active: 'libraries', stacks: [{tab: 'libraries', presentations: [root, detail]}]};
  const port = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    renderRoute: () => React.createElement('View', {testID: 'detail'}),
    commitNativePop: (occurrence: string) => {popped.push(occurrence); return true;},
    selectTab() {},
    reselectTab() {},
  };
  const {TouchStacks} = await screenModule(new URL('../src-next/shell/TouchStacks.tsx', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect, default: {...h.react, useLayoutEffect: h.react.useEffect}},
    'react-native': {Platform: {OS: 'ios'}, StyleSheet: {absoluteFill: {}}, View: 'View'},
    'react-native-reanimated': {
      default: {View: 'Animated.View'},
      Easing: {linear: () => 0},
      ReduceMotion: {Never: 'never'},
      useAnimatedStyle: () => ({}),
      useSharedValue: (value: number) => ({value}),
      withTiming: (value: number) => value,
    },
    'react-native-screens': {ScreenStack: 'ScreenStack', ScreenStackItem: 'ScreenStackItem'},
    '../kit/navigation/stack-slot': {NativeStackSlotOutlet: 'NativeStackSlotOutlet'},
    '../kit/shell/Layer': {Layer: 'Layer'},
    '../kit/layout/page-inset': {pageInsetElement: (_inset: number, node: unknown) => node},
    '../kit/overlays/OverlayPaintContext': {OverlayPaintProvider: ({children}: any) => children, useOverlayPaintMode: () => ({interactive: true})},
    './routes': {isModalRoot: () => false},
  });

  const render = () => h.render(() => expand(TouchStacks({
    port, slots: {}, tier: 'full', background: '#000',
    renderShell: () => React.createElement('View', {testID: 'library'}),
    onResync: () => {resyncs++;},
  })));

  const withDetail = render();
  const stackBefore = nodes(withDetail).find(n => n.type === 'ScreenStack');
  const detailItem = nodes(withDetail).find(n => n.type === 'ScreenStackItem' && n.props.screenId === 'nav:2');
  assert.ok(stackBefore && detailItem);
  assert.equal(stackBefore.props.key, 0);

  // Programmatic Back removes `detail` from presentations first, then native onDismissed arrives late.
  snapshot = {active: 'libraries', stacks: [{tab: 'libraries', presentations: [root]}]};
  render();
  detailItem.props.onDismissed({nativeEvent: {dismissCount: 1}});
  const afterLateDismiss = render();
  const stackAfter = nodes(afterLateDismiss).find(n => n.type === 'ScreenStack');
  assert.equal(stackAfter.props.key, 0, 'late onDismissed must not bump ScreenStack key and remount Library');
  assert.equal(resyncs, 0);
  assert.deepEqual(popped, []);

  // Genuine native swipe pop (occurrence still present) still commits via port.commitNativePop.
  snapshot = {active: 'libraries', stacks: [{tab: 'libraries', presentations: [root, detail]}]};
  const withDetailAgain = render();
  const swipeItem = nodes(withDetailAgain).find(n => n.type === 'ScreenStackItem' && n.props.screenId === 'nav:2');
  swipeItem.props.onDismissed({nativeEvent: {dismissCount: 1}});
  assert.deepEqual(popped, ['nav:2']);
  assert.equal(resyncs, 0);
});

// BUG-025 (2/3): WindowedGrid restores initialOffset, reports A-Z jump offset, and FocusAnchor does not cancel mount restore.
test('BUG-025: WindowedGrid restores initialOffset on mount and immediately reports A-Z scrollToIndex offsets', async () => {
  const h = hooks(), offset = {value: 0}, moved: {offset: number; immediate: boolean}[] = [], measured: number[] = [];
  const anchor = {offset, scrollRef: {current: null}, move: (value: number, immediate: boolean) => moved.push({offset: value, immediate}), anchor() {}, stop() {}};
  const react = {...h.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
  const items = Array.from({length: 40}, (_, i) => `movie-${i}`);
  const collection = createWindowedCollection({fetchPage: async () => ({items, total: items.length}), pageSize: 40, maxResidentPages: 4, keyOf: (value: string) => value});
  collection.ensureRange(0, 39); await new Promise<void>(resolve => setImmediate(resolve));
  const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
    react: {...react, default: react}, 'react-native': {View: 'View'},
    'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 1024})}, './FocusAnchor': {useFocusAnchor: () => anchor},
    './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
  });
  const ref: {current: {scrollToIndex: (index: number) => void; scrollToOffset: (value: number) => void} | null} = {current: null};
  try {
    const firstRender = h.render(() => WindowedGrid({
      collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null,
      itemWidth: 180, itemHeight: 300, initialOffset: 640, onScrollOffset: (value: number) => measured.push(value),
    }, ref));
    assert.deepEqual(firstRender.props.contentOffset, {x: 0, y: 640}, 'passes initialOffset to ScrollView contentOffset');
    firstRender.props.onLayout({nativeEvent: {layout: {width: 900, height: 700}}});
    h.render(() => WindowedGrid({
      collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null,
      itemWidth: 180, itemHeight: 300, initialOffset: 640, onScrollOffset: (value: number) => measured.push(value),
    }, ref));
    assert.deepEqual(moved, [{offset: 640, immediate: true}], 'restores exact initialOffset on first measured layout');
    assert.equal(offset.value, 640);

    // A-Z rail jump immediately reports its target offset so popping back restores the jumped row.
    ref.current!.scrollToIndex(20);
    assert.ok(measured.length === 1 && measured[0]! > 0, 'scrollToIndex reports the jumped offset immediately');
    assert.equal(moved.at(-1)?.offset, measured[0]);
  } finally {collection.dispose();}
});

// BUG-025 (3/3): useLibraryGrid restores remembered offset on activation restore and ignores covered scroll events.
test('BUG-025: useLibraryGrid preserves scroll memory across Title push/pop and restores on activation return', async () => {
  const h = hooks();
  const effects: (() => void)[] = [];
  const react = {
    ...h.react,
    useEffect: (fn: () => void) => {effects.push(fn);},
    useLayoutEffect: (fn: () => void) => {effects.push(fn);},
  };
  let memory = {firstVisibleIndex: 12, offset: 912};
  let active = {visible: true, intent: 'enter' as 'enter' | 'restore', revision: 1};
  const collection = createWindowedCollection({fetchPage: async () => ({items: [], total: 40}), pageSize: 40, maxResidentPages: 4, keyOf: String});
  const destination = {
    subscribe: () => () => {},
    getSnapshot: () => source,
    getMemory: () => memory,
    remember: (first: number, value: number) => {memory = {firstVisibleIndex: first, offset: value};},
    setQuery() {},
  };
  const source: any = {
    library: {id: 'films', kind: 'movie', name: 'Films'},
    tab: {id: 'movies', shows: 'grid', pivot: 'movies'},
    phase: 'ready',
    capabilities: {fields: [], sorts: [], quickFilters: []},
    predicates: [],
    sort: {field: 'title', direction: 'asc'},
    queryRevision: 2,
    collection,
    memory,
  };
  const activation = {subscribe: () => () => {}, getSnapshot: () => active};
  const runtime: any = {
    text: {t: (k: string) => k},
    reportError() {},
    registerScrollToTop: () => () => {},
  };
  const {useLibraryGrid} = await screenModule(new URL('../src-next/pages/shared/library/useLibrary.ts', import.meta.url), {
    react,
    '../../../../../../packages/client-core/src/presentation/card-shape': {shapeFor: () => 'poster'},
    '@portico/design': {heroSpec: {}},
    '../../../../../../packages/i18n/src': {defaultI18n: {t: (k: string) => k, number: String}},
    '../../../../../../packages/client-core/src/presentation/kit-model': {browseToolbarModel: () => ({applied: []})},
    '../../../../../../packages/client-core/src/presentation/library-tabs': {libraryTabs: () => []},
    '../../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: () => ''},
    '../../../../../../packages/client-core/src/library-summary': {visibleLibraryCounts: () => []},
    '../../../screens/share/share-actions': {shareLinkActions: () => []},
    '../../../screens/library/model': {nativeLibraryCanSave: () => false, nativeLibraryEntryKey: String},
    '../../../screens/library/applied-filters': {libraryAppliedFilters: () => []},
    '../../../screens/library/jump': {libraryAlphabetRail: () => true},
    '../../../screens/destinations/focus': {createDestinationEntryFocus: () => ({}), nativeDestinationFocusIds: () => ({})},
    '../../../screens/destinations/useTVPageBack': {useTVPageBack() {}},
    '../../../kit/focus/useDestinationEntryFocus': {useDestinationEntryFocus() {}},
    '../../../kit/focus': {useFocusRegistry: () => ({})},
    '../../../kit/home/tv-focus-candidate': {tvFocusHeroCandidate: () => undefined},
    '../../../kit/layout': {tvFocusHeroSpec: {}, useFocusAnchor: () => ({})},
    '../../../kit/states/usePullRefresh': {usePullRefresh: () => undefined},
    './useFirstScanning': {useFirstScanning: () => false},
  });
  const calls: string[] = [];
  const flush = () => {while (effects.length) effects.shift()!();};
  try {
    let grid = h.render(() => useLibraryGrid({activation, destination, runtime, labels: {} as any, owner: false} as any, source, false));
    grid.grid.current = {
      scrollToIndex: (i: number) => calls.push(`index:${i}`),
      scrollToOffset: (y: number) => calls.push(`offset:${y}`),
      scrollToLetter() {},
    };
    flush();
    assert.equal(grid.initialOffset, 912);
    assert.deepEqual(calls, [], 'remounting with queryRevision > 0 must not scroll to index 0');

    // Push Title Detail (covered): stray scroll=0 events while covered must not overwrite memory.
    active = {visible: false, intent: 'enter', revision: 2};
    grid = h.render(() => useLibraryGrid({activation, destination, runtime, labels: {} as any, owner: false} as any, source, false));
    flush();
    grid.onScrollOffset(0);
    grid.onVisibleRange(0, 7);
    assert.deepEqual(memory, {firstVisibleIndex: 12, offset: 912}, 'covered scroll events must not clobber remembered position');

    // Pop Back to Library (restore): restores the exact remembered pixel offset.
    active = {visible: true, intent: 'restore', revision: 3};
    grid = h.render(() => useLibraryGrid({activation, destination, runtime, labels: {} as any, owner: false} as any, source, false));
    flush();
    assert.deepEqual(calls, ['offset:912'], 'returning from Movie Detail restores the exact scroll offset');
  } finally {collection.dispose();}
});

// BUG-055: SettingsRow array description renders as one naturally wrapping Text (no flexWrap+flexShrink clipping).
test('BUG-055: SettingsRow renders multi-part metadata as one wrapping Text and SettingsDataList separates cards', async () => {
  const h = hooks();
  const {SettingsRow} = await screenModule(new URL('../src-next/kit/shell/SettingsControls.tsx', import.meta.url), {
    react: h.react,
    'react-native': {StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 390, height: 844})},
    '../../../../../packages/i18n/src/index': {defaultI18n: {t: (id: string) => id, number: String}},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Select': {Select: 'Select'},
    '../controls/row-control': {RowControlContext: {Provider: 'Provider', value: false}},
    '../overlays/Menu': {Menu: 'Menu'},
    '../artwork/Artwork': {Artwork: 'Artwork'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => ({isTV: false, platform: 'phone', colors: new Proxy({}, {get: () => '#000'}), type: {}, textScale: 1})},
    '../focus/registry': {focusTestID: (a: string, b: string) => `${a}.${b}`},
    './HighlightedText': {HighlightedText: 'HighlightedText'},
    './visual': {alpha: () => '#000', shellType: () => ({})},
    './SettingsRowTarget': {SettingsRowTargetContext: {value: {}}, SettingsRowFlash: 'SettingsRowFlash'},
  });
  const parts = ['Owner', 'qa-weekend@portico-test.invalid', 'All libraries', 'No limit', 'Owner · Kids · PIN Test', '18 Dec 2026'];
  const row = SettingsRow({label: 'qaweekend', description: parts, onPress() {}});
  const all = nodes(row);
  assert.equal(all.some(n => n.type === 'View' && n.props?.style?.flexWrap === 'wrap'), false, 'no flexWrap row that triggers Android Yoga cross-axis clipping');
  const textOf = (children: unknown): string => Array.isArray(children) ? children.map(textOf).join('') : typeof children === 'string' ? children : '';
  const descText = all.find(n => n.type === 'Text' && textOf(n.props?.children).includes('qa-weekend@portico-test.invalid'));
  assert.ok(descText, 'renders all metadata parts in one naturally wrapping Text');
  assert.equal(textOf(descText.props.children), parts.join('   '));

  const {SettingsDataList} = await screenModule(new URL('../src-next/kit/settings/SettingsDataList.tsx', import.meta.url), {
    react: h.react, 'react-native': {FlatList: 'FlatList', View: 'View'}, '../frames/metrics': {useFrameMetrics: () => ({bottomClear: 24, sectionGap: 16})},
  });
  const list = SettingsDataList({items: ['a', 'b'], itemKey: String, row: () => React.createElement('View'), itemGap: 12});
  assert.equal(typeof list.props.ItemSeparatorComponent, 'function');
  assert.equal(list.props.ItemSeparatorComponent().props.style.height, 12);
});

// BUG-046: TV Licences Back moves to top-left (showTVBack), SettingsPageFrame clears Now Playing pill & clips scroll below title.
test('BUG-046: TV Licences uses top-left showTVBack and SettingsPageFrame clears Now Playing pill and title on scroll', async () => {
  const h = hooks();
  const {LicencesPage} = await screenModule(new URL('../src-next/pages/touch/settings/LicencesPage.tsx', import.meta.url), {
    react: h.react,
    '../../../kit/frames': {SettingsPageFrame: 'SettingsPageFrame'},
    '../../../kit/settings/LicenceRows': {LicenceRows: 'LicenceRows'},
    '../../../kit/states': {StateView: 'StateView'},
    '../../shared/settings/useLicences': {useLicences: () => ({t: (k: string) => k, title: 'Open-source licenses', data: {}, selected: undefined, rows: [], select() {}, back() {}})},
  });
  const licenceTree = LicencesPage({current: () => true, onBack() {}});
  assert.equal(licenceTree.props.showTVBack, true, 'LicencesPage uses top-left TV Back instead of top-right actions');
  assert.equal(licenceTree.props.actions, undefined, 'no top-right Back action that overlaps the TV Now Playing pill');

  const fakeReact = {...h.react, createContext: (value: unknown) => ({value, Provider: 'Provider'}), useId: () => 'id'};
  const theme = createTheme({isTV: true, width: 1920});
  const frame = {
    form: 'tv' as const, width: 1920, gutter: 200, rightGutter: 96, cardInset: 200, cardPadding: 28, cardRadius: 20,
    sectionGap: 44, headingGap: 22, rowSection: 44, rowHeadingGap: 22, headerGap: 28, titleTop: 64, bottomClear: 56, rowTwoLine: 84,
  };
  let tvPillClear = 472;
  const {SettingsPageFrame} = await screenModule(new URL('../src-next/kit/frames/SettingsFrame.tsx', import.meta.url), {
    react: fakeReact,
    'react-native': {ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '@portico/design': {frameSpec, tvFocusRoom},
    '../layout/TopBar': {},
    '../focus': {StartFocusScope: ({children}: any) => children},
    '../dock/DockClearance': {useDockClearance: () => 0, useTVDockClearance: () => tvPillClear},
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
  const tree = h.render(() => expand(SettingsPageFrame({title: 'This device', children: React.createElement('View')})));
  const scroll = nodes(tree).find(n => n.type === 'FormScrollView');
  assert.equal(scroll.props.style.marginTop, 0, 'scroll viewport starts below the header so rows never collide behind This device');
  assert.equal(scroll.props.contentContainerStyle.paddingTop, tvFocusRoom(400, 72, 'button').top, 'keeps top focus glow room inside scroll content');
});

// BUG-047: Modal FocusBoundary detaches parent region, Settings dialogs wire returnFocusRef, and focusSearch ignores overlay teardown.
test('BUG-047: TV Settings dialogs wire explicit returnFocusRef and OverlayHost restores before releasing opener retention', async () => {
  const h = hooks();
  const {DeviceAboutRows} = await screenModule(new URL('../src-next/pages/touch/settings/DeviceAboutRows.tsx', import.meta.url), {
    react: h.react,
    '../../../kit/controls': {Button: 'Button'},
    '../../../kit/frames': {AboutNote: 'AboutNote', PanelBlock: 'PanelBlock'},
    '../../../kit/overlays': {Banner: 'Banner', Dialog: 'Dialog'},
    '../../../kit/overlays/surface': {OverlayFootRow: 'OverlayFootRow'},
    '../../../kit/shell': {SettingsRow: 'SettingsRow'},
    '../../../kit/states': {StateView: 'StateView'},
    '../../../kit/theme': {useTheme: () => ({isTV: true})},
    '../../../platform/build-id': {BUILD_ID: '1'},
    '../../shared/settings/useDeviceAbout': {
      deviceHelpAddress: 'help',
      useDeviceAbout: () => ({openLicences() {}, help() {}, retry() {}}),
      useDeviceReport: () => ({active: true, busy: false, sent: false, open() {}, close() {}, send() {}}),
    },
  });
  const aboutTree = h.render(() => DeviceAboutRows({context: {appVersion: '1.0', serverName: 'Demo'}, t: (k: string) => k, runtime: {error: () => ({})}} as any));
  const aboutNodes = nodes(aboutTree);
  const reportRow = aboutNodes.find(n => n.type === 'SettingsRow' && n.props.testID === 'settings-send-app-log');
  const reportDialog = aboutNodes.find(n => n.type === 'Dialog' && n.props.testID === 'settings-send-app-log-confirm');
  assert.ok(reportRow?.props.focusRef && reportDialog?.props.returnFocusRef === reportRow.props.focusRef, 'Send a report? dialog returns focus directly to its triggering row');

  const h2 = hooks();
  const {AccountSecurityPanel} = await screenModule(new URL('../src-next/pages/shared/settings/AccountSecurityPanel.tsx', import.meta.url), {
    react: h2.react,
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/controls': {Button: 'Button', TextField: 'TextField'},
    '../../../kit/settings/SecurityParts': {EnrolmentCode: 'EnrolmentCode', PasswordMeter: 'PasswordMeter', SecuritySheet: 'SecuritySheet', SecurityText: 'SecurityText'},
    '../../../kit/shell': {SettingsGroup: 'SettingsGroup', SettingsRow: 'SettingsRow'},
    '../../../kit/states': {StateView: 'StateView'},
    '../../../kit/theme': {useTheme: () => ({isTV: true})},
    './HostedSignInPanel': {NativeHostedSignInPanel: 'NativeHostedSignInPanel'},
    './useLocalAccountSecurity': {
      useLocalAccountSecurity: () => ({
        allowed: true, hosted: false, showing: true, label: 'Devices', busy: false, devices: [], mode: 'main',
        open() {}, dismiss() {}, cancel() {}, go() {},
      }),
    },
  });
  const secTree = h2.render(() => AccountSecurityPanel({kind: 'devices', t: (k: string) => k, runtime: {error: () => ({})}} as any));
  const secNodes = nodes(secTree);
  const devicesRow = secNodes.find(n => n.type === 'SettingsRow' && n.props.testID === 'settings-panel-devices');
  const devicesSheet = secNodes.find(n => n.type === 'SecuritySheet' && n.props.id === 'account-security-devices');
  assert.ok(devicesRow?.props.focusRef && devicesSheet?.props.returnFocusRef === devicesRow.props.focusRef, 'Devices dialog returns focus directly to the Devices row');
  assert.ok(devicesSheet?.props.initialFocusRef, 'Devices dialog sets initialFocusRef for TV focus entry');

  // OverlayHost calls focusTarget BEFORE releasing opener retention on cleanup.
  const oh = hooks();
  const events: string[] = [];
  const registry = createFocusRegistry();
  const originalRetain = registry.retain.bind(registry);
  registry.retain = address => {
    const release = originalRetain(address);
    return () => {events.push('releaseOpener'); release();};
  };
  let cleanup: (() => void) | undefined;
  const ohReact = {...oh.react, createContext: (value: unknown) => ({value, Provider: 'Provider'}), useLayoutEffect: (fn: () => void | (() => void)) => {const out = fn(); if (typeof out === 'function') cleanup = out;}};
  const {useOverlayLifecycle} = await screenModule(new URL('../src-next/kit/overlays/OverlayHost.tsx', import.meta.url), {
    react: {...ohReact, default: ohReact},
    'react-native': {Platform: {OS: 'ios', isTV: true}, StyleSheet: {create: (s: unknown) => s, absoluteFill: {}}, View: 'View'},
    '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}},
    '../../platform/tv-menu': {captureTVMenuKey: () => () => {}},
    './OverlayPaintContext': {OverlayPaintProvider: 'OverlayPaintProvider', useOverlayPaintMode: () => ({visible: true, interactive: true, root: true}), useOverlayPaintReturnCurrent: () => () => true},
    '../theme': {useTheme: () => ({layers: {menu: 10}})},
    '../focus': {
      FocusProvider: 'FocusProvider',
      requestNativeFocus: () => {events.push('restoreFocus'); return true;},
      useLayerCovered: () => false,
      useOptionalFocusRegistry: () => registry,
    },
    './geometry': {containsPoint: () => false},
    './overlay-stack': await import('../src-next/kit/overlays/overlay-stack.ts'),
    '../navigation/back': {registerBack: () => () => {}},
    '../controls/touch-focus': {noteTouch() {}},
  });
  registry.mountRegion('settings.rows.profile', {});
  registry.attach({regionId: 'settings.rows.profile', childId: 'settings-panel-devices'}, {requestTVFocus: () => {events.push('restoreFocus');}}, {});
  registry.didFocus({regionId: 'settings.rows.profile', childId: 'settings-panel-devices'});
  const triggerHost = {requestTVFocus: () => {events.push('restoreFocus');}} as any;
  oh.render(() => useOverlayLifecycle(true, true, () => {}, undefined, {current: triggerHost}, 0, 'account-security-devices', true));
  assert.ok(cleanup);
  cleanup!();
  assert.deepEqual(events, ['restoreFocus', 'releaseOpener'], 'restores focus to triggering row before releasing opener retention');
});

test('BUG-025 Wave 2: WindowedGrid guards against spurious pop-transition y=0 resets until user scrolls', async () => {
  const h = hooks(), offset = {value: 0}, moved: number[] = [], directCalls: number[] = [], measured: number[] = [];
  const anchor = {
    offset,
    scrollRef: {current: {scrollTo: ({y}: {y: number}) => directCalls.push(y)}},
    move: (value: number) => moved.push(value),
    anchor() {},
    stop() {},
  };
  const react = {...h.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
  const items = Array.from({length: 60}, (_, i) => `movie-${i}`);
  const collection = createWindowedCollection({fetchPage: async () => ({items, total: items.length}), pageSize: 60, maxResidentPages: 4, keyOf: (value: string) => value});
  collection.ensureRange(0, 59); await new Promise<void>(resolve => setImmediate(resolve));
  const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
    react: {...react, default: react}, 'react-native': {View: 'View'},
    'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 1024})}, './FocusAnchor': {useFocusAnchor: () => anchor},
    './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
  });
  const ref: {current: {scrollToOffset: (value: number, options?: {restore?: boolean}) => void} | null} = {current: null};
  try {
    const first = h.render(() => WindowedGrid({
      collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null,
      itemWidth: 180, itemHeight: 300, onScrollOffset: (value: number) => measured.push(value),
    }, ref));
    assert.equal(first.props.contentInsetAdjustmentBehavior, 'never');
    assert.equal(first.props.automaticallyAdjustContentInsets, false);
    first.props.onLayout({nativeEvent: {layout: {width: 900, height: 700}}});
    const laidOut = h.render(() => WindowedGrid({
      collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null,
      itemWidth: 180, itemHeight: 300, onScrollOffset: (value: number) => measured.push(value),
    }, ref));
    ref.current!.scrollToOffset(900, {restore: true});
    assert.equal(directCalls.at(-1), 900, 'restores via direct scrollTo as well as FocusAnchor');
    // Spurious UIKit pop-transition scroll event to y=0 must be ignored and re-asserted.
    laidOut.props.onScroll({contentOffset: {y: 0}});
    assert.deepEqual(measured, [], 'spurious y=0 during restore guard must not overwrite scroll memory');
    assert.equal(directCalls.at(-1), 900, 're-asserts remembered offset after spurious y=0');
    // Once the user begins dragging, the restore guard clears and y=0 is respected.
    laidOut.props.onScrollBeginDrag();
    laidOut.props.onScroll({contentOffset: {y: 0}});
    assert.deepEqual(measured, [0], 'real user scroll to y=0 after drag start is reported');
  } finally {collection.dispose();}
});

test('BUG-047 Wave 2: tvOS Menu native-gone dismissal ends modal presence immediately and re-confirms drifted opener focus', async () => {
  const {React: FabricReact} = await import('./helpers/fabric-host.mjs');
  const {act, createFabricHookHost} = await import('./helpers/fabric-hooks.mjs');
  const {useNativeModalPresence} = await screenModule(new URL('../src-next/kit/overlays/native-dismissal.ts', import.meta.url), {
    react: {...FabricReact, default: FabricReact}, 'react-native': {Platform: {OS: 'ios'}}, '../focus/layer-stack': {LAYER_FOCUS_WAIT_MS: 60_000},
  });
  const view = {present: true, shown: true, closing: false, now: undefined as any};
  const host = createFabricHookHost(() => {view.now = useNativeModalPresence(view.present, view.shown, 60_000, view.closing);});
  await host.mount();
  try {
    assert.equal(view.now.mounted, true);
    assert.equal(view.now.visible, true);
    // D16: UIKit fires onDismiss first on Menu, then onRequestClose starts the closing fade (present still true).
    await act(() => view.now.onDismiss());
    view.closing = true;
    await act(() => host.rerender());
    assert.equal(view.now.mounted, false, 'retires mounted immediately once UIKit dismissed and overlay is closing');
    assert.equal(view.now.visible, false);
    // Stays unmounted on subsequent renders during the remaining exit window.
    await act(() => host.rerender());
    assert.equal(view.now.mounted, false);
    // Re-opening mounts cleanly on a new presentation token.
    view.closing = false;
    await act(() => host.rerender());
    assert.equal(view.now.mounted, true);
    assert.equal(view.now.visible, true);
  } finally {await host.unmount();}

  // OverlayHost re-confirms opener focus on tvOS next frame if UIKit drifted focus to the top row.
  const oh = hooks();
  const focusCalls: string[] = [];
  const frames: (() => void)[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  (globalThis as any).requestAnimationFrame = (cb: () => void) => {frames.push(cb); return frames.length;};
  try {
    const registry = createFocusRegistry();
    let cleanup: (() => void) | undefined;
    const ohReact = {...oh.react, createContext: (value: unknown) => ({value, Provider: 'Provider'}), useLayoutEffect: (fn: () => void | (() => void)) => {const out = fn(); if (typeof out === 'function') cleanup = out;}};
    const {useOverlayLifecycle} = await screenModule(new URL('../src-next/kit/overlays/OverlayHost.tsx', import.meta.url), {
      react: {...ohReact, default: ohReact},
      'react-native': {Platform: {OS: 'ios', isTV: true}, StyleSheet: {create: (s: unknown) => s, absoluteFill: {}}, View: 'View'},
      '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}},
      '../../platform/tv-menu': {captureTVMenuKey: () => () => {}},
      './OverlayPaintContext': {OverlayPaintProvider: 'OverlayPaintProvider', useOverlayPaintMode: () => ({visible: true, interactive: true, root: true}), useOverlayPaintReturnCurrent: () => () => true},
      '../theme': {useTheme: () => ({layers: {menu: 10}})},
      '../focus': {
        FocusProvider: 'FocusProvider',
        requestNativeFocus: () => {focusCalls.push('restore'); return true;},
        useLayerCovered: () => false,
        useOptionalFocusRegistry: () => registry,
      },
      './geometry': {containsPoint: () => false},
      './overlay-stack': await import('../src-next/kit/overlays/overlay-stack.ts'),
      '../navigation/back': {registerBack: () => () => {}},
      '../controls/touch-focus': {noteTouch() {}},
    });
    registry.mountRegion('settings.rows.device', {});
    registry.attach({regionId: 'settings.rows.device', childId: 'settings-app-version'}, {requestTVFocus() {}}, {});
    registry.attach({regionId: 'settings.rows.device', childId: 'settings-send-app-log'}, {requestTVFocus() {}}, {});
    registry.didFocus({regionId: 'settings.rows.device', childId: 'settings-send-app-log'});
    const triggerHost = {requestTVFocus() {}} as any;
    oh.render(() => useOverlayLifecycle(true, true, () => {}, undefined, {current: triggerHost}, 0, 'settings-send-app-log-confirm', true));
    cleanup!();
    assert.equal(focusCalls.length, 1);
    // Simulate UIKit Menu teardown drifting focus to the top row ('settings-app-version').
    registry.didFocus({regionId: 'settings.rows.device', childId: 'settings-app-version'});
    assert.equal(frames.length, 1);
    frames.shift()!();
    assert.equal(focusCalls.length, 2, 're-dispatches focus to opener when tvOS drifted to top row');
    // Once focus lands on the opener, subsequent frames stop re-dispatching.
    registry.didFocus({regionId: 'settings.rows.device', childId: 'settings-send-app-log'});
    frames.shift()!();
    assert.equal(focusCalls.length, 2, 'stops re-dispatching once opener holds focus');
  } finally {
    (globalThis as any).requestAnimationFrame = origRaf;
  }
});

test('BUG-025 Wave 3: WindowedGrid preserves deep A-Z offset (y > 4000) across lower-bound total growth, contentSize updates, and non-zero pop drift', async () => {
  const h = hooks(), offset = {value: 0}, moved: number[] = [], directCalls: number[] = [], measured: number[] = [];
  const anchor = {
    offset,
    scrollRef: {current: {scrollTo: ({y}: {y: number}) => directCalls.push(y)}},
    move: (value: number) => moved.push(value),
    anchor() {},
    stop() {},
  };
  const react = {...h.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
  const page0 = Array.from({length: 60}, (_, i) => `movie-${i}`);
  const fetchPage = async () => ({items: page0, total: 60, totalIsLowerBound: true});
  const collection = createWindowedCollection({fetchPage, pageSize: 60, maxResidentPages: 4, keyOf: (value: string) => value});
  collection.ensureRange(0, 29); await new Promise<void>(resolve => setImmediate(resolve));
  const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
    react: {...react, default: react}, 'react-native': {View: 'View'},
    'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 1024})}, './FocusAnchor': {useFocusAnchor: () => anchor},
    './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
  });
  const ref: {current: {scrollToOffset: (value: number, options?: {restore?: boolean}) => void} | null} = {current: null};
  const renderGrid = () => h.render(() => WindowedGrid({
    collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null,
    itemWidth: 180, itemHeight: 300, onScrollOffset: (value: number) => measured.push(value),
  }, ref));
  try {
    const first = renderGrid();
    first.props.onLayout({nativeEvent: {layout: {width: 900, height: 700}}});
    let tree = renderGrid();

    // Restore a deep A-Z letter offset (y = 5400, e.g. O/N) while only Page 0 (60 items, height < 5400) is known.
    ref.current!.scrollToOffset(5400, {restore: true});
    assert.ok(directCalls.at(-1)! > 0 && directCalls.at(-1)! < 5400, 'temporarily clamps while only lower-bound page 0 height exists');

    // Spurious pop-transition drift (both y=0 and non-zero y=24) must not corrupt offset.value or report to memory.
    tree.props.onScroll({contentOffset: {y: 0}});
    tree.props.onScroll({contentOffset: {y: 24}});
    assert.deepEqual(measured, [], 'spurious pop drift must not clobber remembered deep offset');
    assert.ok(offset.value > 1000, 'UI-thread scrollOffset shared value stays protected from spurious reset');

    // Once the full library total arrives (240 items -> height ~19,000px), the unclamped deep offset 5400 is restored.
    collection.learn!(fetchPage, {total: 240});
    tree = renderGrid();
    assert.equal(directCalls.at(-1), 5400, 'advances to the full deep offset once total/height settles');
    assert.equal(offset.value, 5400);

    // Late native contentSize settlement during pop transition reasserts the exact deep offset.
    const callsBeforeContentSize = directCalls.length;
    tree.props.onContentSizeChange(900, 19000);
    assert.ok(directCalls.length > callsBeforeContentSize && directCalls.at(-1) === 5400, 'onContentSizeChange reasserts deep restore target');

    // Spurious drift after full total settled is still blocked until user drags.
    tree.props.onScroll({contentOffset: {y: 0}});
    assert.deepEqual(measured, []);
    assert.equal(directCalls.at(-1), 5400);

    // User interaction clears the guard and normal scrolling resumes.
    tree.props.onScrollBeginDrag();
    tree.props.onScroll({contentOffset: {y: 1200}});
    assert.deepEqual(measured, [1200]);
  } finally {collection.dispose();}
});
