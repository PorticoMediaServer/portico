// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import * as React from 'react';
import * as design from '@portico/design';
import {createFocusRegistry} from '../src-next/kit/focus/registry.ts';
import {NativeWatchPanelOptions} from '../src-next/screens/watch/panel-options.ts';
import {HttpLocalApi} from '../../../packages/client-core/src/index.ts';
import {parseOptions} from '../../../packages/client-core/src/playback-v1/types.ts';
import {playbackFence} from '../../../packages/player-core/src/index.ts';
import {enUS} from '../../../packages/i18n/src/index.ts';
import {getSettingsRowIndex, getSettingsSpec, settingsRowIndex, settingsSpec} from '../../../packages/client-core/src/presentation/settings-spec.ts';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme.ts';
import * as controlModel from '../src-next/kit/controls/control-model.ts';
import * as artworkModel from '../src-next/kit/artwork/model.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {fabricHost} from './helpers/fabric-host.mjs';

const GiB = 1024 ** 3;
const require_ = createRequire(import.meta.url);

function nodes(node: any): any[] {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (typeof node !== 'object') return [];
  return [node, ...nodes(node.children), ...nodes(node.props?.children)];
}

test('Wave A P0-1: motion-policy initializes lite synchronously from PorticoRuntime totalMemoryBytes', async () => {
  let capCalls = 0;
  const mod = await screenModule(
    new URL('../src-next/platform/motion-policy.ts', import.meta.url),
    {
      react: {default: {}},
      '@portico/design': design,
      'react-native': {
        Platform: {OS: 'android', isTV: true, constants: {Manufacturer: 'Amlogic'}},
        NativeModules: {
          PorticoRuntime: {getConstants: () => ({totalMemoryBytes: 2 * GiB})},
          PorticoCapabilities: {facts: async () => {capCalls++; return {};}},
        },
      },
    },
  );
  assert.equal(mod.getLiteEffects(), true, '2 GiB Android TV enables lite synchronously on frame 0');
  assert.equal(await mod.detectLiteEffects(), true);
  assert.equal(capCalls, 0, 'synchronous runtime memory fast path avoids async capability IPC');
});

test('Wave A P0-1: Focusable switches to LiteFocusable whenever motion.lite is true on Android TV', async () => {
  const react = {...React, default: React};
  let sharedValueCalls = 0;
  let animatedStyleCalls = 0;
  let lite = true;
  const theme = createTheme({isTV: true, width: 1920});
  const Pressable = React.forwardRef((props: any, ref: any) =>
    React.createElement('Pressable', {...props, ref}, typeof props.children === 'function' ? props.children({pressed: false}) : props.children));
  const reanimated = {
    default: {View: 'AnimatedView', createAnimatedComponent: (C: any) => C},
    useSharedValue: (v: unknown) => {sharedValueCalls++; return {value: v};},
    useAnimatedStyle: (fn: () => unknown) => {animatedStyleCalls++; return fn();},
    withTiming: (v: unknown) => v,
  };

  const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react,
    'react-native': {Platform: {OS: 'android', isTV: true}, Pressable, StyleSheet: {create: (s: any) => s, flatten: (s: any) => s}, View: 'View'},
    'react-native-reanimated': reanimated,
    '@portico/design': {fieldSpec: design.fieldSpec, focusSpec: design.focusSpec},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({lite, transforms: true, effects: {glow: false}, timing: () => ({duration: 120})})},
    './control-model': controlModel,
    './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({interactive: true})},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    '../focus': {useCovered: () => false, useFocusTarget: () => ({waiting: false, onFocus() {}, onBlur() {}}), useLayerCovered: () => false},
    '../dev-observation': {useNativeObservation: () => ({ref: undefined, recordFocus() {}, recordDeclaredStyle() {}})},
    './touch-focus': {focusFromTouch: () => false, noteTouch() {}},
  });

  const host = await fabricHost();
  try {
    await host.render(React.createElement(Focusable, {focusKind: 'row'}, 'English (SRT)'));
    assert.equal(sharedValueCalls, 0, 'Android TV motion.lite Focusable allocates zero Reanimated shared values');
    assert.equal(animatedStyleCalls, 0, 'Android TV motion.lite Focusable allocates zero Reanimated worklets');
    const pressable = nodes(host.root).find(n => n.type === 'Pressable')!;
    pressable.props.onFocus({});
    await host.settle();
    assert.equal(nodes(host.root).filter(n => n.type === 'AnimatedView').length, 0, 'lite Focusable renders plain Views instead of AnimatedViews');
  } finally {
    await host.unmount();
  }
});

