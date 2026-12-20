import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {compileFunction} from 'node:vm';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {
  createSettledFocusRecovery,
  focusHostWithRetry,
  noteFocusableTagCommitted,
  noteFocusableTagLive,
  noteFocusableTagRearmed,
  resetFocusRecoveryState,
  SETTLED_RECOVERY_FIRST_DELAY_MS,
  SETTLED_RECOVERY_SECOND_DELAY_MS,
  type KeplerFocusManagerLike,
} from '../src/shims/focus.tsx';

const require = createRequire(import.meta.url);
const ProdReact = require(join(dirname(require.resolve('react')), 'cjs/react.production.js')) as typeof import('react');

interface FakeHost {
  tag: number;
  _nativeTag: number;
  type: string;
  props: Record<string, any>;
  setDestinations?: (destinations: unknown[]) => void;
  requestTVFocus?: () => void;
}

/**
 * Loads `focus.tsx` and `pressable.tsx` against the production React Fabric reconciler so tests
 * run real `useContext`, `useState`, `useEffect`, `useLayoutEffect`, and ref commits while
 * recording every native `focusable` prop write in exact commit order.
 */
async function createVegaFabricHarness(manager: KeplerFocusManagerLike) {
  const focusPath = fileURLToPath(new URL('../src/shims/focus.tsx', import.meta.url));
  const pressablePath = fileURLToPath(new URL('../src/shims/pressable.tsx', import.meta.url));
  const [focusSrc, pressableSrc] = await Promise.all([readFile(focusPath, 'utf8'), readFile(pressablePath, 'utf8')]);

  const transpile = (source: string, fileName: string) =>
    ts.transpileModule(source, {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true},
      fileName,
    }).outputText;

  const hostsByTag = new Map<number, FakeHost>();
  const tagByTestId = new Map<string, number>();
  const propWrites: Array<{commit: number; id: string; tag: number; kind: 'guide' | 'pressable'; focusable: boolean | undefined}> = [];
  let commitIndex = 0;

  const keplerStub = {
    TVFocusGuideView: 'TVFocusGuideView',
    Pressable: 'Pressable',
    FocusManager: manager,
    findNodeHandle: (node: unknown) => {
      if (typeof node === 'number') return node;
      if (node && typeof node === 'object' && typeof (node as {_nativeTag?: unknown})._nativeTag === 'number') {
        return (node as {_nativeTag: number})._nativeTag;
      }
      return null;
    },
  };

  const loadModule = (code: string, filename: string, deps: Record<string, unknown>) => {
    const mod = {exports: {} as Record<string, any>};
    compileFunction(code, ['require', 'exports', 'module'], {filename})(
      (specifier: string) => {
        if (specifier in deps) return deps[specifier];
        throw new Error(`Unexpected import in Vega focus harness (${filename}): ${specifier}`);
      },
      mod.exports,
      mod,
    );
    return mod.exports;
  };

  const focusMod = loadModule(transpile(focusSrc, focusPath), focusPath, {
    react: {...ProdReact, default: ProdReact},
    '@amazon-devices/react-native-kepler': keplerStub,
    './typing': {keyboardHasBack: () => false},
  });

  const pressableMod = loadModule(transpile(pressableSrc, pressablePath), pressablePath, {
    react: {...ProdReact, default: ProdReact},
    '@amazon-devices/react-native-kepler': keplerStub,
    './focus': focusMod,
    './canvas': {wrapCanvasMeasure: <T,>(value: T) => value},
    './snap': {useSnap: () => undefined},
    './typing': {isTyping: () => false, preferAfterTyping: () => {}},
  });

  const errors: unknown[] = [];
  const attributes = (props: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'children' && key !== 'ref'));
  const recordWrite = (node: {tag: number; type: string; props: Record<string, any>}) => {
    if (node.type !== 'TVFocusGuideView' && node.type !== 'Pressable') return;
    const id = String(node.props.testID ?? node.tag);
    propWrites.push({
      commit: commitIndex,
      id,
      tag: node.tag,
      kind: node.type === 'TVFocusGuideView' ? 'guide' : 'pressable',
      focusable: node.props.focusable,
    });
  };
  const privateInterface = {
    ReactNativeViewConfigRegistry: {get: (name: string) => ({uiViewClassName: name, validAttributes: {}})},
    createAttributePayload: attributes,
    diffAttributePayloads: (oldProps: Record<string, unknown>, props: Record<string, unknown>) =>
      Object.keys({...oldProps, ...props}).some(key => !Object.is(oldProps[key], props[key])) ? attributes(props) : null,
    createPublicRootInstance: () => ({}),
    createPublicInstance: (tag: number, type: string, _root: unknown, props: Record<string, any>) => {
      const host: FakeHost = {
        tag,
        _nativeTag: tag,
        type,
        props,
        ...(type === 'TVFocusGuideView' ? {setDestinations() {}} : {}),
        ...(type === 'Pressable' ? {requestTVFocus() {}} : {}),
      };
      hostsByTag.set(tag, host);
      return host;
    },
    createPublicTextInstance: (tag: number) => ({tag}),
    RawEventEmitter: {emit() {}},
    ReactFiberErrorDialog: {showErrorDialog: () => true},
  };
  const fabric = {
    createNode: (tag: number, type: string, _root: unknown, props: Record<string, any>) => {
      const node = {tag, type, props, children: [] as unknown[]};
      if (typeof props.testID === 'string') tagByTestId.set(props.testID, tag);
      recordWrite(node);
      return node;
    },
    cloneNodeWithNewChildren: (node: any) => ({...node, children: []}),
    cloneNodeWithNewChildrenAndProps: (node: any, props: Record<string, any>) => {
      const next = {...node, props: {...node.props, ...props}, children: []};
      if (!Object.is(node.props.focusable, next.props.focusable)) recordWrite(next);
      return next;
    },
    cloneNodeWithNewProps: (node: any, props: Record<string, any>) => {
      const next = {...node, props: {...node.props, ...props}};
      if (!Object.is(node.props.focusable, next.props.focusable)) recordWrite(next);
      return next;
    },
    appendChild: (node: any, child: any) => node.children.push(child),
    createChildSet: () => [],
    appendChildToSet: (set: any[], node: any) => set.push(node),
    completeRoot: () => { commitIndex++; },
    unstable_getCurrentEventPriority: () => 32,
  };

  const renderer: Record<string, any> = {};
  const rendererPath = require.resolve('react-native/Libraries/Renderer/implementations/ReactFabric-prod.js');
  compileFunction(await readFile(rendererPath, 'utf8'), ['require', 'exports', 'nativeFabricUIManager'])(
    (name: string) =>
      name.endsWith('ReactNativePrivateInitializeCore')
        ? {}
        : name.endsWith('ReactNativePrivateInterface')
          ? privateInterface
          : name === 'react'
            ? ProdReact
            : require(name),
    renderer,
    fabric,
  );

  // Controllable rAF queue so tests can step frame-by-frame and verify strict parent-before-child order.
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  let nextFrameId = 1;
  const frameQueue = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frameQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    frameQueue.delete(id);
  };

  const settleMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    if (errors.length) throw errors[0];
  };
  const stepFrame = async () => {
    const pending = [...frameQueue.entries()];
    frameQueue.clear();
    for (const [, cb] of pending) cb(0);
    await settleMicrotasks();
    return pending.length;
  };
  const drainFrames = async (max = 20) => {
    let steps = 0;
    while (steps < max && frameQueue.size > 0) {
      await stepFrame();
      steps++;
    }
    return steps;
  };

  const options = {
    onUncaughtError: (error: unknown) => errors.push(error),
    onCaughtError: (error: unknown) => errors.push(error),
    onRecoverableError: (error: unknown) => errors.push(error),
  };
  let mounted = false;

  return {
    React: ProdReact,
    TVFocusGuideView: focusMod.TVFocusGuideView,
    Pressable: pressableMod.Pressable,
    propWrites,
    hostsByTag,
    tagByTestId,
    get commitCount() { return commitIndex; },
    get pendingFrames() { return frameQueue.size; },
    async render(element: React.ReactElement) {
      mounted = true;
      renderer.render(element, 11, undefined, true, options);
      await settleMicrotasks();
    },
    stepFrame,
    drainFrames,
    async dispose() {
      if (mounted) {
        mounted = false;
        renderer.stopSurface(11);
        await settleMicrotasks();
      }
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
      focusMod.resetFocusRecoveryState();
      pressableMod.resetPressableTagTracking();
    },
  };
}

