import {nativeSlotOwnerKey, projectNativeSlots} from '../src-next/kit/focus/windowed-slots.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTheme} from '../src-next/kit/theme.ts';
import * as layoutModel from '../src-next/kit/layout/model.ts';
import {itemSelection} from '../src-next/kit/layout/types.ts';
import {createWindowedCollection} from '../../../packages/client-core/src/collections/windowed.ts';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

// Exercises the unchanged component's native-event and ref boundary with a
// controlled native anchor. This is source evidence, not native scroll proof.
test('the grid reports actual offsets within one row and restores that exact measured offset through its anchor', async () => {
  const host = hooks(), offset = {value: 0}, moved: {offset: number; immediate: boolean}[] = [], measured: number[] = [], geometries: number[][] = [];
  const anchor = {offset, scrollRef: {current: null}, move: (value: number, immediate: boolean) => moved.push({offset: value, immediate}), anchor() {}, stop() {}};
  const react = {...host.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
  const collection = createWindowedCollection({fetchPage: async () => ({items: ['actual-item'], total: 1}), pageSize: 40, maxResidentPages: 4, keyOf: (value: string) => value});
  collection.ensureRange(0, 0); await new Promise<void>(resolve => setImmediate(resolve));
  const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
    react: {...react, default: react}, 'react-native': {View: 'View'},
    'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
    '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})}, './FocusAnchor': {useFocusAnchor: () => anchor},
    './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
  });
  const ref: {current: {scrollToOffset: (value: number) => void} | null} = {current: null};
  const selections: unknown[] = [];
  try {
    const tree = host.render(() => WindowedGrid({collection, getKey: String, renderItem: (_item: string, context: {selection?: unknown}) => {selections.push(context.selection); return null;}, renderPlaceholder: () => null,
      itemWidth: 200, itemHeight: 360, onScrollOffset: (value: number) => measured.push(value), onGeometry: (columns: number, stride: number) => geometries.push([columns, stride])}, ref));
    assert.deepEqual([...geometries], [], 'unmeasured geometry is never published');
    assert.deepEqual(selections, [undefined], 'a real item renders without a fabricated selection port');
    tree.props.onLayout({nativeEvent: {layout: {width: 1000, height: 700}}});
    host.render(() => WindowedGrid({collection, getKey: String, renderItem: () => null, renderPlaceholder: () => null, itemWidth: 200, itemHeight: 360,
      onGeometry: (columns: number, stride: number) => geometries.push([columns, stride])}, ref));
    assert.deepEqual(geometries, [[3, 396]], 'actual renderer columns/stride are reported without touching the anchor');
    tree.props.onScroll({contentOffset: {x: 0, y: 73.25}});
    tree.props.onScroll({contentOffset: {x: 0, y: 77.75}});
    assert.deepEqual(measured, [73.25], 'intra-row micro-scroll ticks do not spam onScrollOffset');
    assert.equal(offset.value, 77.75);
    tree.props.onScroll({contentOffset: {x: 0, y: 450}});
    assert.deepEqual(measured, [73.25, 450], 'crossing a row boundary reports the new offset');
    tree.props.onScrollEndDrag({nativeEvent: {contentOffset: {x: 0, y: 477.75}}});
    tree.props.onMomentumScrollEnd({nativeEvent: {contentOffset: {x: 0, y: 481.5}}});
    assert.deepEqual(measured, [73.25, 450, 477.75, 481.5], 'scroll settlement reports exact sub-row pixel offsets');
    assert.equal(offset.value, 481.5);
    ref.current!.scrollToOffset(measured.at(-1)!);
    assert.deepEqual(moved, [{offset: 481.5, immediate: true}]);
    ref.current!.scrollToOffset(Number.NaN);
    assert.equal(moved.length, 1, 'an invalid offset never reaches the native anchor');
  } finally {collection.dispose();}
});

test('a restored grid holds its place while the page settles, and lets go once focus moves to a row that place does not show', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const g = globalThis as any, priorRaf = g.requestAnimationFrame, priorCancel = g.cancelAnimationFrame;
  g.requestAnimationFrame = (run: () => void) => setTimeout(run, 16); g.cancelAnimationFrame = (id: any) => clearTimeout(id);
  const collection = createWindowedCollection({fetchPage: async ({start, limit}: any = {start: 0, limit: 100}) => ({items: Array.from({length: limit ?? 100}, (_, i) => `item-${(start ?? 0) + i}`), total: 100}), pageSize: 100, maxResidentPages: 4, keyOf: (value: string) => value});
  try {
    collection.ensureRange(0, 99); for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
    for (const leaves of [false, true]) {
      const host = hooks(), offset = {value: 0}, moved: number[] = [];
      const anchor = {offset, scrollRef: {current: null}, move: (value: number) => {moved.push(value);}, anchor() {}, stop() {}};
      const react = {...host.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
      const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
        react: {...react, default: react}, 'react-native': {View: 'View'},
        'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
        '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})}, './FocusAnchor': {useFocusAnchor: () => anchor},
        './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
      });
      const ref: {current: any} = {current: null}, focus = new Map<number, () => void>();
      const render = () => host.render(() => WindowedGrid({collection, getKey: String, itemWidth: 200, itemHeight: 360, renderPlaceholder: () => null,
        renderItem: (_item: string, context: any) => {focus.set(context.index, context.onFocus); return null;}}, ref));
      render().props.onLayout({nativeEvent: {layout: {width: 1000, height: 700}}});
      render();
      ref.current.scrollToOffset(4320, {restore: true}); render();
      assert.equal(moved.at(-1), 4320, 'the saved place is put back');
      const shown = Math.ceil(4320 / 396) * 3, below = shown + 6;
      focus.get(shown)!();
      moved.length = 0;
      if (leaves) focus.get(below)!();
      for (let at = 0; at < 1000; at += 20) t.mock.timers.tick(20);
      if (leaves) assert.deepEqual(moved, [], 'the grid is not pulled back from under the focused card');
      else assert.ok(moved.length > 0 && moved.every(value => value === 4320), 'focus on a card it shows keeps the restore');
    }
  } finally {collection.dispose(); g.requestAnimationFrame = priorRaf; g.cancelAnimationFrame = priorCancel;}
});

