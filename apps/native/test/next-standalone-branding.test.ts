// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {frameSpec, tvAccountSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme, nativeType} from '../src-next/kit/theme';
import {screenModule} from './helpers/screen-harness.mjs';

const react = {...React, default: React}, t = defaultI18n.t;
const fill = {position: 'absolute' as const, top: 0, right: 0, bottom: 0, left: 0};
const expand = (node: any): any => Array.isArray(node) ? node.map(expand)
  : typeof node?.type === 'function' ? expand(node.type(node.props))
    : node?.props ? {...node, props: {...node.props, children: expand(node.props.children)}} : node;
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style ?? {};

function wordmarkAsset(t: any) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'require');
  Object.defineProperty(globalThis, 'require', {configurable: true, value: () => 'wordmark'});
  t.after(() => {if (previous) Object.defineProperty(globalThis, 'require', previous); else Reflect.deleteProperty(globalThis, 'require');});
}

async function stateLayout(isTV: boolean, width = 390) {
  const theme = createTheme({isTV, width});
  const native = {ActivityIndicator: 'Spinner', Image: 'Image', Platform: {OS: 'ios', isTV}, StyleSheet: {absoluteFill: fill, absoluteFillObject: fill, create: (value: any) => value, flatten: flat}, Text: 'Text', View: 'View'};
  const {BrandBar} = await screenModule(new URL('../src-next/kit/states/BrandBar.tsx', import.meta.url), {
    react, 'react-native': native, 'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 47, bottom: 0, left: 0, right: 0})}, '@portico/design': {frameSpec},
    '../../../../../packages/i18n/src': {defaultI18n}, '../shell/brand': {headerWordmark: {phone: {width: 100, height: 24}}}, '../theme': {useTheme: () => theme},
  });
  const {StateLayout} = await screenModule(new URL('../src-next/kit/states/StateLayout.tsx', import.meta.url), {
    react: {...react, useEffect() {}, default: {...React, useEffect() {}}}, 'react-native': native, '@portico/design': {tvAccountSpec}, '../../kit/states/BrandBar': {BrandBar},
    'react-native-reanimated': {default: {View: 'Animated'}, useSharedValue: (value: number) => ({value}), useAnimatedStyle: (style: () => any) => style(), withTiming: (value: number) => value},
    '../Icon': {Icon: 'Icon'}, '../theme': {nativeType, useTheme: () => theme}, '../useMotion': {useMotion: () => ({timing: () => ({})})},
    '../../platform/native-blur': {BlurView: 'Blur', glassRecipe: () => ({nativeBlur: false})}, '../../platform/keyboard': {useKeyboardHeight: () => 0},
    '../overlays/TVDesignCanvas': {TVDesignCanvas: 'Canvas'}, './CountdownRing': {CountdownRing: 'Ring'}, './StateActionButton': {StateActionButton: 'StateAction'},
  });
  return (props: any) => nodes(expand(StateLayout({title: 'Title', ...props})));
}

test('every full-page state draws the Portico wordmark on phone, tablet and TV; one inside the app does not', async t => {
  wordmarkAsset(t);
  for (const [isTV, width] of [[false, 390], [false, 1024], [true, 1920]] as const) {
    const draw = await stateLayout(isTV, width);
    assert.equal(draw({standalone: true}).filter(node => node.type === 'Image' && node.props.source === 'wordmark').length, 1);
    assert.equal(draw({}).some(node => node.type === 'Image'), false, 'the app\'s own header is above this one');
    const held = draw({standalone: true, avatar: React.createElement('Avatar')});
    assert.equal(held.filter(node => node.type === 'Avatar').length, 1, 'the signed-in person stays in view from screen to screen');
  }
});

test('a waiting page spins inside the same 54 point disc an icon sits in, so opening a server does not shift', async t => {
  wordmarkAsset(t);
  const draw = await stateLayout(false);
  const disc = (all: any[], type: string) => all.find(node => flat(node.props.style).width === 54 && nodes(node.props.children).some(child => child.type === type));
  assert.ok(disc(draw({standalone: true, loading: true}), 'Spinner')); assert.ok(disc(draw({standalone: true, icon: 'i-server'}), 'Icon'));
});

test('the one lesser way out of a waiting page is a quiet text link, never the bright button', async t => {
  wordmarkAsset(t);
  for (const isTV of [false, true]) {
    const all = (await stateLayout(isTV, isTV ? 1920 : 390))({standalone: true, loading: true, detailsPresentation: 'quiet', detailsAction: {id: 'choose-another', label: 'Choose another server', onPress() {}}});
    const actions = all.filter(node => node.type === 'StateAction');
    assert.equal(actions.length, 1); assert.notEqual(actions[0].props.variant, 'primary'); assert.equal(actions[0].props.action.trailingIcon, undefined);
    if (!isTV) assert.equal(actions[0].props.style.height, 44, 'still a full touch target');
    else assert.equal(actions[0].props.variant, 'link');
  }
});

test('Sign out of Portico Account asks the same thing everywhere: whose account, what leaves this device, Sign out, Cancel', async () => {
  for (const isTV of [false, true]) {
    const theme = createTheme({isTV, width: isTV ? 1920 : 390}), pressed: string[] = [];
    const {PorticoAccountSignOutConfirm} = await screenModule(new URL('../src-next/kit/accounts/PorticoAccountSignOutConfirm.tsx', import.meta.url), {
      react, 'react-native': {Text: 'Text'}, '../../../../../packages/i18n/src': {defaultI18n}, '../../platform/device-platform': {deviceNoun: isTV ? 'device.noun.fireTV' : 'device.noun.iPhone'},
      '../frames/TVAuthLayout': {TVAuthLayout: 'TVAuthLayout'}, '../overlays': {BottomSheet: 'BottomSheet'}, '../theme': {useTheme: () => theme},
      '../../kit/accounts/ServersRouteParts': {ServerSignOutBody: 'Body', ServerSignOutFooter: 'Footer', ServerSignOutText: 'Words'},
    });
    const tree = PorticoAccountSignOutConfirm({name: 'alex@example.com', testID: 'test', signOut: {id: 'out', onPress: () => pressed.push('out')}, cancel: {id: 'back', onPress: () => pressed.push('back')}});
    const who = t('web.chooser.signedInAs', {name: 'alex@example.com'}), device = t(isTV ? 'device.noun.fireTV' : 'device.noun.iPhone');
    const body = isTV ? tree.props.body : nodes(tree).find(node => node.type === 'Words').props.body;
    assert.equal(tree.type, isTV ? 'TVAuthLayout' : 'BottomSheet'); assert.equal(tree.props.title, t('accounts.signOut.porticoTitle'));
    assert.ok(body.includes(device), `names this device (${device})`);
    if (isTV) {
      assert.equal(tree.props.eyebrow, who);
      assert.deepEqual([tree.props.primaryAction.label, tree.props.secondaryAction.label], [t('action.signOut'), t('action.cancel')]);
      tree.props.primaryAction.onPress(); tree.props.secondaryAction.onPress();
    } else {
      assert.ok(nodes(tree).some(node => node.type === 'Text' && node.props.children === who));
      const footer = tree.props.footer.props;
      assert.deepEqual([footer.label, footer.cancelLabel], [t('action.signOut'), t('action.cancel')]);
      footer.onConfirm(); footer.onCancel(); tree.props.onOpenChange(false);
    }
    assert.deepEqual(pressed, isTV ? ['out', 'back'] : ['out', 'back', 'back'], 'swiping the sheet away cancels');
  }
});
