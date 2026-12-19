// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import React, {type ReactElement, type ReactNode} from 'react';
import {transformSync} from 'rolldown/utils';
import {createTheme, fontFamilies, nativeType, titleLine, textLine, textLines} from '../src-next/kit/theme.ts';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {dispatchMenuKey} from '../src-next/platform/menu-key.ts';

// Native hosts, scheduler admission and animation clocks are controlled here.
// The actual family components, callback closures and lifecycle run unchanged;
// device layout, decoding, gestures and D-pad focus require Android evidence.
const state = {
  theme: createTheme({isTV: false, width: 390}), fontFamilies, nativeType, titleLine, textLine, textLines,
  os: 'android' as 'android' | 'ios',
  slot: {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}},
  timings: [] as {toValue: number; duration: number}[],
  workletTargets: [] as number[],
};
Object.assign(globalThis, {__porticoFamilyRenderTest: state});
const data = (value: string) => `data:text/javascript,${encodeURIComponent(value)}`;
const rnStub = new URL('./react-native-stub.mjs', import.meta.url).href;
const native = data(`export * from ${JSON.stringify(rnStub)};
  export const View='View',Text='Text',Image='Image',TextInput='TextInput',Pressable='Pressable',Modal='Modal',ScrollView='ScrollView',FlatList='FlatList',VirtualizedList='VirtualizedList',TVFocusGuideView='TVFocusGuideView',ActivityIndicator='ActivityIndicator';
  export const Platform={get OS(){return globalThis.__porticoFamilyRenderTest.os;},get isTV(){return globalThis.__porticoFamilyRenderTest.theme.isTV;}},PixelRatio={get:()=>1},Alert={alert(){}},BackHandler={addEventListener:()=>({remove(){}})};
  // Android family fixtures never install the Apple Menu recognizer.
  export const TVEventControl={enableTVMenuKey(){throw Error('unexpected_apple_tv_menu_capture');},disableTVMenuKey(){throw Error('unexpected_apple_tv_menu_release');}};
  export const useWindowDimensions=()=>({width:globalThis.__porticoFamilyRenderTest.theme.width,height:globalThis.__porticoFamilyRenderTest.theme.isTV?1080:844,scale:1,fontScale:1});
  const flatten=s=>Array.isArray(s)?Object.assign({},...s.map(flatten)):s??{};
  export const StyleSheet={create:s=>s,flatten,absoluteFill:{position:'absolute',inset:0},absoluteFillObject:{position:'absolute',inset:0}};
  class Value {constructor(value){this.value=value} setValue(value){this.value=value} stopAnimation(){}}
  export const Easing={linear:value=>value,bezier:()=>value=>value};
  export const Animated={View:'AnimatedView',Value,timing:(_,config)=>{globalThis.__porticoFamilyRenderTest.timings.push(config);return {start(){}}}};`);
const animated = data(`import {useRef} from ${JSON.stringify(import.meta.resolve('react'))};
  export const useSharedValue=value=>useRef({value}).current,useAnimatedStyle=fn=>fn(),cancelAnimation=()=>{},withTiming=value=>{globalThis.__porticoFamilyRenderTest.workletTargets.push(value);return value;},withSpring=value=>value,withDelay=(_,value)=>value,runOnJS=fn=>fn,runOnUI=fn=>fn,useAnimatedRef=()=>useRef(null),useAnimatedScrollHandler=()=>{},useAnimatedReaction=()=>{},scrollTo=()=>{};
  export const Easing={bezier:()=>v=>v,linear:v=>v},ReduceMotion={Never:'never'};
  export default {View:'AnimatedView',ScrollView:'AnimatedScrollView',createAnimatedComponent:c=>c};`);
const theme = data(`const s=globalThis.__porticoFamilyRenderTest;export const useTheme=()=>s.theme,fontFamilies=s.fontFamilies,nativeType=s.nativeType,titleLine=s.titleLine,textLine=s.textLine,textLines=s.textLines,activeTextScale=()=>s.theme.textScale,ThemeProvider='ThemeProvider';`);
const pipeline = data(`export const useArtworkPlacement=()=>({row:0,column:0}),useArtworkSlot=()=>globalThis.__porticoFamilyRenderTest.slot,sizedUri=uri=>uri;`);
const gesture = data(`const pan=()=>new Proxy({}, {get:()=>()=>pan()});export const Gesture={Pan:pan,Native:pan,Race:pan,Simultaneous:pan};export const GestureDetector='GestureDetector';`);
const svg = data(`export default 'Svg';export const Defs='Defs',LinearGradient='LinearGradient',RadialGradient='RadialGradient',Rect='Rect',Stop='Stop',Path='Path',Circle='Circle',Ellipse='Ellipse',Line='Line',Polyline='Polyline',Polygon='Polygon',G='G',ClipPath='ClipPath',Mask='Mask',Use='Use',Text='SvgText';`);
registerHooks({resolve(specifier, context, next) {
  if (specifier === 'react-native') return {url: native, shortCircuit: true};
  if (specifier === 'react-native-reanimated') return {url: animated, shortCircuit: true};
  if (specifier === 'react-native-gesture-handler') return {url: gesture, shortCircuit: true};
  if (specifier === 'react-native-svg') return {url: svg, shortCircuit: true};
  if (specifier === '@react-native-community/blur') return {url: data(`export const BlurView='BlurView';`), shortCircuit: true};
  if (specifier === '@react-native-masked-view/masked-view') return {url: data(`export default 'MaskedView';`), shortCircuit: true};
  if (specifier === 'react-native-safe-area-context') return {url: data(`export const useSafeAreaInsets=()=>({top:0,bottom:0,left:0,right:0});`), shortCircuit: true};
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const pathname = new URL(specifier, context.parentURL).pathname;
    if (/\/kit\/theme(?:\.ts)?$/.test(pathname)) return {url: theme, shortCircuit: true};
    if (/\/platform\/ArtworkPipeline(?:\.ts)?$/.test(pathname)) return {url: pipeline, shortCircuit: true};
  }
  try {return next(specifier, context);} catch (error) {
    if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes((error as NodeJS.ErrnoException).code ?? '') || !specifier.startsWith('.')) throw error;
    for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
      try {return next(specifier + suffix, context);} catch (retry) {if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes((retry as NodeJS.ErrnoException).code ?? '')) throw retry;}
    }
    throw error;
  }
}, load(url, context, next) {
  if (!url.endsWith('.tsx')) return next(url, context);
  const file = fileURLToPath(url), result = transformSync(file, readFileSync(file, 'utf8'), {lang: 'tsx', jsx: {runtime: 'automatic'}, target: 'es2022'});
  if (result.errors.length) throw new AggregateError(result.errors);
  return {format: 'module', source: result.code, shortCircuit: true};
}});
const {CardFrame, ArtFrame} = await import('../src-next/kit/cards/primitives.tsx');
const {Row} = await import('../src-next/kit/layout/Row.tsx');
const {Parts} = await import('../src-next/kit/cards/primitives.tsx');
const {WideCard} = await import('../src-next/kit/cards/MediaCards.tsx');
const {SelectionHoldFeedback} = await import('../src-next/kit/selection/SelectionHoldFeedback.tsx');
const {Artwork} = await import('../src-next/kit/artwork/Artwork.tsx');
const {AmbientArt, HERO_FADE} = await import('../src-next/kit/artwork/Surfaces.tsx');
const {ArtworkAlphaMask, easedAlphaStops} = await import('../src-next/platform/ArtworkAlphaMask.tsx');
const {BlurView: MaterialBlurView} = await import('../src-next/platform/native-blur.tsx');
const {OverlayPortal} = await import('../src-next/kit/overlays/OverlayHost.tsx');
const {default: browseGalleries} = await import('../src-next/dev/families/browse/browse.gallery.tsx');
const {FilterBuilder, FacetChips} = await import('../src-next/kit/browse/index.ts');
const {Focusable, Tabs, Segmented} = await import('../src-next/kit/controls/index.ts');
const {FocusProvider, FocusRegion} = await import('../src-next/kit/focus/index.ts');
const {Menu, MenuRow, Popover} = await import('../src-next/kit/overlays/Menu.tsx');
const {LibrarySwitcher, LibraryMenu, LibraryMediumHeader, LibraryExpandedHeader, LibraryHeader, StickyBrowseHeader} = await import('../src-next/kit/browse/Library.tsx');
const {TextField, Button} = await import('../src-next/kit/controls/index.ts');
const {TVTextField} = await import('../src-next/kit/controls/TVTextField.tsx');
const {OwnerTag} = await import('../src-next/kit/shell/index.ts');
const {default: stateGalleries} = await import('../src-next/dev/families/states/states.gallery.tsx');
const {StateLayout} = await import('../src-next/kit/states/StateLayout.tsx');
const {Icon} = await import('../src-next/kit/Icon.tsx');
const {PanelBackground} = await import('../src-next/kit/overlays/surface.tsx');
const {Banner, Dialog, OverlaysProvider} = await import('../src-next/kit/overlays/index.ts');
const {default: selectionGalleries} = await import('../src-next/dev/families/selection/selection.gallery.tsx');
const {BulkEditor} = await import('../src-next/kit/selection/BulkEditor.tsx');
const {PlaylistPicker, MixedEditExplainer} = await import('../src-next/kit/selection/index.ts');
const {default: overlayGalleries} = await import('../src-next/dev/families/overlays/overlays.gallery.tsx');
const {SettingsListFrame, SettingsPageFrame} = await import('../src-next/kit/frames/SettingsFrame.tsx');
type Element = ReactElement<Record<string, any>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!React.isValidElement<Record<string, any>>(node)) return [];
  return [node, ...nodes(node.props.children)];
}
async function mount(component: any, initial: any, contexts: [any, unknown][] = []) {
  let props = initial, tree: ReactNode, focusRegistry: any;
  const host = createFabricHookHost(() => {
    const savedContexts = contexts.map(([context, value]) => {const previous = context._currentValue2; context._currentValue2 = value; return [context, previous];});
    try {
    if (component === Row) {
      const wrapper: any = Row(props), provider = wrapper.type(wrapper.props), context = provider.type;
      const previous = context._currentValue2;
      focusRegistry = provider.props.value;
      context._currentValue2 = provider.props.value;
      try {tree = provider.props.children.type(provider.props.children.props);} finally {context._currentValue2 = previous;}
    } else tree = typeof component === 'function' ? component(props) : component.render(props, props.ref ?? null);
    } finally {for (const [context, value] of savedContexts) context._currentValue2 = value;}
  });
  await host.mount();
  return {host, get tree() {return tree;}, get focusRegistry() {return focusRegistry;}, async update(next: any) {props = next; await host.rerender();}};
}
const find = (tree: ReactNode, type: unknown) => nodes(tree).find(node => node.type === type)!;

