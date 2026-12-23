import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {compileFunction} from 'node:vm';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import type {KeplerFocusManagerLike} from '../src/shims/focus.tsx';

const require = createRequire(import.meta.url);
const ProdReact = require(join(dirname(require.resolve('react')), 'cjs/react.production.js')) as typeof import('react');

export interface FakeHost {
  tag: number;
  _nativeTag: number;
  type: string;
  props: Record<string, any>;
  setDestinations?: (destinations: unknown[]) => void;
  requestTVFocus?: () => void;
}

/**
 * Loads the shims (`focus.tsx`, `pressable.tsx`, `text-input.tsx`, `typing.ts`) against the production React Fabric reconciler so tests
 * run real `useContext`, `useState`, `useEffect`, `useLayoutEffect`, and ref commits while
 * recording every native `focusable` prop write in exact commit order. As on the device, each new
 * control is told of its layout once its commit is through; `layout: 'held'` leaves that to the test.
 */
export async function createVegaFabricHarness(manager: KeplerFocusManagerLike, {layout = 'sent'}: {layout?: 'sent' | 'held'} = {}) {
  const hostsByTag = new Map<number, FakeHost>();
  /** What each mounted view was last given: an event is one of these called. */
  const propsByTag = new Map<number, Record<string, any>>();
  const tagByTestId = new Map<string, number>();
  const pressablePropsByTestId = new Map<string, Record<string, any>>();
  const propWrites: Array<{commit: number; id: string; tag: number; kind: 'guide' | 'pressable'; focusable: boolean | undefined}> = [];
  let commitIndex = 0;

  const PressableStub = ProdReact.forwardRef((props: Record<string, any>, ref: unknown) => {
    if (typeof props.testID === 'string') pressablePropsByTestId.set(props.testID, props);
    return ProdReact.createElement('Pressable', {...props, ref});
  });

  const backListeners: Array<() => boolean> = [];
  const backHandler = {
    addEventListener(_type: string, listener: () => boolean) {
      backListeners.push(listener);
      return {remove: () => { const at = backListeners.indexOf(listener); if (at >= 0) backListeners.splice(at, 1); }};
    },
    /** The hardware Back: the listener added last is asked first. Whether anything kept it. */
    press: () => [...backListeners].reverse().some(listener => listener()),
  };
  const hideListeners = new Set<() => void>();
  const keyboard = {
    addListener(_type: string, listener: () => void) {
      hideListeners.add(listener);
      return {remove: () => { hideListeners.delete(listener); }};
    },
    hide: () => { for (const listener of [...hideListeners]) listener(); },
  };

  const keplerStub = {
    TVFocusGuideView: 'TVFocusGuideView',
    Pressable: PressableStub,
    TextInput: 'TextInput',
    FocusManager: manager,
    BackHandler: backHandler,
    Keyboard: keyboard,
    findNodeHandle: (node: unknown) => {
      if (typeof node === 'number') return node;
      if (node && typeof node === 'object' && typeof (node as {_nativeTag?: unknown})._nativeTag === 'number') {
        return (node as {_nativeTag: number})._nativeTag;
      }
      return null;
    },
  };

  /** Runs a source file of the app as it is, with `deps` for what it imports. */
  const load = async (file: string, deps: Record<string, unknown>): Promise<Record<string, any>> => {
    const filename = fileURLToPath(new URL(file, import.meta.url));
    const code = ts.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true},
      fileName: filename,
    }).outputText;
    const mod = {exports: {} as Record<string, any>};
    const known: Record<string, unknown> = {react: {...ProdReact, default: ProdReact}, '@amazon-devices/react-native-kepler': keplerStub, ...deps};
    compileFunction(code, ['require', 'exports', 'module'], {filename})(
      (specifier: string) => {
        if (specifier in known) return known[specifier];
        throw new Error(`Unexpected import in Vega focus harness (${filename}): ${specifier}`);
      },
      mod.exports,
      mod,
    );
    return mod.exports;
  };

  const typingMod = await load('../src/shims/typing.ts', {});
  const remoteKeys = await load('../src/shims/remote-keys.ts', {});
  const focusMod = await load('../src/shims/focus.tsx', {'./typing': typingMod, './remote-keys': remoteKeys});
  const pressableMod = await load('../src/shims/pressable.tsx', {
    './focus': focusMod,
    './canvas': {wrapCanvasMeasure: <T,>(value: T) => value},
    './snap': {useSnap: () => undefined},
    './typing': typingMod,
  });
  const textInputMod = await load('../src/shims/text-input.tsx', {'./focus': focusMod, './typing': typingMod});

  const errors: unknown[] = [];
  const attributes = (props: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'children' && key !== 'ref'));
  const recordWrite = (node: {tag: number; type: string; props: Record<string, any>}) => {
    propsByTag.set(node.tag, node.props);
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
    createPublicInstance: (tag: number, {uiViewClassName: type}: {uiViewClassName: string}) => {
      const host: FakeHost = {
        tag,
        _nativeTag: tag,
        type,
        get props() { return propsByTag.get(tag) ?? {}; },
        ...(type === 'TVFocusGuideView' ? {setDestinations() {}} : {}),
        ...(type === 'Pressable' ? {requestTVFocus() {}} : {}),
        ...(type === 'TextInput' ? {blur() {}, focus() {}, clear() {}, isFocused: () => false} : {}),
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
      propsByTag.set(next.tag, next.props);
      if (!Object.is(node.props.focusable, next.props.focusable)) recordWrite(next);
      return next;
    },
    cloneNodeWithNewProps: (node: any, props: Record<string, any>) => {
      const next = {...node, props: {...node.props, ...props}};
      propsByTag.set(next.tag, next.props);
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

  const laidOut = new Set<number>();
  const settleMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    if (layout === 'sent') {
      const fresh = [...hostsByTag.values()].filter(host => host.type === 'Pressable' && !laidOut.has(host.tag));
      for (const host of fresh) {
        laidOut.add(host.tag);
        host.props.onLayout?.({nativeEvent: {layout: {x: 0, y: 0, width: 1, height: 1}}});
      }
      if (fresh.length) for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    }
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
    TextInput: textInputMod.TextInput,
    typing: typingMod as typeof import('../src/shims/typing.ts'),
    focus: focusMod as typeof import('../src/shims/focus.tsx'),
    remoteKeys: remoteKeys as typeof import('../src/shims/remote-keys.ts'),
    backHandler,
    keyboard,
    load,
    propWrites,
    propsByTag,
    hostsByTag,
    tagByTestId,
    pressablePropsByTestId,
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
