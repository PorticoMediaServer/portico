import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  getCachedFocusedTag,
  invalidateFocusedTagCache,
  resetFocusableTagTracking,
} from '../src/shims/focus.tsx';

const require_ = createRequire(import.meta.url);
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
(globalThis as {require?: unknown}).require = createRequire(new URL('../src/shims/motion.ts', import.meta.url));
const {rest} = await import('../src/shims/snap.tsx');

test('Wave C P0-3: Vega metro.config.js enables inlineRequires and wires svg-lite', async () => {
  const config = require_(path.join(app, 'metro.config.js'));
  const transformOpts = await config.transformer.getTransformOptions();
  assert.equal(transformOpts.transform.inlineRequires, true, 'Vega metro.config.js enables inlineRequires');

  const resolveRequest = config.resolver.resolveRequest;
  const origin = path.resolve(app, '../native/src-next/kit/Icon.tsx');
  const svgLiteExpected = path.resolve(app, '../native/metro/svg-lite.js');
  const svgCssExpected = path.resolve(app, '../native/metro/svg-css-stub.js');
  const context = {
    originModulePath: origin,
    resolveRequest: (_inner: unknown, requested: string) => ({type: 'sourceFile', filePath: requested}),
  };
  assert.deepEqual(resolveRequest(context, 'react-native-svg', 'kepler'), {type: 'sourceFile', filePath: svgLiteExpected});
  assert.deepEqual(resolveRequest(context, 'react-native-svg/css', 'kepler'), {type: 'sourceFile', filePath: svgCssExpected});
  const elementsContext = {
    originModulePath: svgLiteExpected,
    resolveRequest: (_inner: unknown, requested: string) => ({type: 'sourceFile', filePath: requested}),
  };
  assert.deepEqual(
    resolveRequest(elementsContext, 'react-native-svg/src/elements', 'kepler'),
    {type: 'sourceFile', filePath: '@amazon-devices/react-native-svg/src/elements'},
  );
});

test('Wave C P1-1: getCachedFocusedTag hoists FocusManager.getFocused() to one call per microtask wave', async () => {
  resetFocusableTagTracking();
  let calls = 0;
  let current = 42;
  const manager = {
    getFocused: () => {
      calls++;
      return current;
    },
  };
  try {
    assert.equal(getCachedFocusedTag(manager), 42);
    assert.equal(getCachedFocusedTag(manager), 42);
    assert.equal(getCachedFocusedTag(manager), 42);
    assert.equal(calls, 1, 'multiple wave reads within the same microtask share one getFocused() call');

    current = 99;
    invalidateFocusedTagCache();
    assert.equal(getCachedFocusedTag(manager), 99);
    assert.equal(calls, 2, 'invalidation immediately observes new focus');

    current = 105;
    await Promise.resolve();
    assert.equal(getCachedFocusedTag(manager), 105);
    assert.equal(calls, 3, 'cache resets automatically on the next microtask');
  } finally {
    resetFocusableTagTracking();
  }
});

test('Wave C P2-1: Vega snap rest() scrolls synchronously when deterministic slot origin is provided', () => {
  let measureCalls = 0;
  const scrolled: number[] = [];
  const scroller = {
    parent: null,
    horizontal: true,
    padding: 48,
    viewport: 1920,
    content: 4000,
    seq: 0,
    inner: () => ({}),
    scrollTo: (offset: number) => {scrolled.push(offset);},
  };
  const mark = {
    parent: null,
    scroller,
    node: {
      current: {
        measureLayout: () => {measureCalls++;},
      },
    },
    align: 'start' as const,
    origin: 648,
    extent: 280,
  };
  rest(scroller, mark);
  assert.equal(measureCalls, 0, 'deterministic origin avoids async measureLayout bridge round-trip');
  assert.deepEqual(scrolled, [600]);
});