test('Q6 a real touch hold opens More once, suppresses release, and cancels on scrolling', async t => {
  state.theme = createTheme({isTV: false, width: 390});
  t.mock.timers.enable({apis: ['setTimeout']});
  const actions: string[] = [], touches: unknown[] = [];
  const props = {title: 'Actual title', onNavigate: () => actions.push('navigate'), onMore: () => actions.push('more'),
    selection: {active: false, selected: false, onEnter: () => actions.push('enter'), onToggle: () => actions.push('toggle')},
    onTouchMove: (event: unknown) => touches.push(event), children: () => null};
  const card = await mount(CardFrame, props);
  const point = (x: number, y: number) => ({nativeEvent: {pageX: x, pageY: y, touches: [{}]}});
  try {
    let press = find(card.tree, 'Pressable');
    assert.equal(press.props.onLongPress, undefined);
    press.props.onTouchStart(point(20, 30)); await card.host.flush();
    assert.equal(find(card.tree, SelectionHoldFeedback).props.active, true);
    assert.equal(find(card.tree, SelectionHoldFeedback).props.progress, 0);
    t.mock.timers.tick(499); assert.deepEqual(actions, []);
    t.mock.timers.tick(1); await card.host.flush();
    assert.deepEqual(actions, ['more']); assert.equal(find(card.tree, SelectionHoldFeedback).props.progress, 1);
    press = find(card.tree, 'Pressable'); press.props.onTouchEnd(point(20, 30)); press.props.onPressOut(); press.props.onPress();
    assert.deepEqual(actions, ['more']);
    press.props.onTouchStart(point(20, 30)); const moved = point(31, 30); press.props.onTouchMove(moved); await card.host.flush();
    assert.equal(touches[0], moved); t.mock.timers.tick(500); press.props.onPress();
    assert.deepEqual(actions, ['more']); assert.equal(find(card.tree, SelectionHoldFeedback).props.active, false);
    await card.update({...props, selection: {...props.selection, active: true}});
    find(card.tree, 'Pressable').props.onTouchStart(point(20, 30)); t.mock.timers.tick(500); await card.host.flush();
    assert.deepEqual(actions, ['more', 'toggle']);
    find(card.tree, 'Pressable').props.onTouchStart(point(0, 0)); await card.host.unmount(); t.mock.timers.tick(500);
    assert.deepEqual(actions, ['more', 'toggle']);
  } finally {await card.host.unmount();}
});

test('TV cards retain a sole native target and only the current enabled focused card owns Menu', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const actions: string[] = [];
  const props = {title: 'Actual title', onNavigate: () => actions.push('navigate'), onMore: () => actions.push('more'), children: () => null};
  const a = await mount(CardFrame, props), b = await mount(CardFrame, {...props, onMore: () => actions.push('second')});
  const menu = () => dispatchMenuKey({eventType: 'menu', eventKeyAction: 1}, 'android', true);
  try {
    assert.equal(nodes(a.tree).filter(node => node.type === 'Pressable').length, 1);
    find(a.tree, 'Pressable').props.onFocus(); await a.host.flush(); assert.equal(menu(), true);
    find(b.tree, 'Pressable').props.onFocus(); await b.host.flush();
    find(a.tree, 'Pressable').props.onBlur(); await a.host.flush(); assert.equal(menu(), true);
    assert.deepEqual(actions, ['more', 'second']);
    await b.update({...props, disabled: true}); assert.equal(menu(), false);
    assert.equal(find(b.tree, SelectionHoldFeedback), undefined);
  } finally {await a.host.unmount(); await b.host.unmount();}
});

test('scheduled native Image callbacks (natural size included) reject an old retry and an unmounted source; visibility mounts no probe', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  state.theme = createTheme({isTV: false, width: 390});
  const calls: string[] = [];
  state.slot = {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded: () => calls.push('loaded'), failed: () => calls.push('failed')};
  const source = {uri: 'https://current.example/art', cacheKey: 'current-authority'};
  const props = {source, width: 120, height: 180, onReady: () => calls.push('ready'), onError: () => calls.push('error'),
    onSize: (size: {width: number; height: number}) => calls.push(`size ${size.width}x${size.height}`)};
  const frame = await mount(Artwork, {...props, visible: false});
  try {
    assert.equal(nodes(frame.tree).filter(node => typeof node.type === 'function').length, 0);
    await frame.update({...props, visible: true});
    const scheduled = nodes(frame.tree).find(node => typeof node.type === 'function')!;
    const image = await mount(scheduled.type, scheduled.props);
    // Artwork draws through the Picture seam (kit/artwork/Picture), which renders React Native's Image.
    const picture = (tree: Parameters<typeof nodes>[0]) => nodes(tree).find(node => node.type === 'Image' || (node.type as {name?: string})?.name === 'Picture')!;
    const original = picture(image.tree);
    try {
      assert.deepEqual(calls, []);
      state.slot = {...state.slot, attempt: 1}; await image.host.rerender();
      original.props.onLoad({nativeEvent: {source: {width: 240, height: 360}}}); assert.deepEqual(calls, []);
      const actual = picture(image.tree);
      actual.props.onLoad({nativeEvent: {source: {width: 240, height: 360}}}); await image.host.flush();
      assert.deepEqual(calls, ['size 240x360', 'loaded', 'ready'], 'the natural size is reported once known and unblocked artwork reveals immediately on decode');
      t.mock.timers.tick(0); await image.host.flush();
      assert.deepEqual(calls, ['size 240x360', 'loaded', 'ready']);
      await image.host.unmount(); actual.props.onError(); assert.deepEqual(calls, ['size 240x360', 'loaded', 'ready']);
    } finally {await image.host.unmount();}
  } finally {await frame.host.unmount();}
});

test('ambient staging forwards visibility independently and only the actual sharp foreground reveals a hero', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const foreground = {uri: 'https://current.example/sharp', cacheKey: 'sharp'}, ambient = {uri: 'https://current.example/tiny', url: '/tiny', cacheKey: 'tiny', variant: 'ambient-v1' as const, version: 'v1', maxEdge: 64 as const};
  const ready: unknown[] = [], errors: unknown[] = [], statuses: unknown[] = [];
  const authenticated = {...foreground, headers: {Authorization: 'Bearer fixture_only'}};
  const onError = (value: unknown) => errors.push(value), onStatusChange = (value: unknown) => statuses.push(value);
  const surface = await mount(AmbientArt, {foreground: authenticated, source: ambient, visible: false, priority: true, arrivalDurationMs: 240, onError, onStatusChange, onReady: (value: unknown) => ready.push(value)});
  try {
    const art = nodes(surface.tree).filter(node => node.type === Artwork);
    assert.equal(art.length, 2); assert.ok(art.every(node => node.props.visible === false));
    assert.equal(art[0]!.props.sized, true); assert.equal(art[0]!.props.blurRadius, undefined);
    art[0]!.props.onReady(ambient); assert.deepEqual(ready, []);
    assert.equal(art[1]!.props.source, authenticated, 'mask wraps the actual authenticated Artwork; no URI/header copy or SVG image');
    assert.equal(art[1]!.props.onError, onError); assert.equal(art[1]!.props.onStatusChange, onStatusChange);
    assert.equal(art[1]!.props.priority, true); assert.equal(art[1]!.props.arrivalDurationMs, 240);
    art[1]!.props.onReady(authenticated); assert.deepEqual(ready, [authenticated]);
  } finally {await surface.host.unmount();}
});

