// @fabric-react
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import type {ComponentType, ReactNode} from 'react';
import {fieldSpec, focusSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {fabricHost, React} from './helpers/fabric-host.mjs';
import {hooks, liveOverlayPaint, screenModule} from './helpers/screen-harness.mjs';
import {createTheme, nativeType} from '../src-next/kit/theme';
import * as controlModel from '../src-next/kit/controls/control-model';
import {createFocusRegistry} from '../src-next/kit/focus/registry';
import {createInitialRegionEntry} from '../src-next/kit/focus/initial-entry';
import * as pageModal from '../src-next/kit/focus/tv-page-modal';
import * as geometry from '../src-next/kit/overlays/geometry';
import * as overlayStack from '../src-next/kit/overlays/overlay-stack';

const theme = createTheme({isTV: true, width: 1920});
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : style && typeof style === 'object'
      ? (style as Record<string, unknown>)
      : {};
const elements = (value: unknown): Array<{type: unknown; props: Record<string, unknown>}> => {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (value && typeof value === 'object' && 'props' in value) {
    const node = value as {type: unknown; props: Record<string, unknown>; children?: unknown[]};
    return [node, ...elements(node.children ?? node.props.children)];
  }
  return [];
};
const childRenderFn = (children: unknown): ((state: {focused: boolean}) => unknown) => {
  const unwrapped = Array.isArray(children) ? children[0] : children;
  assert.equal(typeof unwrapped, 'function', 'keypad key derives focused paint from Focusable state');
  return unwrapped as (state: {focused: boolean}) => unknown;
};

test('TVProfileSwitchPage provides OverlayLayer so Focusable PIN pad keys render full TV focus rings with explicit edges', async () => {
  const react = {...React, default: React};
  const handles: Array<{read: () => Record<string, unknown>}> = [];
  const Pressable = React.forwardRef(({children, style, ...props}: Record<string, unknown>, ref: unknown) =>
    React.createElement(
      'PressableHost',
      {...props, ref, style: typeof style === 'function' ? (style as (state: {pressed: boolean}) => unknown)({pressed: false}) : style},
      typeof children === 'function' ? (children as (state: {pressed: boolean}) => unknown)({pressed: false}) : children,
    ),
  );
  const native = {
    Modal: ({children}: {children?: ReactNode}) => React.createElement('Modal', {}, children),
    Platform: {OS: 'ios', isTV: true},
    Pressable,
    StyleSheet: {create: <T,>(styles: T) => styles, flatten, absoluteFill: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}},
    Text: 'Text',
    View: 'View',
    BackHandler: {addEventListener: () => ({remove() {}})},
  };
  const animated = {
    default: {
      View: 'AnimatedView',
      createAnimatedComponent: (Component: ComponentType<Record<string, unknown>>) =>
        React.forwardRef((props: Record<string, unknown>, ref: unknown) =>
          React.createElement(Component, {...props, ref}),
        ),
    },
    useSharedValue: (initial: number) => React.useRef({value: initial}).current,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => {
      const handle = {read: fn};
      handles.push(handle);
      return fn();
    },
    withTiming: (value: number) => value,
  };
  const paint = await screenModule(new URL('../src-next/kit/overlays/OverlayPaintContext.tsx', import.meta.url), {react});
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {react, 'react-native': native});
  const focusStub = {
    createFocusRegistry,
    FocusProvider: ({children}: {children?: ReactNode}) => React.createElement(React.Fragment, null, children),
    UncoveredWindow: ({children}: {children?: ReactNode}) => React.createElement(React.Fragment, null, children),
    holdTVPageModal: pageModal.holdTVPageModal,
    requestNativeFocus: () => false,
    useCovered: () => false,
    useLayerCovered: () => false,
    useOptionalFocusRegistry: () => null,
    useFocusTarget: ({testID, ref}: {testID?: string; ref?: unknown}) => ({ref, testID, waiting: false, onFocus() {}, onBlur() {}}),
  };
  const overlayHost = await screenModule(new URL('../src-next/kit/overlays/OverlayHost.tsx', import.meta.url), {
    react,
    'react-native': native,
    '../../platform/overlay-keys': {registerOverlayKeys: () => () => {}},
    '../../platform/tv-menu': {captureTVMenuKey: () => () => {}},
    './OverlayPaintContext': paint,
    '../theme': {useTheme: () => theme},
    '../focus': focusStub,
    './geometry': geometry,
    './overlay-stack': overlayStack,
    '../navigation/back': back,
  });
  const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react,
    'react-native': native,
    'react-native-reanimated': animated,
    '@portico/design': {focusSpec, fieldSpec},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({transforms: true, reduce: false, timing: () => ({duration: 120}), effects: {glow: true, shadows: true}})},
    './control-model': controlModel,
    './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayPaintContext': paint,
    '../overlays/OverlayHost': overlayHost,
    '../focus': focusStub,
    '../dev-observation': {useNativeObservation: (_facts: unknown, ref?: unknown) => ({ref, textProps: {}, recordFocus() {}, recordDeclaredStyle() {}})},
  });
  const {TVProfileSwitchPage} = await screenModule(new URL('../src-next/tv/auth/TVProfileSwitchPage.tsx', import.meta.url), {
    react,
    'react-native': native,
    '../../kit/focus': focusStub,
    '../../kit/overlays/native-dismissal': {useNativeDismissal: () => ({visible: true, close() {}, onDismiss() {}})},
    '../../kit/overlays/OverlayHost': overlayHost,
    '../../kit/overlays/OverlayPaintContext': paint,
    '../../kit/shell/Layer': {Layer: ({children}: {children?: ReactNode}) => React.createElement('Layer', {}, children)},
  });

  let focusedSeen = false;
  const leave: {current: (() => void) | undefined} = {current: undefined};
  const host = await fabricHost();
  try {
    await host.render(
      React.createElement(
        TVProfileSwitchPage,
        {leave, onBack() {}, onGone() {}},
        React.createElement(
          Focusable,
          {focusId: '1', testID: 'pin-key-1', focusRadius: 20, style: {width: 148, height: 118}},
          ({focused}: {focused: boolean}) => {
            focusedSeen = focused;
            return React.createElement('Text', {}, '1');
          },
        ),
      ),
    );
    const pressable = () => elements(host.root).find(node => node.type === 'PressableHost')!;
    assert.ok(pressable(), 'renders real Pressable inside TVProfileSwitchPage');
    assert.equal(focusedSeen, false);

    (pressable().props.onFocus as (event: unknown) => void)({});
    await host.settle();
    assert.equal(focusedSeen, true, 'Focusable child receives focused=true inside TVProfileSwitchPage (BUG-030)');

    const rings = elements(pressable()).filter(node => node.type === 'AnimatedView');
    assert.equal(rings.length, 2, 'focused TV PIN key mounts ink gap and outer focus ring');
    for (const ring of rings) {
      const style = flatten(ring.props.style);
      assert.equal(style.inset, undefined, 'ring avoids CSS inset shorthand unsupported on Vega Kepler (BUG-016)');
      assert.equal(typeof style.top, 'number');
      assert.equal(typeof style.right, 'number');
      assert.equal(typeof style.bottom, 'number');
      assert.equal(typeof style.left, 'number');
    }
    const outer = flatten(rings[1]!.props.style);
    assert.equal(outer.borderColor, theme.colors.focus);
    assert.equal(outer.borderWidth, focusSpec.ringWidth.tv);
    assert.equal(handles.at(-1)!.read().opacity, 1, 'focus ring opacity reaches 1');
  } finally {
    await host.unmount();
  }
});