test('unfolding keeps the title at the top of a scrolled grid through every change the window sends, and puts it back after a clamped scroll', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const g = globalThis as any, priorRaf = g.requestAnimationFrame, priorCancel = g.cancelAnimationFrame;
  g.requestAnimationFrame = (run: () => void) => setTimeout(run, 16); g.cancelAnimationFrame = (id: any) => clearTimeout(id);
  const collection = createWindowedCollection({fetchPage: async ({start, limit}: any = {start: 0, limit: 100}) => ({items: Array.from({length: limit ?? 100}, (_, i) => `item-${(start ?? 0) + i}`), total: 100}), pageSize: 100, maxResidentPages: 4, keyOf: (value: string) => value});
  try {
    collection.ensureRange(0, 99); for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
    const host = hooks(), offset = {value: 0}, moved: number[] = [];
    const anchor = {offset, scrollRef: {current: null}, move: (value: number) => {moved.push(value);}, anchor() {}, stop() {}};
    const react = {...host.react, useLayoutEffect: (run: () => void) => run(), forwardRef: (render: unknown) => render, useImperativeHandle: (ref: {current: unknown}, create: () => unknown) => {ref.current = create();}};
    const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
      react: {...react, default: react}, 'react-native': {View: 'View'},
      'react-native-reanimated': {default: {ScrollView: 'ScrollView'}, runOnJS: (run: unknown) => run, useAnimatedScrollHandler: (handler: unknown) => handler, useSharedValue: (value: unknown) => ({value})},
      '../theme': {useTheme: () => createTheme({isTV: false, width: 390})}, './FocusAnchor': {useFocusAnchor: () => anchor},
      './model': layoutModel, './types': {itemSelection}, '../focus/windowed-slots': {nativeSlotOwnerKey, projectNativeSlots},
    });
    const ref: {current: any} = {current: null}, shapes: [number, number][] = [];
    let itemWidth = 100, itemHeight = 200;
    const render = () => host.render(() => WindowedGrid({collection, getKey: String, itemWidth, itemHeight, renderPlaceholder: () => null, renderItem: () => null,
      onGeometry: (columns: number, stride: number) => shapes.push([columns, stride])}, ref));
    const layout = (width: number) => {render().props.onLayout({nativeEvent: {layout: {width, height: 700}}}); render();};
    layout(390);
    const [columns, stride] = shapes.at(-1)!, row = 8, first = row * columns;
    render().props.onScroll({contentOffset: {x: 0, y: row * stride}}); render(); moved.length = 0;
    // The cards grow first, then the window: two shapes, one place.
    itemWidth = 130; itemHeight = 250; render(); render();
    layout(850);
    const [wideColumns, wideStride] = shapes.at(-1)!;
    assert.notEqual(wideColumns, columns, 'the fixture really changes the columns');
    const target = Math.floor(first / wideColumns) * wideStride;
    assert.ok(Math.abs(moved.at(-1)! - target) < wideStride, `item ${first} is in the top row: ${moved.at(-1)} for ${target}`);
    const settled = moved.at(-1)!;
    // Android clamps the scroll to the content it still has; that position is not the person's own.
    render().props.onScroll({contentOffset: {x: 0, y: settled - 300}}); moved.length = 0;
    for (let at = 0; at < 200; at += 20) t.mock.timers.tick(20);
    assert.ok(moved.length > 0 && moved.every(value => value === settled), 'asked for again once the new rows are laid out');
    // A fold redraws the app over a second or two, and the platform can put the scroll back at any point in it.
    for (let at = 0; at < 1500; at += 20) t.mock.timers.tick(20);
    render().props.onScroll({contentOffset: {x: 0, y: 0}}); moved.length = 0;
    for (let at = 0; at < 600; at += 20) t.mock.timers.tick(20);
    assert.equal(moved.at(-1), settled, 'a late reset is put right too');
    // Folding and unfolding again and again keeps the same title, not the start of whichever row it was in.
    for (let at = 0; at < 4000; at += 20) t.mock.timers.tick(20);
    render().props.onScroll({contentOffset: {x: 0, y: settled}}); render();
    for (let fold = 0; fold < 4; fold++) {
      itemWidth = 100; itemHeight = 200; render(); layout(390);
      for (let at = 0; at < 4000; at += 20) t.mock.timers.tick(20);
      render().props.onScroll({contentOffset: {x: 0, y: moved.at(-1)!}}); render();
      assert.ok(Math.abs(moved.at(-1)! - row * stride) < stride, `fold ${fold}: item ${first} is still in the top row (${moved.at(-1)} for ${row * stride})`);
      itemWidth = 130; itemHeight = 250; render(); layout(850);
      for (let at = 0; at < 4000; at += 20) t.mock.timers.tick(20);
      render().props.onScroll({contentOffset: {x: 0, y: moved.at(-1)!}}); render();
      assert.equal(moved.at(-1), settled, `unfold ${fold}: the same place as the first time`);
    }
  } finally {collection.dispose(); g.requestAnimationFrame = priorRaf; g.cancelAnimationFrame = priorCancel;}
});