test('TV Home uses alpha masks on wash and sharp frame and dissolves the left scrim to 0 at the bottom', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const surface = await mount(AmbientArt, {foreground: {uri: 'https://current.example/sharp', cacheKey: 'sharp'}, treatment: 'hero', width: 1920, height: 900});
  try {
    const masks = nodes(surface.tree).filter(node => node.props.leftOpaqueAt !== undefined);
    assert.equal(masks.length, 2, 'both the ambient wash and sharp artwork dissolve by alpha');
    assert.equal(masks[0]!.props.leftOpaqueAt, 0);
    assert.equal(masks[0]!.props.bottomOpaqueAt, HERO_FADE.washBottomOpaqueAt);
    const mask = masks[1]!;
    assert.equal(mask.props.leftOpaqueAt, state.theme.spec.hero.mask.leftOpaqueAt);
    assert.equal(mask.props.bottomOpaqueAt, HERO_FADE.foregroundBottomOpaqueAt);
    const frame = nodes(surface.tree).find(node => node.props.style?.[0]?.width === '78.125%');
    assert.equal(frame!.props.style[0].right, 0); assert.equal(frame!.props.style[0].height, '100%');
    const scrim = nodes(surface.tree).find(node => node.props.tvSide === true);
    assert.ok(scrim, 'TV left scrim spans the full canvas after the foreground frame');
    assert.equal(scrim.props.bottom, false, 'no solid-ink bottom scrim terminates the hero against StandardBackdrop');
    assert.equal(scrim.props.tvSideBottomFade, HERO_FADE.sideScrimBottomFade);
    const actualScrim = await mount(scrim.type, scrim.props);
    try {
      assert.equal(nodes(actualScrim.tree).some(node => node.props.id === 'art-bottom'), false, 'no solid-ink bottom gradient');
      const gradient = nodes(actualScrim.tree).find(node => node.props.id === 'art-tv-side');
      assert.deepEqual(nodes(gradient!.props.children).map(stop => [stop.props.offset, stop.props.stopOpacity]), [[0, .86], [.3, .62], [.56, .12], [.7, 0]]);
      const sideBottom = nodes(actualScrim.tree).find(node => node.props.id === 'art-tv-side-bottom');
      assert.ok(sideBottom, 'TV left scrim fades vertically to alpha 0 before the hero foot');
      const sideStops = nodes(sideBottom.props.children).map(stop => [stop.props.offset, stop.props.stopOpacity]);
      assert.deepEqual(sideStops[0], [0, 0]);
      assert.deepEqual(sideStops.at(-1), [HERO_FADE.sideScrimBottomFade, 1]);
      const sideRect = nodes(actualScrim.tree).find(node => node.props.fill === 'url(#art-tv-side)');
      assert.equal(sideRect!.props.mask, 'url(#art-tv-side-mask)');
    } finally {await actualScrim.host.unmount();}
  } finally {await surface.host.unmount();}
});

test('actual maskElement intersects eased multi-stop left/bottom alpha ramps, stationary outside foreground drift', async () => {
  const child = React.createElement('ActualAuthenticatedArtwork', {headers: {Authorization: 'Bearer fixture_only'}});
  const mask = await mount(ArtworkAlphaMask, {leftOpaqueAt: .38, bottomOpaqueAt: .58, children: child});
  try {
    const native = mask.tree as Element;
    assert.equal(native.type, 'MaskedView'); assert.equal(native.props.androidRenderingMode, 'hardware');
    assert.equal(native.props.children, child); assert.equal(native.props.style.transform, undefined);
    const svg = native.props.maskElement;
    assert.equal(svg.type, 'Svg'); assert.equal(svg.props.preserveAspectRatio, 'none');
    const gradients = nodes(svg).filter(node => node.type === 'LinearGradient');
    assert.deepEqual(
      gradients.map(gradient => nodes(gradient.props.children).map(stop => [stop.props.offset, stop.props.stopOpacity])),
      [easedAlphaStops(.38).map(s => [s.offset, s.opacity]), easedAlphaStops(.58).map(s => [s.offset, s.opacity])],
    );
    assert.equal(gradients[0]!.props.x2, '100%'); assert.equal(gradients[1]!.props.y1, '100%'); assert.equal(gradients[1]!.props.y2, '0%');
    const intersection = nodes(svg).find(node => node.type === 'Mask')!;
    assert.equal(intersection.props.maskType, 'alpha');
    assert.equal(nodes(intersection.props.children)[0]!.props.fill, 'url(#alpha-left)');
    const final = nodes(svg).find(node => node.props.mask === 'url(#alpha-intersection)')!;
    assert.equal(final.props.fill, 'url(#alpha-bottom)', 'applying one ramp as a mask to the other multiplies alpha instead of stacking opaque scrims');
    assert.equal(nodes(svg).some(node => node.type === 'Image'), false);
  } finally {await mask.host.unmount();}
});

test('registered browse filters use real controlled search/facet actions and preserve excluded values', async () => {
  state.theme = createTheme({isTV: false, width: 390});
  assert.equal(new Set(browseGalleries.map(gallery => gallery.id)).size, browseGalleries.length);
  for (const id of ['browse-filters', 'browse-match-modes', 'browse-menu-owner']) assert.ok(browseGalleries.some(gallery => gallery.id === id));
  const owner = (browseGalleries.find(gallery => gallery.id === 'browse-menu-owner')!.render as React.FunctionComponent)({}) as Element;
  assert.equal((owner.props.ownerTag as Element).type, OwnerTag);
  const entry = (browseGalleries.find(gallery => gallery.id === 'browse-filters')!.render as React.FunctionComponent)({}) as Element;
  const filterCase = await mount(entry.type, entry.props), toolbarNode = filterCase.tree as Element;
  const toolbar = await mount(toolbarNode.type, toolbarNode.props);
  const surfaceNode = nodes(toolbar.tree).find(node => typeof node.type === 'function' && node.props.fields && node.props.renderAllValues)!;
  const surface = await mount(surfaceNode.type, surfaceNode.props);
  try {
    const builder = find(surface.tree, FilterBuilder);
    builder.props.onShowAll('genre'); await surface.host.flush();
    const pickerNode = nodes(surface.tree).find(node => node.props.label === 'Genre' && node.props.state?.kind === 'values')!;
    const picker = await mount(pickerNode.type, pickerNode.props);
    try {
      assert.equal((picker.tree as Element).type, Dialog);
      const all = find(picker.tree, FacetChips).props.values.length;
      find(picker.tree, TextField).props.onChangeText('Family'); await picker.host.flush();
      assert.equal(find(picker.tree, FacetChips).props.values.length, 1); assert.ok(all > 1);
      find(picker.tree, FacetChips).props.onValueChange('Family', 'exclude'); await toolbar.host.flush();
      const updated = nodes(toolbar.tree).find(node => node.type === surfaceNode.type)!;
      assert.ok(updated.props.fields.genre.excluded.includes('Family'));
      assert.ok(!updated.props.fields.genre.included.includes('Family'));
      assert.ok(updated.props.fields.genre.excluded.includes('Horror'), 'unrelated excluded facts survive');
      assert.deepEqual(updated.props.fields.year.included, ['1980'], 'unrelated fields survive');
      find((picker.tree as Element).props.footer, Button).props.onPress(); await surface.host.flush();
      assert.equal(nodes(surface.tree).find(node => node.type === pickerNode.type), undefined);
    } finally {await picker.host.unmount();}
  } finally {await surface.host.unmount(); await toolbar.host.unmount(); await filterCase.host.unmount();}
});

