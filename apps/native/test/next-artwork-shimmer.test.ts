// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
import React, {type ReactElement, type ReactNode} from 'react';
import {transformSync} from 'rolldown/utils';
import {createTheme} from '../src-next/kit/theme.ts';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';

type TimingRecord = {toValue: number; duration: number; useNativeDriver?: boolean; finish: () => void};

const state = {
  theme: createTheme({isTV: true, width: 1920}),
  lite: false,
  slot: {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}},
  timings: [] as TimingRecord[],
  loopsStarted: 0,
  loopsStopped: 0,
};
Object.assign(globalThis, {__porticoArtworkShimmerTest: state});

const data = (value: string) => `data:text/javascript,${encodeURIComponent(value)}`;
const rnStub = new URL('./react-native-stub.mjs', import.meta.url).href;
const native = data(`export * from ${JSON.stringify(rnStub)};
  export const View='View',Text='Text',Image='Image';
  export const PixelRatio={get:()=>1};
  const flatten=s=>Array.isArray(s)?Object.assign({},...s.map(flatten)):s??{};
  export const StyleSheet={create:s=>s,flatten,absoluteFill:{position:'absolute',inset:0},absoluteFillObject:{position:'absolute',inset:0}};
  class Value {
    constructor(value){this.value=value;}
    setValue(value){this.value=value;}
    stopAnimation(){}
    interpolate(cfg){return {__interpolated:cfg};}
  }
  export const Easing={linear:v=>v,ease:v=>v,inOut:fn=>fn};
  export const Animated={
    View:'AnimatedView',
    Value,
    timing:(_,config)=>{
      let cb;
      const rec={toValue:config.toValue,duration:config.duration,useNativeDriver:config.useNativeDriver,finish(){cb?.({finished:true});}};
      globalThis.__porticoArtworkShimmerTest.timings.push(rec);
      return {start(done){cb=done;},stop(){}};
    },
    delay:()=>({start(){},stop(){}}),
    sequence:list=>({start(done){list.forEach(item=>item.start?.());done?.({finished:true});},stop(){}}),
    loop:anim=>({
      start(){globalThis.__porticoArtworkShimmerTest.loopsStarted++;anim.start?.();},
      stop(){globalThis.__porticoArtworkShimmerTest.loopsStopped++;anim.stop?.();},
    }),
  };`);
const themeMod = data(`export const useTheme=()=>globalThis.__porticoArtworkShimmerTest.theme;`);
const motionMod = data(`export const useReducedMotion=()=>globalThis.__porticoArtworkShimmerTest.theme.reduceMotion;export const useLiteEffects=()=>globalThis.__porticoArtworkShimmerTest.lite;`);
const pipelineMod = data(`export const useArtworkPlacement=()=>null,useArtworkSlot=()=>globalThis.__porticoArtworkShimmerTest.slot,sizedUri=uri=>uri;`);
const svgMod = data(`export default 'Svg';export const Defs='Defs',LinearGradient='LinearGradient',Rect='Rect',Stop='Stop';`);

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react-native') return {url: native, shortCircuit: true};
    if (specifier === 'react-native-svg') return {url: svgMod, shortCircuit: true};
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const pathname = new URL(specifier, context.parentURL).pathname;
      if (/\/kit\/theme(?:\.ts)?$/.test(pathname)) return {url: themeMod, shortCircuit: true};
      if (/\/kit\/useMotion(?:\.ts)?$/.test(pathname)) return {url: motionMod, shortCircuit: true};
      if (/\/platform\/ArtworkPipeline(?:\.ts)?$/.test(pathname)) return {url: pipelineMod, shortCircuit: true};
    }
    try {return next(specifier, context);} catch (error) {
      if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes((error as NodeJS.ErrnoException).code ?? '') || !specifier.startsWith('.')) throw error;
      for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        try {return next(specifier + suffix, context);} catch (retry) {if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes((retry as NodeJS.ErrnoException).code ?? '')) throw retry;}
      }
      throw error;
    }
  },
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const file = fileURLToPath(url), result = transformSync(file, readFileSync(file, 'utf8'), {lang: 'tsx', jsx: {runtime: 'automatic'}, target: 'es2022'});
    if (result.errors.length) throw new AggregateError(result.errors);
    return {format: 'module', source: result.code, shortCircuit: true};
  },
});

const {Artwork, ArtworkShimmer} = await import('../src-next/kit/artwork/Artwork.tsx');

type Element = ReactElement<Record<string, any>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!React.isValidElement<Record<string, any>>(node)) return [];
  return [node, ...nodes(node.props.children)];
}

