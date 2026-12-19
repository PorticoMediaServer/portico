// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import React, {type ReactElement, type ReactNode} from 'react';
import {transformSync} from 'rolldown/utils';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {hooks, screenModule} from './helpers/screen-harness.mjs';
import {createTheme, fontFamilies, nativeType, titleLine, textLine, textLines} from '../src-next/kit/theme.ts';
import * as model from '../src-next/screens/settings-live/owner-dashboard/model.ts';
import * as nowPlaying from '../../../packages/client-core/src/server-admin/now-playing.ts';

const keyboardListeners = new Map<string, (event?: any) => void>();
Object.assign(globalThis, {__porticoKeyboardControllerListeners: keyboardListeners});
const state = {
  viewport: {width: 390, height: 844, scale: 1, fontScale: 1},
  insets: {top: 47, bottom: 34, left: 0, right: 0},
  theme: createTheme({isTV: false, width: 390}),
  fontFamilies,
  nativeType,
  titleLine,
  textLine,
  textLines,
};
const stateKey = '__porticoBottomSheetFooterTest';
Object.assign(globalThis, {[stateKey]: state});
const moduleURL = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const nativeStub = new URL('./react-native-stub.mjs', import.meta.url).href;
const native = moduleURL(`export * from ${JSON.stringify(nativeStub)};
  export const Platform={OS:'android',isTV:false};
  export const View='View',Text='Text',Pressable='Pressable',Modal='Modal',ScrollView='ScrollView',FlatList='FlatList',TVFocusGuideView='TVFocusGuideView',ActivityIndicator='ActivityIndicator';
  export const Image='Image', ImageBackground='ImageBackground', PixelRatio={get:()=>1,getFontScale:()=>1,roundToNearestPixel:n=>n};
  export const Animated={View:'NativeAnimatedView',createAnimatedComponent:c=>c,Value:class{constructor(value){this.value=value}}};
  export const Easing={bezier:()=>v=>v,linear:v=>v,out:v=>v,in:v=>v,inOut:v=>v};
  export const TextInput=Object.assign(()=>null,{State:{currentlyFocusedInput:()=>null}});
  export const LayoutAnimation={configureNext(){},Types:{keyboard:'keyboard'}};
  export const Keyboard={addListener:(name,callback)=>{const m=globalThis.__porticoKeyboardControllerListeners;m.set(name,callback);return {remove(){m.delete(name);}};}};
  export const BackHandler={addEventListener:()=>({remove(){}})};
  export const TVEventControl={enableTVMenuKey(){},disableTVMenuKey(){}};
  export const useWindowDimensions=()=>globalThis.${stateKey}.viewport;
  const flatten=s=>Array.isArray(s)?Object.assign({},...s.map(flatten)):s??{};
  export const StyleSheet={create:s=>s,flatten,absoluteFill:{position:'absolute',top:0,right:0,bottom:0,left:0}};`);
const theme = moduleURL(`const s=globalThis.${stateKey}; export const activeTextScale=()=>s.theme.textScale; export const useTheme=()=>s.theme; export const fontFamilies=s.fontFamilies; export const nativeType=s.nativeType; export const titleLine=s.titleLine; export const textLine=s.textLine; export const textLines=s.textLines;`);
const reanimated = moduleURL(`import {useRef} from ${JSON.stringify(import.meta.resolve('react'))};
  export const useSharedValue=value=>useRef({value}).current,useAnimatedStyle=fn=>fn(),cancelAnimation=()=>{},withTiming=value=>value,withSpring=value=>value,withDelay=(_,value)=>value,runOnJS=fn=>fn,runOnUI=fn=>fn,useAnimatedRef=()=>useRef(null),useAnimatedScrollHandler=()=>{},useAnimatedReaction=()=>{},scrollTo=()=>{};
  export const Easing={bezier:()=>v=>v,linear:v=>v},ReduceMotion={Never:'never'};
  export default {View:'AnimatedView',ScrollView:'AnimatedScrollView',createAnimatedComponent:c=>c};`);