test('wide continuation cards align episode context left and remaining time right inside identical-height cards with a flush 3px bar', async () => {
  const caption = [{id: 'episode-label', text: 'S1 E1', role: 'context' as const}, {id: 'episode-title', text: 'Actual episode title', role: 'identity' as const}];
  const detail = [{id: 'remaining', text: '1 h 4 min left', role: 'supplement' as const}];
  const props = {title: 'Actual show', progress: 0.42, onNavigate() {}, caption, detail};
  for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    const card = await mount(WideCard, props);
    try {
      const content = (card.tree as Element).props.children({focused: false, hovered: false, pressed: false, holding: false});
      const texts = nodes(content).filter(node => node.type === 'Text').map(node => node.props.children);
      assert.deepEqual(texts, ['Actual show', 'S1 E1 · Actual episode title', '1 h 4 min left']);
      const bar = nodes(content).find(node => (node.type as {name?: string})?.name === 'Progress');
      assert.ok(bar, 'flush progress bar renders on the card bottom edge');
      assert.equal(bar.props.height, 3);
      assert.equal(bar.props.radius, 0);
      assert.deepEqual(bar.props.style, {position: 'absolute', left: 0, right: 0, bottom: 0});
      if (!isTV) {
        await card.update({...props, caption: [{id: 'year', text: '2015', role: 'context'}]});
        const film = (card.tree as Element).props.children({focused: false, hovered: false, pressed: false, holding: false});
        const filmTexts = nodes(film).filter(node => node.type === 'Text').map(node => node.props.children);
        assert.deepEqual(filmTexts, ['Actual show', '2015', '1 h 4 min left']);
      }
    } finally {await card.host.unmount();}
  }
});

test('a row\'s See all is the chevron after its heading on a phone and the labelled "See all ›" at its end on wider forms', async () => {
  // tablet 1b and desktop-browse draw "See all ›" at the row's end; phone-app 2 draws "On now ›" (web's Row does the same).
  const previous = state.theme;
  try {
    for (const [width, end] of [[390, false], [820, true], [1180, true]] as const) {
      state.theme = createTheme({isTV: false, width});
      let opened = 0;
      const row = await mount(Row, {title: 'Recently Added', testID: 'shelf', items: [{id: 'a'}], getKey: (item: {id: string}) => item.id,
        itemWidth: 150, itemHeight: 225, selection: {active: false, isSelected: () => false, onToggle() {}, onEnter() {}}, onSeeAll: () => opened++,
        renderItem: (item: {id: string}) => React.createElement('View', {key: item.id})});
      try {
        const control = nodes(row.tree).find(node => node.props.testID === 'shelf-see-all')!;
        // Wider forms draw the kit's SeeAllLink (its label, flush with the heading's end, is its own); a phone's heading carries the chevron.
        const words = end ? [control.props.label] : nodes(control).filter(node => node.type === 'Text').map(node => node.props.children);
        assert.deepEqual(words, end ? ['See all'] : ['Recently Added'], `${width}: ${end ? 'the labelled See all at the end' : 'the heading carries the chevron'}`);
        if (end) assert.equal((control.type as {name?: string}).name, 'SeeAllLink');
        control.props.onPress(); assert.equal(opened, 1);
      } finally {await row.host.unmount();}
    }
  } finally {state.theme = previous;}
});

test('TV shelves reserve focus overflow without shifting the card edge and preserve all native actions', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  state.workletTargets = [];
  const items = [{id: 'first'}, {id: 'second'}], focused: string[] = [], ranges: number[][] = [];
  let seeAll = 0;
  const row = await mount(Row, {title: 'Continue Watching', items, getKey: (item: {id: string}) => item.id,
    itemWidth: 400, itemHeight: 225, selection: {active: false, isSelected: () => false, onToggle() {}, onEnter() {}},
    onSeeAll: () => seeAll++, onVisibleRange: (first: number, last: number) => ranges.push([first, last]),
    onItemFocus: (item: {id: string}) => focused.push(item.id),
    renderItem: (item: {id: string}, context: any) => React.createElement('View', {key: item.id, testID: item.id, onFocus: context.onFocus})});
  try {
    let scroll = find(row.tree, 'AnimatedScrollView');
    nodes(scroll).find(node => node.props.testID === 'first')!.props.onFocus(); await row.host.flush();
    assert.deepEqual(state.workletTargets, [], 'preferred native focus can arrive before viewport measurement without scrolling against zero width');
    scroll.props.onLayout({nativeEvent: {layout: {width: 1920}}}); await row.host.flush();
    assert.deepEqual(state.workletTargets, [0], 'the measured viewport re-anchors the already focused first card at its200px safe edge');
    scroll = find(row.tree, 'AnimatedScrollView');
    const first = nodes(scroll).find(node => node.props.testID === 'first')!;
    const placed = nodes(scroll).find(node => node.props.style?.position === 'absolute')!;
    const scrollStyle = Object.assign({}, ...scroll.props.style);
    assert.equal(scrollStyle.marginLeft, 160, 'TV horizontal track clips cleanly right of the collapsed left rail');
    assert.equal(scrollStyle.overflow, 'hidden');
    assert.equal(placed.props.style.left + scrollStyle.marginLeft, 200, 'clipping at the rail preserves the 200px drawn card edge');
    assert.equal(placed.props.style.top + scrollStyle.marginTop, 0, 'ring clearance does not add space below the heading');
    assert.ok(placed.props.style.top >= 18, 'the 1.08 scale and 8px outer ring fit above the track');
    first.props.onFocus(); await row.host.flush(); assert.deepEqual(focused, ['first', 'first']);
    assert.deepEqual(ranges.at(-1), [0, 1]);
    assert.equal(find(row.tree, 'Pressable'), undefined, 'DESIGN.md TV focus: row headings and See all are not TV stops');
    assert.equal(seeAll, 0, 'See all is supplied by the card hold menu, never a second heading target');
  } finally {await row.host.unmount();}
});

test('TV art focus paints an outer ring and soft shadow without an elevated interior surface', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const art = await mount(ArtFrame, {height: 225, focused: true, children: null});
  try {
    const ring = nodes(art.tree).find(node => Array.isArray(node.props.style) && node.props.style[0]?.boxShadow)!;
    assert.ok(ring);
    assert.equal(ring.props.style[0].elevation, undefined);
    assert.equal(ring.props.style[0].backgroundColor, undefined);
    assert.equal(ring.props.style[0].top, -8);
    assert.equal(ring.props.style[0].boxShadow[0].offsetX, 0);
    assert.equal(ring.props.style[0].boxShadow[0].offsetY, 0);
    assert.equal(ring.props.style[0].boxShadow[0].spreadDistance, 0);
    assert.equal(ring.props.style[0].boxShadow[0].blurRadius, 20);
  } finally {await art.host.unmount();}
});


test('the real overlay gallery lets an initially open surface own its window and Cancel retains the opener', async () => {
  for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    const gallery = await mount(overlayGalleries.find(value => value.id === 'overlays-dialog')!.render, {});
    const sceneElement = gallery.tree as Element;
    const scene = await mount(sceneElement.type, sceneElement.props);
    try {
      assert.equal((scene.tree as Element).type, 'View');
      assert.ok(find(scene.tree, OverlaysProvider));
      assert.equal(nodes(scene.tree).some(node => node.type === 'Modal'), false);
      const dialog = find(scene.tree, Dialog);
      assert.equal(dialog.props.open, true);
      const opener = find(scene.tree, Button);
      assert.ok(opener.props.ref);
      assert.equal(dialog.props.returnFocusRef, opener.props.ref);
      const cancel = nodes(dialog.props.footer).find(node => node.type === Button)!;
      cancel.props.onPress(); await gallery.host.flush();
      const updated = (gallery.tree as Element).props;
      await scene.update(updated);
      assert.equal(find(scene.tree, Dialog).props.open, false);
      assert.ok(find(scene.tree, Button));
    } finally {await scene.host.unmount(); await gallery.host.unmount();}
  }
});


test('actual selection galleries render list changes when native Intl.ListFormat is unavailable', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'ListFormat')!;
  Object.defineProperty(Intl, 'ListFormat', {...descriptor, value: undefined});
  t.after(() => Object.defineProperty(Intl, 'ListFormat', descriptor));
  for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    for (const id of ['selection-circles', 'selection-playlist', 'selection-editor', 'selection-deleteOne']) {
      const gallery = await mount(selectionGalleries.find(value => value.id === id)!.render, {});
      const exampleElement = (gallery.tree as Element).props.children as Element;
      const example = await mount(exampleElement.type, exampleElement.props);
      try {
        assert.ok(example.tree);
        if (id === 'selection-editor') {
          const editor = find(example.tree, BulkEditor);
          assert.ok(editor.props.summary.some((part: {id: string; text: string}) => part.id === 'tags-add' && part.text.length > 0));
        }
      } finally {await example.host.unmount(); await gallery.host.unmount();}
    }
  }
});