test('settled key focus recovery never runs synchronously mid-move and recovers only after two consecutive empty/stale reads', () => {
  type TimerEntry = {id: number; at: number; fn: () => void; cancelled: boolean};
  let now = 0;
  let nextId = 1;
  const timers: TimerEntry[] = [];
  const advanceTo = (target: number) => {
    while (true) {
      const next = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.cancelled = true;
      next.fn();
    }
    now = target;
  };

  let focusedTag: number | undefined = undefined;
  let recoverCalls = 0;
  const manager: KeplerFocusManagerLike = {getFocused: () => focusedTag};
  const recovery = createSettledFocusRecovery({
    getManager: () => manager,
    recover: () => { recoverCalls++; return true; },
    setTimer: (fn, ms) => {
      const entry: TimerEntry = {id: nextId++, at: now + ms, fn, cancelled: false};
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: handle => {
      (handle as unknown as TimerEntry).cancelled = true;
    },
  });

  // 1. Mid-move transient undefined (-1 in Volta) on key-down must NEVER trigger synchronous recovery.
  focusedTag = undefined;
  recovery.onKey(true);
  assert.equal(recoverCalls, 0, 'arrow/select key-down must not invoke recoverLostFocus synchronously');

  // Native traversal lands on tag 42 before the first settled read (250 ms).
  advanceTo(50);
  focusedTag = 42;
  advanceTo(SETTLED_RECOVERY_SECOND_DELAY_MS + 100);
  assert.equal(recoverCalls, 0, 'settled move with live focus triggers zero recoveries');

  // 2. Focus transiently missing at 250 ms but landed by 400 ms: still zero recoveries.
  focusedTag = undefined;
  recovery.onKey(true);
  advanceTo(now + SETTLED_RECOVERY_FIRST_DELAY_MS);
  assert.equal(recoverCalls, 0, 'first missing read alone never triggers recovery');
  focusedTag = 88;
  advanceTo(now + (SETTLED_RECOVERY_SECOND_DELAY_MS - SETTLED_RECOVERY_FIRST_DELAY_MS) + 50);
  assert.equal(recoverCalls, 0, 'focus landing before the second read cancels recovery');

  // 3. Another key arriving before 400 ms cancels the prior check cleanly.
  focusedTag = undefined;
  recovery.onKey(true);
  advanceTo(now + SETTLED_RECOVERY_FIRST_DELAY_MS + 50);
  focusedTag = 99;
  recovery.onKey(true);
  advanceTo(now + SETTLED_RECOVERY_SECOND_DELAY_MS + 50);
  assert.equal(recoverCalls, 0, 'a subsequent key resets the settled recovery window');

  // 4. Focus genuinely missing across BOTH consecutive delayed reads (250 ms and 400 ms) recovers once.
  focusedTag = undefined;
  recovery.onKey(true);
  advanceTo(now + SETTLED_RECOVERY_FIRST_DELAY_MS);
  assert.equal(recoverCalls, 0, 'still waiting for the second consecutive empty read');
  advanceTo(now + (SETTLED_RECOVERY_SECOND_DELAY_MS - SETTLED_RECOVERY_FIRST_DELAY_MS));
  assert.equal(recoverCalls, 1, 'two consecutive empty reads trigger recoverLostFocus exactly once');

  recovery.cancel();
});

test('Back to Home simultaneous guide and Pressable unblock re-arms Pressable strictly after guide commits focusable=true without looping', async () => {
  const manager: KeplerFocusManagerLike = {getFocused: () => undefined, focus() {}, blur() {}};
  const h = await createVegaFabricHarness(manager);
  try {
    const Tree = ({covered}: {covered: boolean}) =>
      h.React.createElement(
        h.TVFocusGuideView,
        {testID: 'home-layer', focusable: !covered, autoFocus: true},
        h.React.createElement(h.Pressable, {testID: 'home-card', focusable: !covered}),
      );

    // Initially covered (Details pushed over Home).
    await h.render(h.React.createElement(Tree, {covered: true}));
    await h.drainFrames();
    h.propWrites.length = 0;

    // Back -> Home: both guide and card flip focusable false -> true in the same commit.
    await h.render(h.React.createElement(Tree, {covered: false}));
    const guideUnblock = h.propWrites.find(w => w.id === 'home-layer' && w.focusable === true);
    assert.ok(guideUnblock, 'guide commits focusable=true on unblock');

    // Step frames to complete the post-commit re-arm wave.
    const steps = await h.drainFrames();
    assert.ok(steps > 0 && steps < 10, `re-arm wave terminates in bounded frames (took ${steps})`);

    const cardRearmFalse = h.propWrites.find(w => w.id === 'home-card' && w.focusable === false && w.commit > guideUnblock.commit);
    const cardRearmTrue = h.propWrites.find(w => w.id === 'home-card' && w.focusable === true && cardRearmFalse && w.commit > cardRearmFalse.commit);
    assert.ok(cardRearmFalse, 'card pulses focusable=false in a later commit after guide committed focusable=true');
    assert.ok(cardRearmTrue, 'card re-applies focusable=true after its 1-commit false pulse');

    // Verify no infinite re-arm loop: draining again produces zero further writes.
    const writesAfterWave = h.propWrites.length;
    assert.equal(h.pendingFrames, 0, 'no residual animation frames scheduled after re-arm finishes');
    await h.drainFrames();
    assert.equal(h.propWrites.length, writesAfterWave, 're-arm never loops once settled');
  } finally {
    await h.dispose();
  }
});

test('nested guides (parent guide -> child guide -> Pressable) re-arm strictly parent-before-child', async () => {
  const manager: KeplerFocusManagerLike = {getFocused: () => undefined, focus() {}, blur() {}};
  const h = await createVegaFabricHarness(manager);
  try {
    const Tree = ({open}: {open: boolean}) =>
      h.React.createElement(
        h.TVFocusGuideView,
        {testID: 'outer-guide', focusable: open, autoFocus: true},
        open
          ? h.React.createElement(
              h.TVFocusGuideView,
              {testID: 'inner-guide', focusable: true, autoFocus: true},
              h.React.createElement(h.Pressable, {testID: 'play-btn', focusable: true}),
            )
          : null,
      );

    // Outer guide starts blocked (e.g. native-shell-routes before opening Album, or controls before panel closes).
    await h.render(h.React.createElement(Tree, {open: false}));
    await h.drainFrames();
    h.propWrites.length = 0;

    // Outer guide unblocks in the same commit that inner-guide and play-btn mount.
    await h.render(h.React.createElement(Tree, {open: true}));
    const outerTrue = h.propWrites.find(w => w.id === 'outer-guide' && w.focusable === true);
    assert.ok(outerTrue, 'outer guide commits focusable=true first');

    const steps = await h.drainFrames();
    assert.ok(steps > 0 && steps < 12, `nested re-arm terminates cleanly (took ${steps} frames)`);

    const innerFalse = h.propWrites.find(w => w.id === 'inner-guide' && w.focusable === false && w.commit > outerTrue.commit);
    const innerTrue = h.propWrites.find(w => w.id === 'inner-guide' && w.focusable === true && innerFalse && w.commit > innerFalse.commit);
    const leafFalse = h.propWrites.find(w => w.id === 'play-btn' && w.focusable === false && innerTrue && w.commit > innerTrue.commit);
    const leafTrue = h.propWrites.find(w => w.id === 'play-btn' && w.focusable === true && leafFalse && w.commit > leafFalse.commit);

    assert.ok(innerFalse, 'inner guide pulses focusable=false after outer guide committed focusable=true');
    assert.ok(innerTrue, 'inner guide commits focusable=true after its false pulse');
    assert.ok(leafFalse, 'leaf Pressable pulses focusable=false ONLY after inner guide committed focusable=true');
    assert.ok(leafTrue, 'leaf Pressable commits focusable=true after its false pulse');
    assert.ok(
      outerTrue.commit < innerFalse.commit && innerFalse.commit < innerTrue.commit && innerTrue.commit < leafFalse.commit && leafFalse.commit < leafTrue.commit,
      'strict top-down ordering: outer=true < inner=false < inner=true < leaf=false < leaf=true',
    );
    assert.equal(h.pendingFrames, 0, 'no residual loop after nested wave settles');
  } finally {
    await h.dispose();
  }
});

test('currently focused Pressable and its ancestor guide are never toggled focusable=false during a re-arm wave', async () => {
  let focusedTag: number | undefined = undefined;
  const manager: KeplerFocusManagerLike = {getFocused: () => focusedTag, focus() {}, blur() {}};
  const h = await createVegaFabricHarness(manager);
  try {
    const Tree = ({unblocked}: {unblocked: boolean}) =>
      h.React.createElement(
        h.TVFocusGuideView,
        {testID: 'root-guide', focusable: unblocked, autoFocus: true},
        h.React.createElement(
          h.TVFocusGuideView,
          {testID: 'child-guide', focusable: true, autoFocus: true},
          h.React.createElement(h.Pressable, {testID: 'focused-btn', focusable: true}),
          h.React.createElement(h.Pressable, {testID: 'sibling-btn', focusable: true}),
        ),
      );

    await h.render(h.React.createElement(Tree, {unblocked: false}));
    await h.drainFrames();

    // Simulate Volta currently focusing 'focused-btn' before the re-arm wave arrives.
    const focusedBtnTag = h.tagByTestId.get('focused-btn');
    assert.ok(focusedBtnTag !== undefined, 'focused-btn host is mounted');
    focusedTag = focusedBtnTag;
    h.propWrites.length = 0;

    await h.render(h.React.createElement(Tree, {unblocked: true}));
    await h.drainFrames();

    const childGuideFalse = h.propWrites.filter(w => w.id === 'child-guide' && w.focusable === false);
    const focusedBtnFalse = h.propWrites.filter(w => w.id === 'focused-btn' && w.focusable === false);
    const siblingFalse = h.propWrites.filter(w => w.id === 'sibling-btn' && w.focusable === false);
    const siblingTrueAfterFalse = h.propWrites.find(
      w => w.id === 'sibling-btn' && w.focusable === true && siblingFalse[0] && w.commit > siblingFalse[0].commit,
    );

    assert.equal(childGuideFalse.length, 0, 'guide containing the currently focused tag must never toggle focusable=false');
    assert.equal(focusedBtnFalse.length, 0, 'currently focused Pressable must never toggle focusable=false');
    assert.equal(siblingFalse.length, 1, 'unfocused sibling Pressable inside the same guide still re-arms');
    assert.ok(siblingTrueAfterFalse, 'unfocused sibling returns to focusable=true');
  } finally {
    await h.dispose();
  }
});

test('focusHostWithRetry wakes immediately when noteFocusableTagRearmed fires after Pressable re-arm', () => {
  resetFocusRecoveryState();
  let focusedTag: number | undefined = undefined;
  let acceptFocus = false;
  const attempts: number[] = [];
  const manager: KeplerFocusManagerLike = {
    getFocused: () => focusedTag,
    focus: tag => {
      attempts.push(tag);
      if (acceptFocus) focusedTag = tag;
    },
  };
  const node = {_nativeTag: 3408};
  noteFocusableTagLive(3408);
  noteFocusableTagCommitted(3408);

  // Initial focus attempt is refused while Volta view is still stale.
  const stop = focusHostWithRetry(node, undefined, manager, [5000]);
  assert.deepEqual(attempts, [3408]);
  assert.equal(focusedTag, undefined);

  // Once the Pressable finishes its re-arm pulse, noteFocusableTagRearmed immediately retries and lands focus.
  acceptFocus = true;
  noteFocusableTagRearmed(3408);
  assert.deepEqual(attempts, [3408, 3408]);
  assert.equal(focusedTag, 3408);

  stop();
  resetFocusRecoveryState();
});