const gesture = moduleURL(`const pan=()=>new Proxy({}, {get:()=>()=>pan()}); export const Gesture={Pan:pan}; export const GestureDetector='GestureDetector';`);
const svg = moduleURL(`export default 'Svg'; export const Defs='Defs',LinearGradient='LinearGradient',RadialGradient='RadialGradient',Rect='Rect',Stop='Stop',Path='Path',Circle='Circle',Ellipse='Ellipse',Line='Line',Polyline='Polyline',Polygon='Polygon',G='G',ClipPath='ClipPath',Mask='Mask',Use='Use',Text='SvgText';`);

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react-native') return {url: native, shortCircuit: true};
    if (specifier === 'react-native-reanimated') return {url: reanimated, shortCircuit: true};
    if (specifier === 'react-native-gesture-handler') return {url: gesture, shortCircuit: true};
    if (specifier === '@react-native-masked-view/masked-view') return {url: moduleURL(`export default 'MaskedView';`), shortCircuit: true};
    if (specifier === 'react-native-svg') return {url: svg, shortCircuit: true};
    if (specifier === '@react-native-community/blur') return {url: moduleURL(`export const BlurView='BlurView';`), shortCircuit: true};
    if (specifier === 'react-native-safe-area-context') return {url: moduleURL(`export const useSafeAreaInsets=()=>globalThis.${stateKey}.insets;`), shortCircuit: true};
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:') && /\/kit\/theme(?:\.ts)?$/.test(new URL(specifier, context.parentURL).pathname)) return {url: theme, shortCircuit: true};
    try {return next(specifier, context);} catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error;
      for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        try {return next(specifier + suffix, context);} catch (retry) {if ((retry as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw retry;}
      }
      throw error;
    }
  },
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const filename = fileURLToPath(url);
    const result = transformSync(filename, readFileSync(filename, 'utf8'), {lang: 'tsx', jsx: {runtime: 'automatic'}, target: 'es2022'});
    if (result.errors.length) throw new AggregateError(result.errors, `Cannot transform ${filename}`);
    return {format: 'module', source: result.code, shortCircuit: true};
  },
});

const {BottomSheet} = await import('../src-next/kit/overlays/BottomSheet.tsx');
const {OwnerSheetFooter} = await import('../src-next/kit/dashboard/OwnerParts.tsx');
const {Button} = await import('../src-next/kit/controls/Button.tsx');

type Element = ReactElement<Record<string, any>>;
const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const elements = (node: ReactNode): Element[] =>
  Array.isArray(node) ? node.flatMap(elements) : React.isValidElement<Record<string, any>>(node) ? [node, ...elements(node.props.children)] : [];
const ofType = (node: ReactNode, type: unknown) => elements(node).filter(element => element.type === type);
const flatten = (style: any): Record<string, any> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style ?? {};
const translateY = (style: any): number => {
  const transforms: Array<{translateY?: number}> = flatten(style).transform ?? [];
  return transforms.reduce((sum, entry) => sum + (typeof entry?.translateY === 'number' ? entry.translateY : 0), 0);
};
async function mount(component: any, props: any) {
  let tree: ReactNode;
  const host = createFabricHookHost(() => {tree = typeof component === 'function' ? component(props) : component.render(props, props.ref ?? null);});
  await host.mount();
  return {get tree() {return tree;}, async update(next: any) {props = next; await host.rerender();}, host};
}