test('optional DEV selection trace preserves exact close reasons, actual actions and the closed mutation fence', async () => {
  const previous = globalThis.__porticoNativeSelectionTrace, previousTheme = state.theme;
  state.theme = createTheme({isTV: false, width: 390});
  globalThis.__porticoNativeSelectionTrace = [];
  try {
    for (const [scenario, component] of [['playlist', PlaylistPicker], ['mixed', MixedEditExplainer]] as const) {
      const gallery = await mount(selectionGalleries.find(value => value.id === `selection-${scenario}`)!.render, {});
      const exampleElement = (gallery.tree as Element).props.children as Element;
      const example = await mount(exampleElement.type, exampleElement.props);
      try {
        const surface = () => find(example.tree, component);
        surface().props.onOpenChange(false, 'escape'); await example.host.flush();
        assert.equal(surface().props.open, false);
        assert.deepEqual(globalThis.__porticoNativeSelectionTrace.at(-1), {kind: 'open-change', scenario, surface: `dev.selection.${scenario}.surface`, next: false, reason: 'escape'});
        surface().props.onOpenChange(true, 'action'); await example.host.flush();
        assert.equal(surface().props.open, true);
        if (scenario === 'playlist') {
          assert.throws(() => surface().props.onAdd('family-movies'), /complete props from the actual fenced controller/);
          assert.deepEqual(globalThis.__porticoNativeSelectionTrace.at(-1), {kind: 'mutation-attempt'});
          assert.equal(surface().props.open, true, 'the observer must not invent a successful add or dismissal');
        } else {
          surface().props.onKeepOnly('movie'); await example.host.flush();
          assert.deepEqual(globalThis.__porticoNativeSelectionTrace.at(-1), {kind: 'action', scenario, action: 'keep-only', value: 'movie'});
        }
        for (let index = 0; index < 70; index++) surface().props.onOpenChange(index % 2 === 0, 'outside');
        await example.host.flush();
        assert.equal(globalThis.__porticoNativeSelectionTrace.length, 64);
        assert.deepEqual(globalThis.__porticoNativeSelectionTrace.at(-1), {kind: 'open-change', scenario, surface: `dev.selection.${scenario}.surface`, next: false, reason: 'outside'});
        assert.equal(surface().props.open, false);
      } finally {await example.host.unmount(); await gallery.host.unmount();}
    }
  } finally {globalThis.__porticoNativeSelectionTrace = previous; state.theme = previousTheme;}
});


test('TV panel artwork gets a full unpadded frame independent of the controls padding', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const panel = await mount(PanelBackground, {});
  try {
    const root = panel.tree as Element;
    assert.equal(root.type, 'View');
    assert.equal(root.props.pointerEvents, 'none');
    assert.equal(root.props.accessible, false);
    assert.equal(root.props.style.position, 'absolute');
    assert.equal(root.props.style.width, undefined);
    const svg = root.props.children as Element;
    assert.equal(svg.type, 'Svg');
    assert.equal(svg.props.width, '100%');
    assert.equal(svg.props.height, '100%');
    assert.equal(svg.props.style, undefined);
  } finally {await panel.host.unmount();}
});


test('real state galleries request initial TV focus only on TV, preserving the native phone state', async () => {
  for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    for (const id of ['states-connection', 'states-page-failure']) {
      const gallery = await mount(stateGalleries.find(value => value.id === id)!.render, {});
      try {assert.equal(find(gallery.tree, StateLayout).props.primaryAction.preferredFocus, isTV);}
      finally {await gallery.host.unmount();}
    }
  }
});

test('state icon glass excludes its Android foreground from root capture and retains Apple material and TV fill', async () => {
  const previous = {theme: state.theme, os: state.os};
  try {
    for (const os of ['android', 'ios'] as const) {
      state.os = os;
      for (const isTV of [false, true]) {
        state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
        const layout = await mount(StateLayout, {title: 'Actual state', icon: 'i-download'});
        let material: Awaited<ReturnType<typeof mount>> | undefined;
        try {
          const boundary = nodes(layout.tree).find(node => node.type === MaterialBlurView);
          material = boundary ? await mount(boundary.type, boundary.props) : undefined;
          const blur = material?.tree as Element | undefined;
          const disk = nodes(layout.tree).find(node => node.props.style?.width === (isTV ? 88 : 54) && node.props.style?.height === (isTV ? 88 : 54))!;
          assert.ok(disk);
          const androidGlass = os === 'android' && !isTV;
          assert.equal(disk.props.style.borderWidth, androidGlass ? 0 : 1);
          assert.equal(disk.props.style.borderColor, `${state.theme.colors.text}1F`);
          assert.equal(disk.props.style.backgroundColor, os === 'android' && !isTV ? 'transparent' : `${state.theme.colors.text}1A`);
          const icon = find(disk, Icon);
          assert.equal(icon.props.name, 'i-download');
          assert.equal(icon.props.size, isTV ? 40 : 26);
          assert.equal(icon.props.color, state.theme.colors.text);
          if (os === 'android' && isTV) {
            assert.equal(blur, undefined, 'Android TV keeps the drawn translucent fill without video blur');
          } else {
            assert.ok(blur);
            assert.equal(boundary!.props.blurAmount, 20);
            assert.equal(boundary!.props.blurType, 'dark');
            assert.equal(boundary!.props.overlayColor, os === 'android' ? `${state.theme.colors.text}1A` : undefined);
            assert.equal(boundary!.props.reducedTransparencyFallbackColor, state.theme.colors.raised);
            if (androidGlass) {
              assert.equal(blur.type, 'View', 'Android renders a translucent surface View instead of native BlurView');
              assert.equal(blur.props.style[1].backgroundColor, state.theme.colors.raised);
              assert.equal(disk.props.children, boundary, 'Android must not capture any sibling foreground into its own blur');
              assert.equal(find(blur, Icon), icon, 'the native root capture excludes the BlurView subtree');
              const border = nodes(blur.props.children).find(node => node.props.style?.borderWidth === 1)!;
              assert.ok(border, 'the drawn border remains in the excluded foreground subtree');
              assert.equal(border.props.style.borderColor, `${state.theme.colors.text}1F`);
              assert.equal(border.props.style.borderRadius, state.theme.baseRadii.pill);
              const layout = blur.props.children;
              assert.equal(layout.type, 'View');
              assert.equal(layout.props.collapsable, false, 'one real RN layout child keeps the glyph centered inside native FrameLayout');
              assert.equal(layout.props.style.inset, 0);
              assert.equal(layout.props.style.alignItems, 'center');
              assert.equal(layout.props.style.justifyContent, 'center');
            } else {
              assert.equal(blur.type, 'BlurView', 'Apple retains the native UIBlurEffect host');
              assert.equal(blur.props.blurAmount, 20);
              assert.equal(blur.props.blurType, 'dark');
              assert.equal(blur.props.overlayColor, undefined);
              assert.equal(blur.props.reducedTransparencyFallbackColor, state.theme.colors.raised);
              assert.equal(nodes(blur.props.children).includes(icon), false, 'Apple retains its existing native material composition');
            }
          }
        } finally {await material?.host.unmount(); await layout.host.unmount();}
      }
    }
  } finally {state.theme = previous.theme; state.os = previous.os;}
});

function nativeFocusable(tree: ReactNode): Element {
  const element = tree as any;
  return element.type.render(element.props, element.props.ref);
}

async function actualRegion(id: string) {
  const provider = await mount(FocusProvider, {children: null}), providerElement = provider.tree as any;
  const registryContext: [any, unknown] = [providerElement.type, providerElement.props.value];
  const outer = await mount(FocusRegion, {id, children: null}, [registryContext]);
  const element = outer.tree as any;
  const region = typeof element.type === 'string' ? undefined : await mount(element.type, element.props, [registryContext]);
  const guide = (region ? region.tree : element) as any, childContext: [any, unknown] = [guide.props.children.type, id];
  return {registry: providerElement.props.value, contexts: [registryContext, childContext],
    async unmount() {if (region) await region.host.unmount(); await outer.host.unmount(); await provider.host.unmount();}};
}