async function mount(component: any, initial: any) {
  let props = initial, tree: ReactNode;
  const host = createFabricHookHost(() => {
    tree = component(props);
  });
  await host.mount();
  return {host, get tree() {return tree;}, async update(next: any) {props = next; await host.rerender();}};
}

const source = {uri: 'https://server.test/v1/images/poster-1', cacheKey: 'poster-1'};
const fallbackNode = React.createElement('GeneratedPosterStub', {testID: 'fallback-poster'});

test('RN Artwork with pending imageUrl renders loading shimmer and NEVER fallback, then fades in and clears shimmer on load', async () => {
  state.theme = createTheme({isTV: true, width: 1920, reduceMotion: false});
  state.lite = false;
  state.timings = [];
  state.slot = {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}};

  const outer = await mount(Artwork, {source, width: 214, height: 321, fallback: fallbackNode, testID: 'card-art'});
  try {
    assert.equal(nodes(outer.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, 'outer Artwork must not render fallback while source exists');
    const scheduled = nodes(outer.tree).find(n => typeof n.type === 'function')!;
    const inner = await mount(scheduled.type, scheduled.props);
    try {
      assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, 'loading state never renders fallback artwork');
      const shimmer = nodes(inner.tree).find(n => n.type === ArtworkShimmer);
      assert.ok(shimmer, 'loading state renders ArtworkShimmer');
      assert.equal(shimmer.props.animate, true, 'shimmer animates on full-effects tier');
      assert.equal(shimmer.props.testID, 'card-art-shimmer');

      // Load completes -> shimmer stops animating, image fades in with native driver, then shimmer unmounts on settle.
      const picture = nodes(inner.tree).find(n => (n.type as {name?: string})?.name === 'Picture')!;
      picture.props.onLoad({nativeEvent: {source: {width: 428, height: 642}}});
      await inner.host.flush();
      assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, 'ready state never renders fallback');
      const fadingShimmer = nodes(inner.tree).find(n => n.type === ArtworkShimmer);
      assert.ok(fadingShimmer, 'static backing stays behind the 180 ms fade-in');
      assert.equal(fadingShimmer.props.animate, false, 'shimmer stops animating immediately once image is ready');
      assert.equal(state.timings.length, 1);
      assert.equal(state.timings[0]!.useNativeDriver, true);
      assert.equal(state.timings[0]!.toValue, 1);
      assert.ok(state.timings[0]!.duration >= 150 && state.timings[0]!.duration <= 240);

      state.timings[0]!.finish();
      await inner.host.flush();
      assert.equal(nodes(inner.tree).find(n => n.type === ArtworkShimmer), undefined, 'shimmer unmounts cleanly after fade completes');
    } finally {await inner.host.unmount();}
  } finally {await outer.host.unmount();}
});

test('RN Artwork shows fallback ONLY when source is missing or terminal load error occurs', async () => {
  state.theme = createTheme({isTV: false, width: 390});
  state.lite = false;
  state.slot = {active: false, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}};

  // Missing imageUrl -> renders fallback immediately, never shimmer.
  const missing = await mount(Artwork, {source: undefined, width: 200, height: 300, fallback: fallbackNode});
  try {
    assert.ok(nodes(missing.tree).find(n => n.type === 'GeneratedPosterStub'), 'missing source shows fallback artwork');
    assert.equal(nodes(missing.tree).find(n => n.props?.testID === 'artwork-shimmer' || n.type === ArtworkShimmer), undefined, 'missing source shows no shimmer');
  } finally {await missing.host.unmount();}

  // Terminal load error (slot.gaveUp = true) -> unmounts shimmer and shows fallback.
  const erroredOuter = await mount(Artwork, {source, width: 200, height: 300, fallback: fallbackNode});
  try {
    const scheduled = nodes(erroredOuter.tree).find(n => typeof n.type === 'function')!;
    const inner = await mount(scheduled.type, scheduled.props);
    try {
      assert.ok(nodes(inner.tree).find(n => n.type === ArtworkShimmer), 'queued source starts in shimmer state');
      assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined);
      state.slot = {...state.slot, gaveUp: true};
      await inner.host.rerender();
      assert.equal(nodes(inner.tree).find(n => n.type === ArtworkShimmer), undefined, 'errored image clears shimmer');
      assert.ok(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), 'errored image reveals fallback artwork');
    } finally {await inner.host.unmount();}
  } finally {await erroredOuter.host.unmount();}
});