test('BottomSheet footer stays within visible sheet height at partial detent 0 with and without reduced motion, and clears the IME keyboard', async () => {
  const previousTheme = state.theme, previousViewport = state.viewport, previousInsets = state.insets;
  state.viewport = {width: 390, height: 844, scale: 1, fontScale: 1};
  state.insets = {top: 47, bottom: 34, left: 0, right: 0};
  try {
    for (const reduceMotion of [false, true]) {
      state.theme = createTheme({isTV: false, width: 390, reduceMotion});
      const sheet = await mount(BottomSheet, {
        open: true,
        onOpenChange() {},
        testID: 'partial-detent-sheet',
        title: 'Confirm action',
        keyboardAvoiding: true,
        footer: React.createElement(Button, {testID: 'sheet-confirm'}, 'Confirm'),
        children: React.createElement('View', {testID: 'sheet-body'}),
      });
      try {
        const panel = () => elements(sheet.tree).find(n => n.props.testID === 'partial-detent-sheet')!;
        const boundary = () => elements(sheet.tree).find(n => n.props.testID === 'partial-detent-sheet-keyboard-boundary')!;
        const scroll = () => ofType(sheet.tree, 'ScrollView')[0]!;
        const footer = () => elements(sheet.tree).find(n => n.props.onLayout && flatten(n.props.style).position === 'absolute' && flatten(n.props.style).borderTopColor)!;

        // Measure footer height at detent 0 (half viewport = 422pt, max = 797pt).
        footer().props.onLayout({nativeEvent: {layout: {height: 86}}});
        await sheet.host.rerender();

        const panelStyle = flatten(panel().props.style);
        const footerStyle = flatten(footer().props.style);
        const sheetHeight = panelStyle.height;
        const sheetShift = translateY(panelStyle);
        const footerShift = translateY(footerStyle);
        const visibleBottom = state.viewport.height - (flatten(boundary().props.style).marginBottom ?? 0);
        const sheetTop = visibleBottom - sheetHeight + sheetShift;
        const footerTop = sheetTop + (sheetHeight - 86) + footerShift;
        const footerBottom = footerTop + 86;

        assert.equal(sheetShift, 797 - 422, `sheet shifts to detent 0 (reduceMotion=${reduceMotion})`);
        assert.equal(footerShift, -(797 - 422), `footer counter-translates into view (reduceMotion=${reduceMotion})`);
        assert.ok(footerTop >= sheetTop, `footer top (${footerTop}) must be inside visible sheet (${sheetTop})`);
        assert.equal(footerBottom, state.viewport.height, `footer bottom must align with viewport bottom (reduceMotion=${reduceMotion})`);
        assert.equal(footerStyle.paddingBottom, 34 + 16, 'default footer clears the bottom safe area while keyboard is closed');

        // Focus an input and open a 300pt IME keyboard: uncontrolled multi-detent sheet expands above keyboard and unlocks scroll.
        keyboardListeners.get('keyboardWillShow')!({height: 300, duration: 0});
        await sheet.host.rerender();

        const kbBoundary = flatten(boundary().props.style);
        const kbVisibleBottom = state.viewport.height - (kbBoundary.marginBottom ?? 0);
        const kbPanelStyle = flatten(panel().props.style);
        const kbFooterStyle = flatten(footer().props.style);
        const kbSheetTop = kbVisibleBottom - kbPanelStyle.height + translateY(kbPanelStyle);
        const kbFooterTop = kbSheetTop + (kbPanelStyle.height - 86) + translateY(kbFooterStyle);
        const kbFooterBottom = kbFooterTop + 86;

        assert.equal(kbVisibleBottom, 544);
        assert.equal(translateY(kbPanelStyle), 0, 'keyboard-avoiding multi-detent sheet expands to full height above keyboard');
        assert.equal(translateY(kbFooterStyle), 0);
        assert.equal(scroll().props.scrollEnabled, true, 'sheet body can scroll while keyboard is open');
        assert.ok(kbFooterTop >= kbSheetTop && kbFooterBottom <= kbVisibleBottom, `footer [${kbFooterTop}, ${kbFooterBottom}] must sit above keyboard at ${kbVisibleBottom}`);
        assert.equal(kbFooterStyle.paddingBottom, 16, 'footer drops home-indicator padding above keyboard');

        // Android window-resize mode (windowHeight shrinks by keyboardHeight so keyboardInset is 0): still drops safe-area padding.
        const rootView = elements(sheet.tree).find(n => n.type === 'View' && typeof n.props.onLayout === 'function')!;
        rootView.props.onLayout({nativeEvent: {layout: {height: 544}}});
        await sheet.host.rerender();
        assert.equal(flatten(boundary().props.style).marginBottom, 0);
        assert.equal(flatten(footer().props.style).paddingBottom, 16, 'Android resized window also drops bottom safe-area padding above keyboard');

        keyboardListeners.get('keyboardWillHide')!({height: 0, duration: 0});
        rootView.props.onLayout({nativeEvent: {layout: {height: 844}}});
        await sheet.host.rerender();
      } finally {await sheet.host.unmount();}
    }
  } finally {state.theme = previousTheme; state.viewport = previousViewport; state.insets = previousInsets;}
});

test('BottomSheet contentInset pads phone body to align with SurfaceHeader without double-padding tablet or TV side sheets', async () => {
  const previousTheme = state.theme;
  try {
    for (const screen of [{isTV: false, width: 390}, {isTV: false, width: 820}, {isTV: true, width: 1920}]) {
      state.theme = createTheme(screen);
      const sheet = await mount(BottomSheet, {
        open: true,
        onOpenChange() {},
        testID: 'inset-sheet',
        title: 'Inset check',
        contentInset: true,
        children: React.createElement('View', {testID: 'inset-child'}),
      });
      try {
        const scroll = ofType(sheet.tree, 'ScrollView')[0]!;
        const body = elements(sheet.tree).find(n => n.type === 'View' && Array.isArray(n.props.children) && n.props.children.includes(scroll))!;
        const bodyStyle = flatten(body.props.style);
        assert.equal(bodyStyle.paddingHorizontal, state.theme.platform === 'phone' ? 20 : undefined);
      } finally {await sheet.host.unmount();}
    }
  } finally {state.theme = previousTheme;}
});