test('F06 CardFrame and TextField attach exactly the hosts native props make eligible', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const scope = await actualRegion('eligibility');
  const cardProps = {title: 'Actual card', focusId: 'card', primaryAction: 'navigate', onNavigate() {}, children: () => null};
  const card = await mount(CardFrame, {...cardProps, disabled: true}, scope.contexts);
  const host = {nativeTag: 301, requestTVFocus() {}};
  try {
    let native = find(card.tree, 'Pressable'); native.props.ref(host); assert.equal(native.props.focusable, false);
    assert.equal(scope.registry.child({regionId: 'eligibility', childId: 'card'}), undefined);
    await card.update({...cardProps, focusable: false}); assert.equal(find(card.tree, 'Pressable').props.focusable, false);
    assert.equal(scope.registry.child({regionId: 'eligibility', childId: 'card'}), undefined);
    await card.update(cardProps); native = find(card.tree, 'Pressable'); assert.equal(native.props.focusable, true);
    assert.equal(scope.registry.child({regionId: 'eligibility', childId: 'card'}), host);
    const input = await mount(TVTextField, {focusId: 'input', focusable: false}, scope.contexts);
    const field = await mount(Focusable, find(input.tree, Focusable).props, scope.contexts);
    const fieldNative = () => {const element = field.tree as Element; return (element.type as any).render(element.props, element.props.ref) as Element;};
    try {
      const inputHost = {nativeTag: 302, requestTVFocus() {}}; fieldNative().props.ref(inputHost);
      assert.equal(find(input.tree, 'TextInput').props.focusable, false, 'the hidden keyboard input never enters navigation');
      assert.equal(scope.registry.child({regionId: 'eligibility', childId: 'input'}), undefined);
      await input.update({focusId: 'input', editable: false}); await field.update(find(input.tree, Focusable).props);
      assert.equal(fieldNative().props.focusable, false);
      await input.update({focusId: 'input'}); await field.update(find(input.tree, Focusable).props);
      assert.notEqual(fieldNative().props.focusable, false);
      assert.equal(scope.registry.child({regionId: 'eligibility', childId: 'input'}), inputHost);
    } finally {await field.host.unmount(); await input.host.unmount();}
  } finally {await card.host.unmount(); await scope.unmount();}
});

test('a wide library header draws its switcher as the round chevron alone; the phone bar keeps the centred name', async () => {
  // tablet 3-5 and desktop-browse set the library's name as the title and the switcher beside it as a round chevron. A name
  // drawn inside that 44 pt slot was cut to "F…" (owner: no cut text), whatever trigger the screen asked for.
  const previous = state.theme;
  try {
    const props = {libraries: [{id: 'films', name: 'Films'}], value: 'films', onValueChange() {}, trigger: 'name' as const};
    const element = React.createElement(LibrarySwitcher, props);
    const named = (tree: ReactNode) => nodes(tree).some(node => node.type === 'Text' && node.props.children === 'Films');
    for (const [Header, width, isTV, slot] of [[LibraryMediumHeader, 820, false, 'chevron'], [LibraryExpandedHeader, 1180, false, 'chevron'],
      [LibraryHeader, 1920, true, 'chevron'], [StickyBrowseHeader, 390, false, 'name']] as const) {
      state.theme = createTheme({isTV, width});
      const header = await mount(Header, {name: 'Films', switcher: element});
      try {
        const tree: any = header.tree, inBar = Header === StickyBrowseHeader ? tree.props.center : undefined;
        const provider: any = inBar ?? nodes(tree).find(node => node.props.children === element && 'value' in node.props);
        assert.equal(provider?.props.value, slot, `${Header.name} sets its switcher slot to ${slot}`);
        const drawn = await mount(LibrarySwitcher, props, [[provider.type._context ?? provider.type, slot]]);
        try {assert.equal(named(drawn.tree), slot === 'name', slot === 'name' ? 'the phone bar draws the name' : `${Header.name} draws the chevron alone`);}
        finally {await drawn.host.unmount();}
      } finally {await header.host.unmount();}
    }
    const chooser = await mount(LibrarySwitcher, props);
    try {assert.equal(named(chooser.tree), true, 'outside a header the switcher draws what it is given');} finally {await chooser.host.unmount();}
    for (const [Header, width, isTV] of [[LibraryMediumHeader, 820, false], [LibraryExpandedHeader, 1180, false],
      [LibraryHeader, 1920, true], [StickyBrowseHeader, 390, false]] as const) {
      state.theme = createTheme({isTV, width});
      const plain = await mount(Header, {name: 'Films'});
      try {
        if (Header === StickyBrowseHeader) {
          assert.equal((plain.tree as any).props.title, 'Films');
          assert.equal((plain.tree as any).props.center, undefined);
          assert.equal((plain.tree as any).props.surface, undefined, 'StickyBrowseHeader lets the page backdrop extend seamlessly under the header');
        } else {
          assert.equal(named(plain.tree), true, `${Header.name} renders plain title without a switcher`);
          assert.equal(nodes(plain.tree).some(node => node.props?.style?.borderRadius === 22), false, `${Header.name} omits empty switcher circle when no switcher is passed`);
          assert.equal(nodes(plain.tree).some(node => node.type === 'BarSurface'), false, `${Header.name} does not paint an opaque BarSurface over the page backdrop`);
        }
      } finally {await plain.host.unmount();}
    }
  } finally {state.theme = previous;}
});

test('F01 Library composites forward caller-fenced surface and semantic inner identities', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const switcher = await mount(LibrarySwitcher, {testID: 'actual-libraries', libraries: [{id: 'one/source', name: 'First'}, {id: 'second', name: 'Second'}], value: 'second', onValueChange() {}, open: true});
  const menu = await mount(LibraryMenu, {testID: 'actual-library-options', owner: false, open: true, onSaveView() {}, onMarkAll() {}, onEditPins() {}});
  try {
    const surface = find(switcher.tree, Popover); assert.equal(surface.props.testID, 'actual-libraries-surface');
    const choices = nodes(surface).filter(node => node.type === MenuRow);
    assert.deepEqual(choices.map(node => node.props.focusId), ['one/source', 'second']);
    assert.deepEqual(choices.map(node => node.props.testID), ['actual-libraries-library-one%2Fsource', 'actual-libraries-library-second']);
    const menuSurface = find(menu.tree, Popover); assert.equal(menuSurface.props.testID, 'actual-library-options-surface');
    assert.deepEqual(nodes(menuSurface).filter(node => node.type === MenuRow).map(node => node.props.focusId), ['save-view', 'mark-all', 'edit-pins']);
    const scope = await actualRegion(surface.props.testID), choice = await mount(MenuRow, choices[0]!.props, scope.contexts);
    try {
      const target = find(choice.tree, Focusable), control = await mount(Focusable, target.props, scope.contexts);
      try {nativeFocusable(control.tree).props.ref({nativeTag: 303, requestTVFocus() {}}); assert.ok(scope.registry.child({regionId: surface.props.testID, childId: 'one/source'}));}
      finally {await control.host.unmount();}
    } finally {await choice.host.unmount(); await scope.unmount();}
  } finally {await menu.host.unmount(); await switcher.host.unmount();}
});

test('inline Banner stays in form flow with the same approved face and overlay default', async () => {
  const previous = state.theme;
  try {for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    for (const variant of ['quiet', 'notice']) {
      let actions = 0;
      const props = {message: 'Actual server error', accessibilityLabel: 'Accessible server error', variant, tone: 'error', topInset: 27,
        action: {label: 'Actual retry', onPress: () => {actions++;}}, testID: 'form-error'};
      const overlay = await mount(Banner, props), explicit = await mount(Banner, {...props, placement: 'overlay'}), inline = await mount(Banner, {...props, placement: 'inline'});
      try {
        assert.deepEqual((overlay.tree as Element).props.style, {position: 'absolute', top: 27, left: 0, right: 0, zIndex: state.theme.layers.notice, alignItems: 'center', paddingHorizontal: isTV ? 96 : 16});
        assert.deepEqual((explicit.tree as Element).props.style, (overlay.tree as Element).props.style);
        assert.deepEqual((inline.tree as Element).props.style, {alignSelf: 'stretch'});
        const face = find(inline.tree, 'AnimatedView'), original = find(overlay.tree, 'AnimatedView');
        assert.deepEqual(face.props.style, original.props.style, 'placement preserves material, dimensions, type and animation');
        assert.equal(face.props.testID, 'form-error'); assert.equal(face.props.accessibilityLiveRegion, 'polite');
        assert.deepEqual(find(inline.tree, 'Text').props, find(overlay.tree, 'Text').props);
        assert.deepEqual(nodes(inline.tree).filter(node => node.type === Icon).map(node => node.props), nodes(overlay.tree).filter(node => node.type === Icon).map(node => node.props));
        const action = find(inline.tree, Button);
        assert.equal(Boolean(action), variant === 'notice');
        if (action) {action.props.onPress(); assert.equal(actions, 1);}
      } finally {await inline.host.unmount(); await explicit.host.unmount(); await overlay.host.unmount();}
    }
    for (const placement of ['overlay', 'inline']) {
      const hidden = await mount(Banner, {message: 'Actual server error', visible: false, placement});
      try {assert.equal(hidden.tree, null);} finally {await hidden.host.unmount();}
    }
  }} finally {state.theme = previous;}
});