test('RN Artwork skips shimmer flash on cached image and respects reduced-motion, lite tier, hidden, and shimmer opt-out', async () => {
  // Cached image: no shimmer, no fallback.
  state.theme = createTheme({isTV: true, width: 1920, reduceMotion: false});
  state.lite = false;
  state.slot = {active: true, recovering: false, gaveUp: false, cached: true, attempt: 0, loaded() {}, failed() {}};
  const cachedOuter = await mount(Artwork, {source, width: 200, height: 300, fallback: fallbackNode});
  try {
    const scheduled = nodes(cachedOuter.tree).find(n => typeof n.type === 'function')!;
    const inner = await mount(scheduled.type, scheduled.props);
    try {
      assert.equal(nodes(inner.tree).find(n => n.type === ArtworkShimmer), undefined, 'cached image avoids shimmer flash');
      assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, 'cached image never renders fallback');
    } finally {await inner.host.unmount();}
  } finally {await cachedOuter.host.unmount();}

  // Reduced motion and lite hardware tier render static shimmer surface with animate=false.
  state.slot = {active: true, recovering: false, gaveUp: false, cached: false, attempt: 0, loaded() {}, failed() {}};
  for (const [label, reduceMotion, lite] of [['reduced-motion', true, false], ['lite-tier', false, true]] as const) {
    state.theme = createTheme({isTV: true, width: 1920, reduceMotion});
    state.lite = lite;
    const outer = await mount(Artwork, {source, width: 200, height: 300, fallback: fallbackNode});
    try {
      const scheduled = nodes(outer.tree).find(n => typeof n.type === 'function')!;
      const inner = await mount(scheduled.type, scheduled.props);
      try {
        const shimmer = nodes(inner.tree).find(n => n.type === ArtworkShimmer);
        assert.ok(shimmer, `${label} renders static skeleton surface`);
        assert.equal(shimmer.props.animate, false, `${label} disables shimmer animation`);
        assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, `${label} never shows fallback while loading`);
      } finally {await inner.host.unmount();}
    } finally {await outer.host.unmount();}
  }

  // ArtworkShimmer itself: starts native-driver loop only when animate=true and stops cleanly on unmount.
  state.theme = createTheme({isTV: true, width: 1920, reduceMotion: false});
  state.lite = false;
  state.loopsStarted = 0; state.loopsStopped = 0;
  const staticShimmer = await mount(ArtworkShimmer, {width: 200, animate: false, testID: 'static-shimmer'});
  try {
    assert.equal(state.loopsStarted, 0);
    assert.equal(nodes(staticShimmer.tree).find(n => n.type === 'AnimatedView'), undefined, 'static shimmer mounts no Animated.View');
  } finally {await staticShimmer.host.unmount();}

  const animatedShimmer = await mount(ArtworkShimmer, {width: 200, animate: true, testID: 'live-shimmer'});
  try {
    assert.equal(state.loopsStarted, 1, 'animated shimmer starts native-driver loop');
    assert.ok(nodes(animatedShimmer.tree).find(n => n.type === 'AnimatedView'), 'animated shimmer mounts GPU-composited Animated.View');
  } finally {await animatedShimmer.host.unmount();}
  assert.equal(state.loopsStopped, 1, 'animated shimmer stops loop on unmount');

  // Off-screen (visible=false) with a source renders static backing and never fallback.
  const hidden = await mount(Artwork, {source, width: 200, height: 300, visible: false, fallback: fallbackNode});
  try {
    assert.equal(nodes(hidden.tree).find(n => n.type === 'GeneratedPosterStub'), undefined, 'hidden card with source never flashes fallback');
    assert.ok(nodes(hidden.tree).find(n => n.props?.testID === 'artwork-shimmer'), 'hidden card renders static skeleton backing');
  } finally {await hidden.host.unmount();}

  // shimmer=false opt-out (ambient washes / channel marks) renders neither shimmer nor fallback while loading.
  const optOutOuter = await mount(Artwork, {source, width: 200, height: 300, shimmer: false, fallback: fallbackNode});
  try {
    const scheduled = nodes(optOutOuter.tree).find(n => typeof n.type === 'function')!;
    const inner = await mount(scheduled.type, scheduled.props);
    try {
      assert.equal(nodes(inner.tree).find(n => n.type === ArtworkShimmer), undefined);
      assert.equal(nodes(inner.tree).find(n => n.type === 'GeneratedPosterStub'), undefined);
    } finally {await inner.host.unmount();}
  } finally {await optOutOuter.host.unmount();}
});