test('owner-stop-sheet renders padded message input and visible equal-half Cancel and Stop playback buttons under reduced motion and IME', async () => {
  const previousTheme = state.theme, previousViewport = state.viewport, previousInsets = state.insets;
  state.viewport = {width: 390, height: 844, scale: 1, fontScale: 1};
  state.insets = {top: 47, bottom: 34, left: 0, right: 0};
  state.theme = createTheme({isTV: false, width: 390, reduceMotion: true});

  const h = hooks();
  const calls: string[] = [];
  const session = {id: 'sess-1', title: 'Night of the Living Dead', userName: 'qaweekend', device: 'Pixel 6a', state: 'playing'};
  const controller = {
    subscribe: () => () => {},
    getSnapshot: () => ({admission: 'owner', loading: false, sessions: [session], alerts: [], jobs: []}),
    lifetime: {authority: {}, current: () => true},
    refresh: async () => {},
  };
  const {OwnerDashboardPage} = await screenModule(new URL('../src-next/pages/touch/dashboard/OwnerDashboardPage.tsx', import.meta.url), {
    '../../../../../../packages/client-core/src/admin/data-folder': {dataFolderConfirmText: () => ''},
    '../../../../../../packages/client-core/src/http': {ApiError: class extends Error {}},
    react: h.react,
    'react-native': {View: 'View', Linking: {openURL: async () => {}}},
    'react-native-safe-area-context': {useSafeAreaInsets: () => state.insets},
    '../../../../../../packages/client-core/src/server-clock': {serverNow: () => 0},
    '../../../../../../packages/i18n/src': {defaultI18n: {has: () => true}},
    '../../../../../../packages/client-core/src/timer': {repeat: () => ({stop() {}})},
    '../../../../../../packages/client-core/src/server-admin/now-playing': nowPlaying,
    '../../../../../../packages/client-core/src/server-admin/updates-source': {
      SettingsUpdatesSource: class {
        subscribe = () => () => {};
        getSnapshot = () => ({phase: 'ready', busy: false});
        load = async () => {};
        check = async () => {};
        dispose = () => {};
      },
    },
    '../../../kit/controls': {Button: 'Button', FormError: 'FormError', TextField: 'TextField'},
    '../../../kit/overlays': {BottomSheet: 'BottomSheet', Menu: 'Menu'},
    '../../../kit/theme': {useTheme: () => state.theme},
    '../../../kit/states/usePullRefresh': {usePullRefresh: () => undefined},
    '../../../screens/settings-live/owner-dashboard/reader': {createNativeOwnerDashboardReader: () => ({dispose() {}, telemetry: async () => ({}), viewing: async () => ({}), updates: {request: async () => ({})}, stop: async (id: string, message?: string) => {calls.push(`stop:${id}:${message ?? ''}`);}})},
    '../../../screens/settings-live/owner-dashboard/model': model,
    '../../../kit/dashboard/OwnerDashboardView': {OwnerDashboardView: 'OwnerDashboardView'},
    '../../../kit/dashboard/OwnerParts': {OwnerSheetFooter: 'OwnerSheetFooter'},
    '../../../kit/dashboard/OwnerUpdateCard': {ownerUpdateView: () => undefined},
  });
  const runtime = {text: {t: (id: string) => id}, artwork: () => undefined, reportError() {}};
  const ports = {serverName: () => 'Portico Demo', context: {navigation: {back() {}}}, requestId: () => 'req-1'};

  try {
    let pageTree = h.render(() => OwnerDashboardPage({controller, ports, runtime}));
    const dashboardView = nodes(pageTree).find(n => n.type === 'OwnerDashboardView')!;
    dashboardView.props.onStop(session);
    pageTree = h.render(() => OwnerDashboardPage({controller, ports, runtime}));

    const stopSheetNode = nodes(pageTree).find(n => n.type === 'BottomSheet' && n.props.testID === 'owner-stop-sheet')!;
    assert.equal(stopSheetNode.props.open, true);
    assert.equal(stopSheetNode.props.fitContent, true, 'owner-stop-sheet fits its content height instead of opening half-screen');
    assert.equal(stopSheetNode.props.contentInset, true, 'owner-stop-sheet insets its TextField to align with the sheet header');
    assert.equal(stopSheetNode.props.keyboardAvoiding, true);

    const stopField = nodes(stopSheetNode).find(n => n.type === 'TextField' && n.props.testID === 'owner-stop-message')!;
    assert.ok(stopField, 'owner-stop-message TextField is rendered inside owner-stop-sheet');

    // Mount the real OwnerSheetFooter and real BottomSheet to verify rendered geometry and button controls.
    const footerProps = stopSheetNode.props.footer.props;
    const footerMount = await mount(OwnerSheetFooter, footerProps);
    const sheetMount = await mount(BottomSheet, {...stopSheetNode.props, footer: footerMount.tree});
    try {
      const footerButtons = ofType(footerMount.tree, Button);
      assert.equal(footerButtons.length, 2);
      assert.equal(footerButtons[0].props.children, 'action.cancel');
      assert.equal(footerButtons[1].props.children, 'web.nowPlaying.stopConfirm');
      for (const button of footerButtons) {
        assert.equal(button.props.align, 'stretch');
        assert.equal(flatten(button.props.style).flex, 1);
      }

      const panel = () => elements(sheetMount.tree).find(n => n.props.testID === 'owner-stop-sheet')!;
      const boundary = () => elements(sheetMount.tree).find(n => n.props.testID === 'owner-stop-sheet-keyboard-boundary')!;
      const scroll = () => ofType(sheetMount.tree, 'ScrollView')[0]!;
      const header = () => ofType(sheetMount.tree, 'GestureDetector')[0]!.props.children;
      const footer = () => elements(sheetMount.tree).find(n => n.props.onLayout && flatten(n.props.style).position === 'absolute' && flatten(n.props.style).borderTopColor)!;
      const body = elements(sheetMount.tree).find(n => n.type === 'View' && Array.isArray(n.props.children) && n.props.children.includes(scroll()))!;

      assert.equal(flatten(body.props.style).paddingHorizontal, 20, 'owner-stop-message container has 20pt horizontal padding on phone');

      // Simulate native measurements (header=112, TextField body=136, footer=96) and verify footer sits inside viewport.
      header().props.onLayout({nativeEvent: {layout: {height: 112}}});
      footer().props.onLayout({nativeEvent: {layout: {height: 96}}});
      await sheetMount.host.rerender();
      scroll().props.onContentSizeChange(350, 136 + flatten(scroll().props.contentContainerStyle).paddingBottom);
      await sheetMount.host.rerender();

      const frame = flatten(panel().props.style);
      const visibleBottom = state.viewport.height - (flatten(boundary().props.style).marginBottom ?? 0);
      const sheetTop = visibleBottom - frame.height + translateY(frame);
      const footerTop = sheetTop + (frame.height - 96) + translateY(footer().props.style);
      assert.ok(sheetTop >= 0 && footerTop >= sheetTop && footerTop + 96 <= state.viewport.height,
        `footer [${footerTop}, ${footerTop + 96}] must be visible inside [${sheetTop}, ${state.viewport.height}]`);

      // Simulate focusing the message input and opening the Android IME (300pt).
      keyboardListeners.get('keyboardWillShow')!({height: 300, duration: 0});
      await sheetMount.host.rerender();
      footer().props.onLayout({nativeEvent: {layout: {height: 62}}});
      await sheetMount.host.rerender();

      const kbFrame = flatten(panel().props.style);
      const kbVisibleBottom = state.viewport.height - (flatten(boundary().props.style).marginBottom ?? 0);
      const kbSheetTop = kbVisibleBottom - kbFrame.height + translateY(kbFrame);
      const kbFooterTop = kbSheetTop + (kbFrame.height - 62) + translateY(footer().props.style);
      assert.equal(kbVisibleBottom, 544);
      assert.ok(kbFooterTop >= kbSheetTop && kbFooterTop + 62 <= kbVisibleBottom,
        `footer [${kbFooterTop}, ${kbFooterTop + 62}] must clear the IME at ${kbVisibleBottom}`);

      // Verify Cancel and Stop playback callbacks are wired through.
      footerButtons[1].props.onPress();
      await Promise.resolve();
      assert.deepEqual(calls, ['stop:sess-1:']);
      footerButtons[0].props.onPress();
      pageTree = h.render(() => OwnerDashboardPage({controller, ports, runtime}));
      assert.equal(nodes(pageTree).find(n => n.type === 'BottomSheet' && n.props.testID === 'owner-stop-sheet')!.props.open, false);
    } finally {await sheetMount.host.unmount(); await footerMount.host.unmount();}
  } finally {state.theme = previousTheme; state.viewport = previousViewport; state.insets = previousInsets;}
});