test('Library Save view follows caller eligibility without disabling the other menu commands', async () => {
  const previous = state.theme;
  try {for (const isTV of [false, true]) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    for (const canSaveView of [undefined, true, false]) {
      const events: unknown[] = [];
      const menu = await mount(LibraryMenu, {testID: 'save-eligibility', owner: false, open: true, canSaveView,
        onOpenChange: (open: boolean) => events.push(open), onSaveView: () => events.push('save'), onMarkAll() {}, onEditPins() {}});
      const rows = nodes(find(menu.tree, Popover)).filter(node => node.type === MenuRow);
      const save = rows.find(row => row.props.focusId === 'save-view')!;
      const scope = await actualRegion('save-eligibility-surface'), row = await mount(MenuRow, save.props, scope.contexts);
      const control = await mount(Focusable, find(row.tree, Focusable).props, scope.contexts);
      try {
        assert.deepEqual(rows.map(item => item.props.focusId), ['save-view', 'mark-all', 'edit-pins']);
        assert.equal(save.props.disabled, canSaveView === false);
        assert.ok(rows.slice(1).every(item => !item.props.disabled));
        const native = nativeFocusable(control.tree), host = {nativeTag: 304, requestTVFocus() {}};
        native.props.ref(host);
        assert.equal(native.props.disabled, canSaveView === false);
        assert.equal(native.props.accessibilityState.disabled, canSaveView === false);
        if (isTV) assert.equal(scope.registry.child({regionId: 'save-eligibility-surface', childId: 'save-view'}), canSaveView === false ? undefined : host);
        if (canSaveView !== false) {save.props.onPress(); assert.deepEqual(events, [false, 'save']);}
        else assert.deepEqual(events, []);
      } finally {await control.host.unmount(); await row.host.unmount(); await scope.unmount(); await menu.host.unmount();}
    }
  }} finally {state.theme = previous;}
});

test('F09 the rail\'s anchored TV flyout holds its in-window native focus guide; any other anchored TV menu is the side sheet (R9)', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const anchorRef = {current: {measureInWindow: (run: any) => run(300, 200, 100, 60)}}, items = [{id: 'action', label: 'Actual action', onSelect() {}}];
  const sheet = await mount(Menu, {testID: 'anchored-menu', open: true, onOpenChange() {}, presentation: 'anchored', anchorRef, items});
  try {assert.notEqual((sheet.tree as any).type, Popover, 'R9: a TV menu is never a pointer drop-down');}
  finally {await sheet.host.unmount();}
  // The flyout re-measures its anchor each frame while the rail moves; this case looks at one frame.
  const request = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 0; globalThis.cancelAnimationFrame = () => {};
  const menu = await mount(Menu, {testID: 'anchored-menu', open: true, onOpenChange() {}, presentation: 'anchored', placement: 'right-end', anchorRef, items});
  try {
    const popover = menu.tree as any; assert.equal(popover.type, Popover); assert.equal(popover.props.holdFocus, true); assert.equal(popover.props.modal, undefined);
    const surface = await mount(Popover, popover.props);
    try {
      await surface.host.flush(); const boundary = nodes(surface.tree).find(node => (node.type as any)?.name === 'FocusBoundary')!;
      assert.ok(boundary); assert.equal(boundary.props.modal, true, 'containment is independent of the native window modality');
    } finally {await surface.host.unmount();}
  } finally {await menu.host.unmount(); globalThis.requestAnimationFrame = request; globalThis.cancelAnimationFrame = cancel;}
});

test('F10 standalone Row owns one provider and reports actual raw viewport keys across retained holes', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const seen: (readonly string[])[] = [], items = ['a', 'b', 'c', 'd'].map(id => ({id}));
  const props = {title: 'Actual row', items, getKey: (item: {id: string}) => item.id, getFocusId: (item: {id: string}) => `source/${item.id}`,
    initialViewportWidth: 200, itemWidth: 100, itemHeight: 150, gap: 0, gutter: 0, rightGutter: 0, focus: {id: 'standalone'},
    selection: {active: false, isSelected: () => false, onToggle() {}, onEnter() {}},
    onVisibleKeys: (keys: readonly string[]) => seen.push(keys),
    renderItem: (item: {id: string}, context: any) => React.createElement('View', {testID: `actual-${item.id}`, context})};
  const row = await mount(Row, props);
  try {
    assert.deepEqual(seen.at(-1), ['a', 'b']); const registry = row.focusRegistry;
    registry.didFocus({regionId: 'standalone', childId: 'source/b'}); await row.host.flush();
    await row.update({...props, items: [items[3], items[2], items[0]]});
    const rendered = nodes(row.tree).filter(node => node.props.context);
    assert.deepEqual(rendered.map(node => [node.props.context.id, node.props.context.index]), [['a', 0], ['c', 2], ['d', 3]]);
    assert.deepEqual(seen.at(-1), ['a'], 'physical hole at position1 does not enroll items[1]');
    assert.equal(row.focusRegistry, registry);
  } finally {await row.host.unmount();}
});

test('F13 separate Tabs and Segmented groups fence shared semantic values and preserve explicit IDs', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const items = [{value: 'all', label: 'Actual all'}], scope = await actualRegion('choices');
  const a = await mount(Tabs, {testID: 'group-a', items}), b = await mount(Segmented, {testID: 'group-b', items}), explicit = await mount(Tabs, {testID: 'group-c', items, itemProps: () => ({focusId: 'explicit-child', testID: 'explicit-host'})});
  try {
    const first = find(a.tree, Focusable), second = find(b.tree, Focusable), override = find(explicit.tree, Focusable);
    assert.notEqual(first.props.focusId, second.props.focusId); assert.equal(override.props.focusId, 'explicit-child'); assert.equal(override.props.testID, 'explicit-host');
    const firstTarget = await mount(Focusable, first.props, scope.contexts), secondTarget = await mount(Focusable, second.props, scope.contexts);
    try {
      const one = {nativeTag: 304, requestTVFocus() {}}, two = {nativeTag: 305, requestTVFocus() {}};
      nativeFocusable(firstTarget.tree).props.ref(one); nativeFocusable(secondTarget.tree).props.ref(two);
      assert.equal(scope.registry.child({regionId: 'choices', childId: first.props.focusId}), one); assert.equal(scope.registry.child({regionId: 'choices', childId: second.props.focusId}), two);
      await firstTarget.host.unmount(); assert.equal(scope.registry.child({regionId: 'choices', childId: second.props.focusId}), two);
    } finally {await firstTarget.host.unmount(); await secondTarget.host.unmount();}
  } finally {await a.host.unmount(); await b.host.unmount(); await explicit.host.unmount(); await scope.unmount();}
});


test('Q6 touch menus opt into compact sheets or anchored 300pt popovers without changing account defaults', async () => {
  const props = {title: 'Actual title', open: true, width: 420, onOpenChange() {}, anchorRef: {current: {measureInWindow(run: any) {run(100, 100, 150, 225);}}}, items: [{id: 'play', label: 'Play', onSelect() {}}]};
  state.theme = createTheme({isTV: false, width: 820});
  const touch = await mount(Menu, {...props, touchContext: true});
  try {
    const surface = find(touch.tree, Popover);
    assert.equal(surface.props.touchContext, true); assert.equal(surface.props.modal, true); assert.equal(surface.props.backdropOpacity, .58);
    assert.equal(surface.props.width, 300);
  } finally {await touch.host.unmount();}
  const account = await mount(Menu, props);
  try {assert.equal(find(account.tree, Popover).props.touchContext, false); assert.equal(find(account.tree, Popover).props.width, 420);} finally {await account.host.unmount();}
  state.theme = createTheme({isTV: false, width: 390});
  const compact = await mount(Menu, {...props, touchContext: true});
  try {
    const sheet = nodes(compact.tree).find(node => node.props.fitContent === true)!;
    assert.equal(sheet.props.backdropOpacity, .58);
    assert.equal(sheet.props.width, undefined);
    assert.deepEqual(find(compact.tree, MenuRow).props.style, {minHeight: 44});
  } finally {await compact.host.unmount();}
});

test('an anchored TV menu preserves its real header, trailing content, actions and return focus', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  const header = React.createElement('View', {testID: 'actual-profile-header'}), trailing = React.createElement('Text', {}, '3 new');
  const anchorRef = {current: {measureInWindow(run: any) {run(72, 948, 320, 76);}}};
  const calls: string[] = [];
  const menu = await mount(Menu, {testID: 'profile-menu', title: 'Actual profile', context: header, open: true, presentation: 'anchored',
    anchorRef, returnFocusRef: anchorRef, placement: 'right-end', offset: 168, alignOffset: -8, width: 640,
    onOpenChange(open: boolean, reason: string) {calls.push(`${open}:${reason}`);},
    items: [{id: 'notifications', label: 'Notifications', trailing, onSelect() {calls.push('notifications');}}]});
  try {
    const popover = find(menu.tree, Popover);
    assert.equal(popover.props.headerContext, header); assert.equal(popover.props.returnFocusRef, anchorRef);
    assert.equal(popover.props.placement, 'right-end'); assert.equal(popover.props.offset, 168); assert.equal(popover.props.alignOffset, -8);
    assert.equal(popover.props.width, 640); assert.equal(popover.props.footer, undefined); assert.equal(popover.props.holdFocus, true);
    assert.equal(nodes(popover).filter(node => node.type === 'ScrollView').length, 1);
    const row = find(popover, MenuRow); assert.equal(row.props.trailing, trailing); assert.equal(row.props.tvFlyout, true);
    row.props.onPress(); assert.deepEqual(calls, ['notifications', 'false:action']);
    row.props.onMenu(); assert.equal(calls.at(-1), 'false:back');
  } finally {await menu.host.unmount();}
});