test('Wave A P1-3: NativeWatchPanelOptions seeds from runtime options and retains cache across abortPending', async () => {
  const fence = playbackFence({
    kind: 'queue',
    playback: {scope: {serverId: 's', accountId: 'a', profileId: 'p', controllerId: 'c', controllerEpoch: 'e', commandLaneId: 'l', authority: 'local'}, run: 1},
    sessionId: 'session', itemId: 'item', sourceId: 'v2', entryId: 'entry', generation: 3,
  });
  const offers = parseOptions({
    itemId: 'item',
    versions: [{id: 'v2', audio: [{id: 'a1', default: true}], subtitles: [{id: 's1'}]}],
    qualities: [{mode: 'original'}],
  });
  let current: any = {retired: false, fence, dock: {local: {fence, expanded: true}}, options: offers};
  const listeners = new Set<() => void>();
  let httpCalls = 0;
  const api = new HttpLocalApi('https://portico.test', '', async () => {
    httpCalls++;
    return new Response(JSON.stringify(offers), {status: 200});
  });
  const panel = new NativeWatchPanelOptions(api, {
    getSnapshot: () => current,
    subscribe: listener => {listeners.add(listener); return () => {listeners.delete(listener);};},
  });
  try {
    assert.equal(panel.seed(fence, offers), true);
    assert.equal(panel.getSnapshot().phase, 'ready');
    assert.equal(httpCalls, 0, 'seeding from runtime source.options avoids redundant HTTP fetch');
    panel.abortPending();
    assert.equal(panel.getSnapshot().phase, 'ready', 'closing a panel preserves cached options for the active generation');
    current = {...current, fence: {...fence, generation: 4}};
    for (const listener of listeners) listener();
    assert.equal(panel.getSnapshot().phase, 'idle', 'generation transition clears stale cached options');
  } finally {
    panel.dispose();
  }
});

test('Wave A P1-4: getCachedNativeFacts deduplicates concurrent calls and invalidates on portico.capabilities event', async () => {
  let calls = 0;
  let version = '1.0.0';
  const eventHandlers = new Map<string, Set<() => void>>();
  class FakeEmitter {
    addListener(name: string, handler: () => void) {
      const set = eventHandlers.get(name) ?? new Set();
      set.add(handler);
      eventHandlers.set(name, set);
      return {remove: () => set.delete(handler)};
    }
  }
  const cacheMod = await screenModule(new URL('../src-next/platform/capabilities-cache.ts', import.meta.url), {
    react: {default: {}},
    'react-native': {
      NativeEventEmitter: FakeEmitter,
      NativeModules: {
        PorticoCapabilities: {
          addListener() {},
          removeListeners() {},
          facts: async () => {
            calls++;
            await Promise.resolve();
            return {appVersion: version};
          },
        },
      },
    },
  });

  const [a, b, c] = await Promise.all([
    cacheMod.getCachedNativeFacts(),
    cacheMod.getCachedNativeFacts(),
    cacheMod.getCachedNativeFacts(),
  ]);
  assert.equal(calls, 1, 'concurrent boot callers share one native facts IPC');
  assert.deepEqual(a, {appVersion: '1.0.0'});
  assert.strictEqual(a, b);
  assert.strictEqual(b, c);

  const cached = await cacheMod.getCachedNativeFacts();
  assert.equal(calls, 1, 'subsequent read hits JS cache');
  assert.strictEqual(cached, a);

  version = '1.0.1';
  for (const handler of eventHandlers.get('portico.capabilities') ?? []) handler();
  const afterEvent = await cacheMod.getCachedNativeFacts();
  assert.equal(calls, 2, 'portico.capabilities event invalidates cached facts');
  assert.deepEqual(afterEvent, {appVersion: '1.0.1'});

  version = '1.0.2';
  const refreshed = await cacheMod.getCachedNativeFacts({refresh: true});
  assert.equal(calls, 3, 'explicit refresh bypasses cache');
  assert.deepEqual(refreshed, {appVersion: '1.0.2'});
});

