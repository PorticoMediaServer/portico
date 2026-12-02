// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {createFabricHookHost, act} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme.ts';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : React.isValidElement<any>(node) ? [node, ...nodes(node.props.children)] : [];
const flat = (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style ?? {};

async function renderAmbient({isTV = false, width, treatment, foreground = true, foregroundFraction, foregroundFade}: {
  isTV?: boolean; width: number; treatment: string; foreground?: boolean; foregroundFraction?: number; foregroundFade?: 'left';
}) {
  let tree: any;
  const theme = createTheme({isTV, width});
  const mod = await screenModule(new URL('../src-next/kit/artwork/Surfaces.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      View: 'View',
      StyleSheet: {absoluteFillObject: {}, create: (value: any) => value},
      Animated: {
        View: 'AnimatedView',
        Value: class {constructor(public value: number) {} stopAnimation() {} setValue(next: number) {this.value = next;}},
        timing: () => ({start() {}}),
      },
    },
    'react-native-reanimated': {default: {View: 'ReanimatedView'}},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Mask: 'Mask', RadialGradient: 'RadialGradient', Rect: 'Rect', Stop: 'Stop'},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useReducedMotion: () => false},
    '../dev-observation': {useNativeObservation() {}},
    '../../platform/ArtworkAlphaMask': {ArtworkAlphaMask: 'ArtworkAlphaMask'},
    './Artwork': {Artwork: 'Artwork'},
    './model': {artworkArrivalDuration: () => 180},
  });
  const art = {uri: 'https://example.test/art', cacheKey: 'art'};
  const ambient = {uri: 'https://example.test/amb', url: '/amb', cacheKey: 'amb', variant: 'ambient-v1', version: 'a'.repeat(64), maxEdge: 64};
  const host = createFabricHookHost(() => {
    tree = mod.AmbientArt({
      source: ambient,
      foreground: foreground ? art : undefined,
      treatment,
      foregroundFraction,
      foregroundFade,
      width,
      height: isTV ? 900 : 470,
      testID: 'hero',
    });
  });
  await host.mount();
  await act(() => {});
  const all = nodes(tree);
  // Mount any child scrim/overlay components inside Surfaces.tsx so we can inspect their SVG stops.
  const scrimElements = all.filter(node => typeof node.type === 'function');
  const renderedScrims: any[] = [];
  for (const el of scrimElements) {
    let subTree: any;
    const subHost = createFabricHookHost(() => {subTree = el.type(el.props);});
    await subHost.mount();
    await act(() => {});
    renderedScrims.push(...nodes(subTree));
    await subHost.unmount();
  }
  await host.unmount();
  return {all, scrims: renderedScrims, theme, HERO_FADE: mod.HERO_FADE, PHONE_HERO_OVERLAY: mod.PHONE_HERO_OVERLAY};
}

test('ArtworkAlphaMask builds C2 eased multi-stop ramps, skips redundant mask on bottom-only fade, and tracks layout resizes', async () => {
  let tree: any;
  const mod = await screenModule(new URL('../src-next/platform/ArtworkAlphaMask.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}}},
    '@react-native-masked-view/masked-view': {default: 'MaskedView'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Mask: 'Mask', Rect: 'Rect', Stop: 'Stop'},
  });
  const stops = mod.easedAlphaStops(0.58);
  assert.equal(stops.length, 7);
  assert.deepEqual(stops[0], {offset: 0, opacity: 0});
  assert.ok(stops[1]!.opacity > 0 && stops[1]!.opacity < 0.03, 'bottom edge feathers gently near zero before terminating');
  assert.deepEqual(stops.at(-1), {offset: 0.58, opacity: 1});
  for (let i = 1; i < stops.length; i++) {
    assert.ok(stops[i]!.offset > stops[i - 1]!.offset);
    assert.ok(stops[i]!.opacity > stops[i - 1]!.opacity);
  }

  // Bottom-only fade (leftOpaqueAt = 0): no redundant Mask intersection.
  const child = React.createElement('Child');
  const host = createFabricHookHost(() => {tree = mod.ArtworkAlphaMask({leftOpaqueAt: 0, bottomOpaqueAt: 0.72, children: child});});
  await host.mount();
  await act(() => {});
  const maskSvg = tree.props.maskElement;
  assert.equal(maskSvg.props.width, '100%');
  assert.equal(maskSvg.props.height, '100%');
  const svgNodes = nodes(maskSvg);
  assert.equal(svgNodes.some(node => node.type === 'Mask'), false, 'bottom-only fade avoids an extra Mask pass');
  assert.equal(svgNodes.some(node => node.props?.fill === 'url(#alpha-bottom)'), true);

  // Resizing (e.g. tablet rotation or growing title box) updates Svg pixel dimensions and key.
  await act(() => tree.props.onLayout({nativeEvent: {layout: {width: 1180, height: 420}}}));
  const resizedSvg = tree.props.maskElement;
  assert.equal(resizedSvg.props.width, 1180);
  assert.equal(resizedSvg.props.height, 420);
  assert.equal(resizedSvg.key, '1180x420');
  await host.unmount();
});