test('right-end Popover positions from native measurements and reanchors while the rail moves', async () => {
  state.theme = createTheme({isTV: true, width: 1920});
  let nextFrame: FrameRequestCallback | undefined, cancelled = false;
  const request = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = run => {nextFrame = run; return 7;};
  globalThis.cancelAnimationFrame = id => {assert.equal(id, 7); cancelled = true;};
  let anchor = {x: 72, y: 948, width: 320, height: 76};
  const surface = await mount(Popover, {testID: 'measured-menu', title: 'Actual profile', open: true, onOpenChange() {}, width: 640,
    placement: 'right-end', offset: 168, alignOffset: -8, holdFocus: true, anchorRef: {current: {measureInWindow(run: any) {run(anchor.x, anchor.y, anchor.width, anchor.height);}}}, children: null});
  try {
    await surface.host.flush();
    const content = nodes(surface.tree).find(node => node.props.onLayout)!;
    content.props.onLayout({nativeEvent: {layout: {height: 525}}}); await surface.host.flush();
    assert.deepEqual(find(surface.tree, OverlayPortal).props.rect, {x: 560, y: 491, width: 640, height: 525});
    anchor = {...anchor, x: 82, y: 958}; nextFrame!(0); await surface.host.flush();
    assert.deepEqual(find(surface.tree, OverlayPortal).props.rect, {x: 570, y: 501, width: 640, height: 525});
    assert.equal(nodes(surface.tree).find(node => (node.type as any)?.name === 'FocusBoundary')!.props.modal, true);
  } finally {await surface.host.unmount(); globalThis.requestAnimationFrame = request; globalThis.cancelAnimationFrame = cancel;}
  assert.equal(cancelled, true);
});

test('Q6 custom compact heading replaces only the touch sheet heading, including explicit null', async () => {
  state.theme = createTheme({isTV: false, width: 390});
  const header = React.createElement('View', {testID: 'captured-member-header'});
  const props = {title: 'Actual title', open: true, onOpenChange() {}, items: [], touchHeader: header};
  const menu = await mount(Menu, {...props, touchContext: true});
  try {
    assert.equal((menu.tree as Element).props.headerContent, header);
    await menu.update({...props, touchContext: true, touchHeader: null}); assert.equal((menu.tree as Element).props.headerContent, null);
    await menu.update(props); assert.equal((menu.tree as Element).props.headerContent, undefined);
  } finally {await menu.host.unmount();}
});

test('E-mobile-31 an outside press releases the modal Popover window at once and leaves no scrim after the exit', async t => {
  state.theme = createTheme({isTV: false, width: 390});
  t.mock.timers.enable({apis: ['setTimeout']});
  const anchorRef = {current: {measureInWindow(run: any) {run(100, 50, 190, 44);}}};
  let open = true; const reasons: string[] = [];
  const props = () => ({testID: 'switcher', title: 'Switch', open, onOpenChange(next: boolean, reason: string) {open = next; reasons.push(reason);}, anchorRef, placement: 'bottom-center', width: 252, offset: 4, modal: true, backdropOpacity: .62, children: null});
  const surface = await mount(Popover, props());
  try {
    await surface.host.flush();
    assert.equal(find(surface.tree, 'Modal' as any).props.visible, true);
    nodes(surface.tree).find(node => node.type === 'Pressable')!.props.onPress();
    assert.deepEqual(reasons, ['outside']);
    await surface.update(props());
    // The native window must not wait on the 120 ms JS exit timer to stop dimming and blocking touches.
    assert.equal(find(surface.tree, 'Modal' as any).props.visible, false);
    t.mock.timers.tick(200); await surface.host.flush();
    assert.equal(nodes(surface.tree).some(node => node.type === 'Modal'), false);
    assert.equal(surface.tree, null);
  } finally {await surface.host.unmount();}
});

test('a poster title wraps to a second line before it is cut; TV too (the owner no-cut rule, 18 Nov); an explicit count wins (W3 F1, F6, F20)', async () => {
  const {PosterCard} = await import('../src-next/kit/cards/MediaCards.tsx');
  const {Caption} = await import('../src-next/kit/cards/primitives.tsx');
  for (const [isTV, titleLines, lines] of [[false, undefined, 2], [true, undefined, 2], [false, 1, 1]] as const) {
    state.theme = createTheme({isTV, width: isTV ? 1920 : 390});
    const portrait = (props: any) => {const element: any = PosterCard(props); return element.type(element.props);};
    const card = await mount(portrait, {title: 'Little Nemo in Slumberland', onNavigate() {}, width: 120, ...(titleLines ? {titleLines} : {})});
    try {
      const content = (card.tree as Element).props.children({focused: false, hovered: false, pressed: false, holding: false});
      assert.equal(find(content, Caption).props.lines, lines);
    } finally {await card.host.unmount();}
  }
  state.theme = createTheme({isTV: false, width: 390});
});

test('Settings frames keep one tree on every form: a phone-tablet-phone resize restyles the list and the page and never remounts what they hold', async () => {
  // A foldable opening or a tablet crossing 600 changes the form; the open page's edits and scroll must survive it, so the
  // path React reconciles from each frame's root to its content may not change with the form.
  const previous = state.theme;
  const typed = React.createElement('TextInput', {testID: 'typed', value: 'kept'});
  const path = (node: ReactNode, target: unknown, at: string[] = []): string[] | undefined => {
    if (node === target) return at;
    const children = React.isValidElement<Record<string, any>>(node) ? node.props.children : node;
    const list = Array.isArray(children) ? children : [children];
    for (const [index, child] of list.entries()) {
      if (!React.isValidElement(child) && !Array.isArray(child)) {if (child === target) return [...at, String(index)]; continue;}
      const type = React.isValidElement(child) ? (typeof child.type === 'string' ? child.type : (child.type as any).displayName ?? (child.type as any).name ?? 'provider') : 'list';
      const found = path(child, target, [...at, `${index}:${type}`]);
      if (found) return found;
    }
    return undefined;
  };
  const body = async (frame: any, props: any, target: unknown) => {
    let tree: ReactNode;
    const host = createFabricHookHost(() => {const scope: any = frame(props); tree = scope.props.children.type(scope.props.children.props);});
    await host.mount();
    try {return path(tree, target);} finally {await host.unmount();}
  };
  try {
    for (const [name, frame, props, target] of [
      ['SettingsListFrame', SettingsListFrame, {bar: {title: 'Settings'}, list: React.createElement('View', {testID: 'list'}), page: typed}, typed],
      ['SettingsPageFrame', SettingsPageFrame, {title: 'Playback', children: typed}, typed],
    ] as const) {
      const paths: (string[] | undefined)[] = [];
      for (const width of [390, 820, 390]) {state.theme = createTheme({isTV: false, width}); paths.push(await body(frame, props, target));}
      assert.ok(paths[0], `${name} draws its content`);
      assert.deepEqual(paths[1], paths[0], `${name}: phone to tablet keeps the content's place`);
      assert.deepEqual(paths[2], paths[0], `${name}: tablet back to phone keeps it`);
    }
  } finally {state.theme = previous;}
});

test('a Settings detail keeps its parent Back action beside the tablet list', async () => {
  const previous = state.theme;
  state.theme = createTheme({isTV: false, width: 820});
  let returned = 0;
  const back = {label: 'Films', testID: 'films-back', onPress: () => {returned++;}};
  const page = React.createElement(SettingsPageFrame, {title: '12 Angry Men', back});
  const host = await mount(() => {
    const list = SettingsListFrame({bar: {title: 'Settings'}, list: null, page});
    const listBody = list.props.children.type(list.props.children.props);
    const beside = nodes(listBody).find(node => node.props.value === true && node.props.children?.props?.children === page)!;
    const context = beside.type as React.Context<boolean>;
    const pageBody = SettingsPageFrame(page.props).props.children;
    const saved = (context as any)._currentValue2;
    (context as any)._currentValue2 = beside.props.value;
    try {return pageBody.type(pageBody.props);}
    finally {(context as any)._currentValue2 = saved;}
  }, {});
  try {
    const control = find(host.tree, Button);
    assert.equal(control.props.testID, 'films-back');
    assert.equal(control.props.children, 'Films');
    control.props.onPress();
    assert.equal(returned, 1);
  } finally {await host.host.unmount(); state.theme = previous;}
});
