// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src';
import * as design from '@portico/design';
import {createTheme, nativeType} from '../src-next/kit/theme';
import {shellLayout} from '../src-next/shell/model';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createNativeMeasurementRegistry} from '../src-next/dev/layout-dump/registry';
import * as entryRevision from '../src-next/tv/auth/entry-revision';

async function observationModule() {
  const react = {...React, default: React};
  const hostRef = await screenModule(new URL('../src-next/kit/focus/useHostRef.ts', import.meta.url), {react});
  return screenModule(new URL('../src-next/kit/dev-observation.ts', import.meta.url), {react,
    'react-native': {findNodeHandle: (host: {tag: number}) => host.tag}, './focus/useHostRef': hostRef});
}

async function codePresenterModule(modules: Record<string, any>) {
  const layout = await screenModule(new URL('../src-next/kit/frames/TVAuthLayout.tsx', import.meta.url), {
    ...modules, '@portico/design': design, 'react-native-reanimated': {}, '../useMotion': {},
    '../theme': modules['../../kit/theme'], '../artwork': modules['../../kit/artwork'], '../focus': modules['../../kit/focus'],
    '../dev-observation': modules['../../kit/dev-observation'], '../states/StateActionButton': {StateActionButton: 'StateActionButton'},
  });
  return screenModule(new URL('../src-next/tv/auth/TVCodePresenter.tsx', import.meta.url), {
    react: modules.react, 'react-native': modules['react-native'], 'react-native-qrcode-svg': {default: 'QR'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../kit/controls': modules['../../kit/controls'], '../../kit/focus': modules['../../kit/focus'],
    '../../kit/theme': modules['../../kit/theme'],
    '../../screens/destinations/useEntryFocus': modules['../../screens/destinations/useEntryFocus'],
    '../../platform/native-blur': {BlurView: 'Blur', glassRecipe: () => ({nativeBlur: false})},
    './entry-revision': modules['./entry-revision'],
    '../../kit/frames/TVAuthLayout': {...layout, TVAccountActions: (props: any) => layout.TVAccountActions(props)},
  });
}
// Mount the real shared frame and canvas; keep only native hosts as stand-ins.
const drawFrame = (frame: any) => {const canvas = frame.type(frame.props); return canvas.type(canvas.props);};

const flatten = (value: any): any => Array.isArray(value) ? Object.assign({}, ...value.map(flatten)) : value;
const nodes = (node: any): any[] => node?.type?.name === 'TVAccountActions' ? nodes(node.type(node.props)) : Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

test('the TV entry QR screen renders its wordmark, QR card, and Sign in directly to a server secondary action directly', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'require'), previousDev = Object.getOwnPropertyDescriptor(globalThis, '__DEV__');
  Object.defineProperty(globalThis, '__DEV__', {configurable: true, value: false});
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (path: string) => {assert.equal(path, '../../../assets/wordmark.png'); return 'wordmark';}});
  let host: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  try {
    const calls: string[] = [], entries: any[] = [], theme = createTheme({isTV: true, width: 1920});
    let dimensions = {width: 1920, height: 1080}, tree: any, flattenCalls = 0;
    const {TVCodePresenter} = await codePresenterModule({
      react: {...React, default: React}, 'react-native': {ActivityIndicator: 'ActivityIndicator', Image: 'Image', Text: 'Text', View: 'View', ScrollView: 'ScrollView', useWindowDimensions: () => dimensions, StyleSheet: {flatten: (style: unknown) => {flattenCalls++; return flatten(style);}}},
      '../../../../../packages/i18n/src': {defaultI18n}, '../../kit/artwork': {ColourBackdrop: 'Backdrop'}, '../../kit/controls': {Button: 'Button'},
      '../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region'}, '../../kit/theme': {nativeType, useTheme: () => theme},
      '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus: (activation: unknown, address: unknown) => entries.push({activation, address})},
      '../../shell/model': {shellLayout}, '../../kit/dev-observation': await observationModule(),
      './entry-revision': entryRevision,
    });
    const props = {mode: 'portico' as const, body: defaultI18n.t('accounts.consent.portico'), busy: false,
      verificationUri: 'https://web.getportico.tv/tv', verificationUriComplete: 'https://web.getportico.tv/tv#code=7KQM-4TXP', userCode: '7KQM-4TXP',
      onTypeCredentials: () => calls.push('portico'), onBack: () => calls.push('back'), onLocal: () => calls.push('local')};
    host = createFabricHookHost(() => {const provider = TVCodePresenter(props); assert.equal(provider.type, 'Provider'); const child = provider.props.children; tree = drawFrame(child.type(child.props));});
    await act(() => host!.mount());
    assert.deepEqual(calls, [], 'mounting does not contact Portico Services or a media server');
    assert.equal(flattenCalls, 0, 'production does not evaluate diagnostic style flattening');
    const all = nodes(tree), logo = all.find(node => node.type === 'Image');
    assert.equal(tree.props.ref, undefined, 'the production root has no collector ref');
    assert.equal(logo.props.ref, undefined, 'production preserves the original unforwarded Image ref');
    assert.equal(logo.props.source, 'wordmark'); assert.equal(logo.props.accessibilityLabel, defaultI18n.t('accounts.brand'));
    const buttons = all.filter(node => node.type === 'Button');
    assert.deepEqual(buttons.map(node => node.props.children), [defaultI18n.t('accounts.signIn.onTV'), defaultI18n.t('accounts.signIn.local')]);
    assert.equal(buttons.length, 2, 'root TV QR screen shows Sign in with a Portico Account and Sign in directly to a server (no Back button)');
    assert.ok(buttons.every(node => node.props.loading === undefined), 'idle labels reserve no undrawn loading-glyph slot');
    assert.deepEqual(entries[0].address, {regionId: 'tv.auth.portico.code', childId: 'credentials'});
    buttons[0].props.onPress(); buttons[1].props.onPress(); assert.deepEqual(calls, ['portico', 'local']);
    const heading = all.find(node => node.props.accessibilityRole === 'header');
    assert.equal(heading.props.style[1].marginBottom, 22);
    // connect40's `.tvl h1` shadow is part of the one shared account title.
    assert.equal(heading.props.style[1].textShadowColor, 'rgba(7, 16, 24, 0.5)');
    assert.deepEqual(heading.props.style[1].textShadowOffset, {width: 0, height: 2}); assert.equal(heading.props.style[1].textShadowRadius, 30);
    assert.ok(all.filter(node => node !== heading).every(node => !/textShadow/.test(JSON.stringify(node.props.style ?? {}))), 'only the title carries a shadow');
    assert.equal(heading.props.ref, undefined); assert.equal(heading.props.onTextLayout, undefined); assert.equal(heading.props.onLayout, undefined);
    assert.equal(all.find(node => node.type === 'Region').props.style.gap, 20);
    assert.deepEqual(logo.props.style, {position: 'absolute', left: 120, top: 72, width: 174, height: 40});
    // The column starts at the 120 gutter inside a scroll view that starts at the window edge, so a focused
    // control's ring and glow are not clipped; it starts below the wordmark when it is taller than the window.
    const column = all.find(node => node.props.contentContainerStyle?.paddingHorizontal === 120);
    assert.ok(column, 'the account column is padded in from the window edge');
    assert.equal(column.props.style.left, 0); assert.equal(column.props.style.width, 120 * 2 + 900);
    assert.equal(column.props.contentContainerStyle.paddingTop, 72 + 40 + 48);
    dimensions = {width: 1280, height: 800}; props.busy = true;
    await act(() => host!.rerender());
    const canvas = nodes(tree).find(node => node.props.style?.transformOrigin === 'top left');
    assert.equal(canvas.props.style.width, 1920); assert.equal(canvas.props.style.height, 1080);
    assert.deepEqual(canvas.props.style.transform, [{scale: 2 / 3}]); assert.equal(canvas.props.style.top, 40);
    nodes(tree).filter(node => node.type === 'Button').forEach(node => {assert.equal(node.props.disabled, true);});
    assert.equal(entries.at(-1).activation.visible, false);
    assert.equal(flattenCalls, 0, 'production rerenders preserve the zero-evaluation diagnostic boundary');
  } finally {
    await host?.unmount();
    if (previous) Object.defineProperty(globalThis, 'require', previous); else delete (globalThis as {require?: unknown}).require;
    if (previousDev) Object.defineProperty(globalThis, '__DEV__', previousDev); else delete (globalThis as {__DEV__?: unknown}).__DEV__;
  }
});