test('TVNumericPad, TVVerificationForm recovery keyboard, and TVIdentityCodeForm elevate focused keys with high-contrast foreground', async () => {
  const h = hooks();
  const registry = createFocusRegistry();
  const baseBindings = {
    react: h.react,
    'react-native': {Text: 'Text', View: 'View', Image: 'Image', AccessibilityInfo: {announceForAccessibility() {}}, useWindowDimensions: () => ({width: 1920, height: 1080})},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable', TextField: 'Field'},
    '../../kit/controls/Focusable': {Focusable: 'Focusable'},
    '../../kit/focus': {FocusProvider: 'Provider', FocusRegion: 'Region', FocusItem: 'Item', useFocusRegistry: () => registry},
    '../../kit/focus/initial-entry': {createInitialRegionEntry},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/overlays/OverlayPaintContext': liveOverlayPaint,
    '../../kit/theme': {nativeType, useTheme: () => theme},
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../platform/tv-play-pause-owner': {useTVPlayPauseOwner: () => () => true},
    '../../kit/frames/TVAuthLayout': {TVAuthLayout: 'Layout'},
    '../../screens/destinations/useEntryFocus': {useDestinationEntryFocus() {}},
    '../../shell/model': {shellLayout: () => ({left: 0, top: 0, width: 1920, height: 1080, scale: 1})},
    './entry-revision': {useTVBusyEntryRevision: () => 0},
  };

  const {TVNumericPad} = await screenModule(new URL('../src-next/tv/auth/TVNumericPad.tsx', import.meta.url), baseBindings);
  const padTree = h.render(() => TVNumericPad({id: 'tv.pin', busy: false, onDigit() {}, onDelete() {}, help: 'Forgot PIN?', onHelp() {}}));
  const padKeys = elements(padTree).filter(node => node.type === 'Focusable');
  assert.equal(padKeys.length, 11, 'digits 0-9 plus delete');
  for (const keyNode of padKeys) {
    const renderChild = childRenderFn(keyNode.props.children);
    const idleNodes = elements(renderChild({focused: false}));
    assert.equal(idleNodes.filter(n => n.type === 'View').length, 0, 'unfocused key mounts no filled focus surface');
    const focusedNodes = elements(renderChild({focused: true}));
    const surface = focusedNodes.find(n => n.type === 'View');
    assert.ok(surface, 'focused key paints an elevated surface fill');
    const surfaceStyle = flatten(surface!.props.style);
    assert.deepEqual([surfaceStyle.top, surfaceStyle.right, surfaceStyle.bottom, surfaceStyle.left], [0, 0, 0, 0]);
    assert.equal(surfaceStyle.inset, undefined);
    assert.equal(surfaceStyle.backgroundColor, theme.colors.text);
    const glyph = focusedNodes.find(n => n.type === 'Text' || n.type === 'Icon')!;
    const foreground = glyph.type === 'Icon' ? glyph.props.color : flatten(glyph.props.style).color;
    assert.equal(foreground, theme.colors.ink, 'focused key glyph uses high-contrast ink foreground');
  }

  const {TVVerificationForm} = await screenModule(new URL('../src-next/tv/auth/TVVerificationForm.tsx', import.meta.url), {
    ...baseBindings,
    './TVNumericPad': {TVNumericPad: 'Pad', TVCodeBoxes: 'Boxes'},
  });
  const verifyScope = TVVerificationForm({kind: 'portico', code: '', recovery: true, recoveryCode: '', busy: false, onCodeChange() {}, onRecoveryCodeChange() {}, onRecoveryChange() {}, onSubmit() {}, onBack() {}});
  const verifyChild = [verifyScope.props.children].flat()[0];
  const verifyTree = h.render(() => verifyChild.type(verifyChild.props));
  const recoveryKey = elements(verifyTree).find(node => node.type === 'Focusable' && node.props.focusId === 'A')!;
  const focusedRecovery = elements(childRenderFn(recoveryKey.props.children)({focused: true}));
  assert.equal(flatten(focusedRecovery.find(n => n.type === 'View')!.props.style).backgroundColor, theme.colors.text);
  assert.equal(flatten(focusedRecovery.find(n => n.type === 'Text')!.props.style).color, theme.colors.ink);

  const idSource = readFileSync(new URL('../src-next/tv/auth/TVIdentityCodeForm.tsx', import.meta.url), 'utf8');
  assert.match(idSource, /\{\(\{focused\}\)\s*=>/);
  assert.match(idSource, /top:\s*0,\s*right:\s*0,\s*bottom:\s*0,\s*left:\s*0,\s*borderRadius:\s*14,\s*backgroundColor:\s*theme\.colors\.text/);
  assert.match(idSource, /color:\s*focused\s*\?\s*theme\.colors\.ink\s*:/);
});

test('TV focus ring primitives avoid CSS inset shorthand and TV modal lifecycles publish OverlayLayer', () => {
  const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const rel of [
    '../src-next/kit/controls/Focusable.tsx',
    '../src-next/kit/controls/TextField.tsx',
    '../src-next/tv/layout/TVArtFocus.tsx',
    '../src-next/kit/artwork/Profiles.tsx',
  ]) {
    const source = stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
    assert.equal(/\binset\s*:/.test(source), false, `${rel} must use explicit top/right/bottom/left instead of CSS inset shorthand`);
  }
  for (const rel of [
    '../src-next/tv/auth/TVProfileSwitchPage.tsx',
    '../src-next/shell/NativeContentLinks.tsx',
  ]) {
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(source, /OverlayLayer\.Provider\s+value=\{layer\}/, `${rel} must provide its overlay layer to descendants`);
  }
  for (const rel of [
    '../src-next/kit/player/DiscTitlesSheet.tsx',
    '../src-next/kit/player/VersionChooser.tsx',
    '../src-next/kit/player/WatchOverlayViews.tsx',
  ]) {
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.match(source, /<FocusBoundary[^>]*layer=\{layer\}/, `${rel} must pass its overlay layer to FocusBoundary`);
  }
});