test('UX-20: iPad landscape Home and Title heroes dissolve wash, sharp art, and left scrim to alpha 0 with no solid-ink bottom seam', async () => {
  for (const treatment of ['hero', 'title'] as const) {
    const {all, scrims, theme, HERO_FADE} = await renderAmbient({width: 1180, treatment, foregroundFraction: treatment === 'hero' ? 0.74 : undefined});
    assert.equal(theme.form, 'expanded');
    const masks = all.filter(node => node.type === 'ArtworkAlphaMask');
    assert.equal(masks.length, 2, `${treatment}: both wash and foreground are alpha-masked`);
    assert.equal(masks[0]!.props.leftOpaqueAt, 0);
    assert.equal(masks[0]!.props.bottomOpaqueAt, HERO_FADE.washBottomOpaqueAt);
    assert.equal(masks[1]!.props.leftOpaqueAt, theme.spec.hero.mask.leftOpaqueAt);
    assert.equal(masks[1]!.props.bottomOpaqueAt, HERO_FADE.foregroundBottomOpaqueAt);
    assert.equal(scrims.some(node => node.props?.id === 'art-bottom'), false, `${treatment}: never paints a solid-ink bottom scrim`);
    const sideBottom = scrims.find(node => node.props?.id === 'art-tv-side-bottom');
    assert.ok(sideBottom, `${treatment}: left readability scrim fades vertically to alpha 0 at bottom`);
    const sideStops = nodes(sideBottom.props.children).map(stop => [stop.props.offset, stop.props.stopOpacity]);
    assert.deepEqual(sideStops[0], [0, 0]);
    assert.deepEqual(sideStops.at(-1), [HERO_FADE.sideScrimBottomFade, 1]);
  }
});

test('UX-20: iPhone and portrait iPad Home heroes alpha-mask wash and foreground and return readability overlay to alpha 0', async () => {
  for (const width of [390, 820]) {
    for (const treatment of ['phone', 'hero'] as const) {
      const {all, scrims, HERO_FADE, PHONE_HERO_OVERLAY} = await renderAmbient({width, treatment});
      const masks = all.filter(node => node.type === 'ArtworkAlphaMask');
      assert.equal(masks.length, 2, `width ${width} ${treatment}: both wash and foreground are alpha-masked`);
      assert.equal(masks[0]!.props.bottomOpaqueAt, HERO_FADE.washBottomOpaqueAt);
      assert.equal(masks[1]!.props.bottomOpaqueAt, HERO_FADE.phoneHeroBottomOpaqueAt);
      const overlay = all.find(node => node.props?.id === 'phone-hero-overlay');
      assert.ok(overlay, `width ${width} ${treatment}: uses phone-hero-overlay`);
      assert.deepEqual(overlay.props.stops, PHONE_HERO_OVERLAY);
      assert.equal(PHONE_HERO_OVERLAY.at(-1)!.alpha, 0, 'overlay returns to exact alpha 0 at bottom edge');
      assert.equal(scrims.some(node => node.props?.id === 'art-bottom'), false, 'no solid-ink bottom scrim');
      assert.equal(scrims.some(node => node.props?.id === 'phone-overlay'), false, 'no legacy 0.96 solid-ink bottom overlay');
    }
  }
});

test('UX-20: wash-only pages across iPhone, iPad, and TV dissolve by alpha with no solid-ink bottom scrim', async () => {
  const cases = [
    {width: 820, isTV: false, treatment: 'page'},
    {width: 1180, isTV: false, treatment: 'page'},
    {width: 820, isTV: false, treatment: 'title'},
    {width: 1180, isTV: false, treatment: 'title'},
    {width: 1180, isTV: false, treatment: 'hero'},
    {width: 390, isTV: false, treatment: 'phone'},
    {width: 1920, isTV: true, treatment: 'artist'},
    {width: 1920, isTV: true, treatment: 'person'},
    {width: 1920, isTV: true, treatment: 'library'},
    {width: 1920, isTV: true, treatment: 'hero'},
  ] as const;
  for (const c of cases) {
    const {all, scrims, HERO_FADE} = await renderAmbient({...c, foreground: false});
    const masks = all.filter(node => node.type === 'ArtworkAlphaMask');
    assert.equal(masks.length, 1, `${c.width} ${c.treatment}: wash fades out by alpha`);
    assert.equal(masks[0]!.props.leftOpaqueAt, 0);
    assert.equal(masks[0]!.props.bottomOpaqueAt, HERO_FADE.washBottomOpaqueAt);
    assert.equal(scrims.some(node => node.props?.id === 'art-bottom' || node.props?.id === 'person-shade'), false,
      `${c.width} ${c.treatment}: no solid-ink bottom scrim`);
  }
});

test('UX-20: TV FocusPreviewHero stays transparent over Layer StandardBackdrop with no opaque ink cover box', async () => {
  let tree: any;
  const {FocusPreviewHero} = await screenModule(new URL('../src-next/kit/layout/FocusPreviewHero.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {View: 'View'},
    '@portico/design': {heroSpec: {homeHeight: {tv: 1080}, tvHome: {previewCopyTop: 110}}},
    './Hero': {HeroSurface: 'HeroSurface'},
    './PreviewDebounce': {usePreviewDebounce: (entry: any) => entry, useFocusPreviewDebounce: (entry: any) => entry},
  });
  const host = createFabricHookHost(() => {
    tree = FocusPreviewHero({
      focusedEntry: {id: 'title-1', title: 'Dune'},
      renderArtwork: () => null,
      renderHint: () => null,
      height: 900,
    });
  });
  await host.mount();
  await act(() => {});
  const all = nodes(tree);
  assert.equal(all.some(node => flat(node.props?.style).backgroundColor !== undefined), false,
    'FocusPreviewHero never paints an opaque ink cover that leaves a seam at y = 900 over StandardBackdrop');
  const surface = all.find(node => node.type === 'HeroSurface');
  assert.ok(surface);
  await host.unmount();
});