test('Wave A P0-5: bootstrap subscribes to portico.memoryWarning alongside AppState memoryWarning', async () => {
  const source = await readFile(new URL('../src-next/shell/bootstrap.ts', import.meta.url), 'utf8');
  assert.match(source, /DeviceEventEmitter\.addListener\('portico\.memoryWarning'/);
  assert.match(source, /AppState\.addEventListener\('memoryWarning'/);
});

test('Wave B P0-2: FocusRegistry coalesces batched attach/detach bursts into one microtask emit with immediate synchronous reads', async () => {
  const registry = createFocusRegistry();
  const unmountRegion = registry.mountRegion('watch-panel', {});
  registry.configure({id: 'watch-panel', orientation: 'vertical'});
  let globalEmits = 0;
  let regionEmits = 0;
  registry.subscribe(() => {globalEmits++;});
  registry.subscribeRegion('watch-panel', () => {regionEmits++;});

  const hosts = Array.from({length: 36}, (_, index) => ({id: `track-${index}`, host: {requestTVFocus() {}}}));
  const revBefore = registry.getSnapshot();
  for (const item of hosts) {
    registry.attach({regionId: 'watch-panel', childId: item.id}, item.host, item, undefined, undefined, {batch: true});
  }
  assert.equal(globalEmits, 0, 'batched attaches defer listener fanout to microtask');
  assert.equal(regionEmits, 0);
  assert.ok(registry.getSnapshot() > revBefore, 'revision advances synchronously for edge-state caches');
  assert.strictEqual(registry.child({regionId: 'watch-panel', childId: 'track-35'}), hosts[35]!.host, 'synchronous child() read is immediately accurate');
  assert.equal(registry.order('watch-panel').length, 36, 'synchronous order() read sees all 36 children immediately');

  await Promise.resolve();
  assert.equal(globalEmits, 1, '36 batched attaches coalesce into 1 notification');
  assert.equal(regionEmits, 1);

  for (const item of hosts) {
    registry.attach({regionId: 'watch-panel', childId: item.id}, null, item, undefined, undefined, {batch: true});
  }
  await Promise.resolve();
  assert.equal(globalEmits, 2, '36 batched detaches coalesce into 1 notification');
  assert.equal(regionEmits, 2);
  unmountRegion();
});

test('Wave C P1-5: Artwork and ArtworkShimmer allocate zero Animated.Value instances on lite or reduced motion', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920});
  let animatedValueAllocations = 0;
  let lite = true;
  let reduced = false;
  const {Artwork, ArtworkShimmer} = await screenModule(new URL('../src-next/kit/artwork/Artwork.tsx', import.meta.url), {
    react,
    'react-native': {
      Animated: {
        Value: class {
          constructor(public v: number) {animatedValueAllocations++;}
          stopAnimation() {}
          setValue(v: number) {this.v = v;}
          interpolate() {return 0;}
        },
        View: 'AnimatedView',
        timing: () => ({start: (cb?: any) => cb?.({finished: true})}),
        loop: (anim: any) => anim,
        sequence: (arr: any[]) => arr[0],
        delay: () => ({start() {}}),
      },
      Image: 'Image',
      PixelRatio: {get: () => 2},
      StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}, create: (s: any) => s},
      View: 'View',
    },
    '../../platform/ArtworkPipeline': {
      sizedUri: (uri: string) => uri,
      useArtworkPlacement: () => null,
      useArtworkSlot: () => ({cached: false, recovering: false, active: true, attempt: 0, gaveUp: false, loaded() {}, failed() {}}),
    },
    '../../platform/artwork-arrival': {artworkArrivalScreen: () => ({register: () => ({ready: (fn: () => void) => fn(), move() {}, retire() {}})})},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useLiteEffects: () => lite, useReducedMotion: () => reduced},
    '../../../../../packages/client-core/src/artwork/index': {artworkDescriptor: () => undefined},
    './model': artworkModel,
    './Picture': {Picture: 'Picture'},
  });

  const source = {uri: 'https://example.test/art/lite', cacheKey: 'lite-1'};
  for (const [label, isLite, isReduced] of [['lite', true, false], ['reduced', false, true]] as const) {
    lite = isLite;
    reduced = isReduced;
    animatedValueAllocations = 0;
    let outerTree: any;
    const outerHost = createFabricHookHost(() => {
      outerTree = Artwork({source, width: 200, height: 300});
      return outerTree;
    });
    await act(() => outerHost.mount());
    try {
      const scheduled = nodes(outerTree).find(n => typeof n.type === 'function')!;
      let innerTree: any;
      const innerHost = createFabricHookHost(() => {
        innerTree = scheduled.type(scheduled.props);
        return innerTree;
      });
      await act(() => innerHost.mount());
      try {
        assert.equal(animatedValueAllocations, 0, `${label} ScheduledImage allocates zero Animated.Value instances`);
        assert.equal(nodes(innerTree).filter(n => n.type === 'AnimatedView').length, 0, `${label} ScheduledImage renders plain View instead of Animated.View`);
      } finally {
        await act(() => innerHost.unmount());
      }
    } finally {
      await act(() => outerHost.unmount());
    }
  }

  animatedValueAllocations = 0;
  let shimmerTree: any;
  const shimmerHost = createFabricHookHost(() => {
    shimmerTree = ArtworkShimmer({width: 200, animate: false});
    return shimmerTree;
  });
  await act(() => shimmerHost.mount());
  try {
    assert.equal(animatedValueAllocations, 0, 'static ArtworkShimmer allocates zero Animated.Value instances');
  } finally {
    await act(() => shimmerHost.unmount());
  }
});