test('DEV TV heading records only native text events, invalidates changed layout and unregisters replaced/unmounted hosts', async () => {
  const beforeRequire = Object.getOwnPropertyDescriptor(globalThis, 'require'), beforeDev = Object.getOwnPropertyDescriptor(globalThis, '__DEV__');
  const registry = createNativeMeasurementRegistry(), requires: string[] = [];
  Object.defineProperty(globalThis, '__DEV__', {configurable: true, value: true});
  Object.defineProperty(globalThis, 'require', {configurable: true, value: (path: string) => {
    requires.push(path);
    if (path === '../../../assets/wordmark.png') return 'wordmark';
    assert.ok(path === '../../dev/layout-dump/index' || path === '../dev/layout-dump/index');
    return {registerNativeHost: registry.register};
  }});
  let host: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  try {
    let dimensions = {width: 1920, height: 1080}, theme = createTheme({isTV: true, width: 1920}), tree: any;
    const {TVCodePresenter} = await codePresenterModule({
      react: {...React, default: React}, 'react-native': {ActivityIndicator: 'ActivityIndicator', Image: 'Image', Text: 'Text', View: 'View', ScrollView: 'ScrollView', useWindowDimensions: () => dimensions,
        StyleSheet: {flatten}, findNodeHandle: (native: {tag: number}) => native.tag},
      '../../../../../packages/i18n/src': {defaultI18n}, '../../kit/artwork': {ColourBackdrop: 'Backdrop'}, '../../kit/controls': {Button: 'Button'},
      '../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region'}, '../../kit/theme': {nativeType, useTheme: () => theme},
      '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus: () => {}}, '../../shell/model': {shellLayout},
      '../../kit/dev-observation': await observationModule(),
      './entry-revision': entryRevision,
    });
    const props = {mode: 'portico' as const, body: defaultI18n.t('accounts.consent.portico'), busy: false,
      onTypeCredentials: () => {throw new Error('unexpected sign-in');}, onBack: () => {throw new Error('unexpected back');}, onLocal: () => {throw new Error('unexpected local sign-in');}};
    host = createFabricHookHost(() => {const provider = TVCodePresenter(props); const child = provider.props.children; tree = drawFrame(child.type(child.props));});
    await act(() => host!.mount());
    const heading = () => nodes(tree).find(node => node.props.accessibilityRole === 'header');
    const image = () => nodes(tree).find(node => node.type === 'Image');
    const wordmark = {tag: 301}, replacementWordmark = {tag: 302};
    image().props.ref(wordmark);
    assert.equal(registry.read(wordmark)?.kind, 'image');
    assert.equal(registry.read(wordmark)?.semanticId, 'tv-portico-code-wordmark');
    assert.equal(registry.read(wordmark)?.declaredStyleComplete, true);
    assert.deepEqual(registry.read(wordmark)?.flattenedStyle, image().props.style, 'registration declares exactly the existing Image style');
    assert.deepEqual(registry.read(wordmark)?.measuredStyle, {}, 'asset contents and paint are not observed by this hook');
    const imageRef = image().props.ref;
    imageRef(replacementWordmark);
    assert.equal(registry.read(wordmark), undefined);
    assert.equal(registry.read(replacementWordmark)?.kind, 'image');
    const root = {tag: 201}, replacementRoot = {tag: 202};
    tree.props.ref(root);
    assert.equal(registry.read(root)?.kind, 'view');
    assert.equal(registry.read(root)?.semanticId, 'tv-portico-code');
    assert.equal(registry.read(root)?.declaredStyleComplete, true);
    assert.deepEqual(registry.read(root)?.flattenedStyle, {}, 'the root declares no paint of its own');
    assert.equal(tree.props.style.backgroundColor, undefined, 'the page is transparent on its layer: the layer host draws the one backdrop');
    assert.deepEqual(registry.read(root)?.measuredStyle, {});
    tree.props.ref(replacementRoot);
    assert.equal(registry.read(root), undefined);
    assert.equal(registry.read(replacementRoot)?.semanticId, 'tv-portico-code');
    assert.equal(nodes(tree).filter(node => node.type === 'Text' && node.props.accessibilityRole === 'header').length, 1, 'one heading; the help line and terms are not headings');
    const first = {tag: 101}, replacement = {tag: 102};
    heading().props.ref(first);
    const observed = [{x: 0, y: 2, width: 630, height: 88, text: defaultI18n.t('activation.title'), ascender: 70}];
    const event = (tag: number) => ({nativeEvent: {target: tag, lines: observed}});
    heading().props.onTextLayout(event(first.tag));
    assert.deepEqual(registry.read(first)?.lines, observed);
    assert.equal(registry.read(first)?.semanticId, 'tv-portico-code-title');
    assert.equal(registry.read(first)?.declaredStyleComplete, true);
    assert.equal(registry.read(first)?.flattenedStyle.fontSize, 72);
    assert.deepEqual(registry.read(first)?.measuredStyle, {}, 'flattened inputs are never promoted to observed paint/fonts');
    assert.equal(registry.read(first)?.effectiveBackgroundColor, undefined);
    props.busy = true; await act(() => host!.rerender());
    assert.equal(image().props.ref, imageRef, 'the existing Image keeps one stable native callback');
    assert.deepEqual(registry.read(first)?.lines, observed, 'unchanged heading inputs retain its current text event');
    dimensions = {width: 1280, height: 800}; await act(() => host!.rerender());
    assert.equal(registry.read(first)?.lines, undefined);
    heading().props.onTextLayout(event(first.tag));
    heading().props.ref(replacement);
    assert.equal(registry.read(first), undefined);
    heading().props.onTextLayout(event(first.tag));
    assert.equal(registry.read(replacement)?.lines, undefined, 'a replaced native target cannot populate the current lease');
    heading().props.onTextLayout(event(replacement.tag));
    assert.deepEqual(registry.read(replacement)?.lines, observed);
    theme = createTheme({isTV: true, width: 1920, textScale: 1.25}); await act(() => host!.rerender());
    assert.deepEqual(registry.read(replacementRoot)?.flattenedStyle, {});
    assert.deepEqual(registry.read(replacementWordmark)?.flattenedStyle, image().props.style);
    assert.deepEqual(registry.read(replacementRoot)?.measuredStyle, {}, 'declared paint remains separate from native observations');
    assert.equal(registry.read(replacement)?.lines, undefined);
    assert.equal(registry.read(replacement)?.flattenedStyle.fontSize, 90);
    for (const current of [replacementRoot, replacementWordmark, replacement]) assert.equal(registry.read(current)?.declaredStyleComplete, true, 'the current final declaration stays complete after the theme update');
    heading().props.onTextLayout(event(replacement.tag));
    assert.equal(heading().props.onLayout, undefined, 'generic layout delivery cannot erase fresh native text lines');
    assert.deepEqual(registry.read(replacement)?.lines, observed);
    dimensions = {width: 1920, height: 1080}; await act(() => host!.rerender());
    assert.equal(registry.read(replacement)?.lines, undefined);
    assert.deepEqual(registry.read(replacement)?.measuredStyle, {});
    heading().props.onTextLayout(event(replacement.tag));
    await act(() => host!.unmount()); host = undefined;
    assert.equal(registry.read(replacement), undefined);
    assert.equal(registry.read(replacementWordmark), undefined, 'the existing Image lease retires on unmount');
    assert.equal(registry.read(replacementRoot), undefined, 'leaving this existing Welcome view retires the fixture root');
    heading().props.onTextLayout(event(replacement.tag));
    assert.equal(registry.read(replacement), undefined, 'late events after unmount cannot recreate a registration');
    assert.ok(requires.includes('../dev/layout-dump/index'));
  } finally {
    await host?.unmount();
    if (beforeRequire) Object.defineProperty(globalThis, 'require', beforeRequire); else delete (globalThis as {require?: unknown}).require;
    if (beforeDev) Object.defineProperty(globalThis, '__DEV__', beforeDev); else delete (globalThis as {__DEV__?: unknown}).__DEV__;
  }
});