test('Wave C P0-3, P1-2, P2-5: Metro inlineRequires, lazy i18n/settings-spec proxies, single KeplerRailScrim, and lite grid overscan', async () => {
  const nativeMetro = require_('../metro.config.js');
  const transformOpts = await nativeMetro.transformer.getTransformOptions();
  assert.equal(transformOpts.transform.inlineRequires, true, 'apps/native metro.config.js enables inlineRequires');

  // Lazy i18n proxy serves core, settings-spec, and web keys accurately.
  assert.equal(typeof enUS['action.cancel'], 'string');
  assert.equal(typeof enUS['next.settingsSpec.account.reading.title'], 'string');
  assert.equal(typeof enUS['web.search.title'], 'string');
  assert.equal('next.settingsSpec.account.reading.title' in enUS, true);
  assert.ok(Object.keys(enUS).length > 5000);

  // Lazy settings-spec proxies expose full array and index semantics.
  assert.equal(Array.isArray(settingsSpec), true);
  assert.ok(settingsSpec.length > 0);
  assert.strictEqual(settingsSpec.find(s => s.id === 'quality')?.id, 'quality');
  assert.strictEqual(getSettingsSpec().length, settingsSpec.length);
  assert.ok(settingsRowIndex.size > 0);
  assert.strictEqual(getSettingsRowIndex().size, settingsRowIndex.size);

  // TVShell mounts a single KeplerRailScrim keyed to railExpanded instead of two simultaneous SVG layers.
  const tvShellSrc = await readFile(new URL('../src-next/shell/TVShell.tsx', import.meta.url), 'utf8');
  assert.equal((tvShellSrc.match(/<KeplerRailScrim\b/g) ?? []).length, 1, 'TVShell mounts only one active KeplerRailScrim');
  assert.match(tvShellSrc, /<KeplerRailScrim ink=\{theme\.colors\.ink\} open=\{railExpanded\}\/>/);

  // WindowedGrid defaults overscanRows to 1 on motion.lite.
  const gridSrc = await readFile(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), 'utf8');
  assert.match(gridSrc, /overscanRows \?\? \(lite \? 1 : 2\)/);
});
