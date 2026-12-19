// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import type {ReactNode} from 'react';
import {screenModule} from './helpers/screen-harness.mjs';
import {createFocusRegistry, deferStartFocus, setStartFocusRetryDelays} from '../src-next/kit/focus/registry.ts';
import {createDestinationEntryFocus} from '../src-next/kit/focus/destination-entry.ts';
import {
  HOME_LITE_INITIAL_ROWS,
  HOME_LITE_OVERSCAN,
  homeMountedRows,
} from '../src-next/screens/home/home-window.ts';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {fabricHost, React} from './helpers/fabric-host.mjs';

const react = {...React, default: React};

type HostNode = {type?: unknown; props?: Record<string, unknown>; children?: readonly HostNode[]};
const elements = (root: HostNode | readonly HostNode[] | null | undefined): HostNode[] => {
  if (!root || typeof root !== 'object') return [];
  if (Array.isArray(root)) return root.flatMap(child => elements(child));
  const node = root as HostNode;
  const out: HostNode[] = [node];
  for (const child of node.children ?? []) out.push(...elements(child));
  return out;
};

test('BUG-089: homeMountedRows progressively reveals rows on motion.lite while immediately mounting pinned rows', () => {
  // 9-row catalog (Portico Demo): initial lite commit mounts ONLY rows 0..1 (visible fold).
  const initial = homeMountedRows(9, 0, 3, [-1, -1], HOME_LITE_OVERSCAN, HOME_LITE_INITIAL_ROWS);
  assert.deepEqual([...initial].sort((a, b) => a - b), [0, 1]);

  // Progressive step 2 -> 3 reveals row 2 without mounting the whole 9-row catalog.
  const step3 = homeMountedRows(9, 0, 3, [-1, -1], HOME_LITE_OVERSCAN, 3);
  assert.deepEqual([...step3].sort((a, b) => a - b), [0, 1, 2]);

  // Pinned/focused row (e.g. user pressed Down immediately) bypasses revealLimit along with its neighbors.
  const pinnedRow4 = homeMountedRows(9, 0, 2, [4], HOME_LITE_OVERSCAN, HOME_LITE_INITIAL_ROWS);
  assert.deepEqual([...pinnedRow4].sort((a, b) => a - b), [0, 1, 3, 4, 5]);

  // Non-lite (revealLimit omitted) keeps full existing window + overscan behavior.
  const full = homeMountedRows(9, 0, 3, [-1, -1], 2);
  assert.deepEqual([...full].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
});

test('BUG-095: FocusRegion on Kepler never targets an empty region TVFocusGuideView host in nextFocus*', async () => {
  let tagSeq = 100;
  const tags = new WeakMap<object, number>();
  const tagOf = (node: unknown) => {
    if (!node || typeof node !== 'object') return null;
    if (!tags.has(node)) tags.set(node, ++tagSeq);
    return tags.get(node)!;
  };
  const capturedProps: Record<string, Record<string, unknown>> = {};
  const native = {
    Platform: {OS: 'kepler', isTV: true},
    findNodeHandle: tagOf,
    TVFocusGuideView: React.forwardRef(({children, ...props}: any, ref: any) => {
      const host = React.useRef({setDestinations() {}}).current;
      React.useLayoutEffect(() => {
        if (typeof ref === 'function') ref(host);
        else if (ref) ref.current = host;
        return () => {
          if (typeof ref === 'function') ref(null);
          else if (ref) ref.current = null;
        };
      }, [ref, host]);
      return React.createElement('TVFocusGuideView', props, children);
    }),
    View: 'View',
  };
  const registryModule = await import('../src-next/kit/focus/registry.ts');
  const {FocusProvider, FocusRegion, useFocusTarget} = await screenModule(
    new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url),
    {
      react,
      'react-native': native,
      '../theme': {useTheme: () => ({isTV: true})},
      './registry': registryModule,
      './useHostRef': await import('../src-next/kit/focus/useHostRef.ts'),
      './CoveredLayer': {useLayerCovered: () => false},
    },
  );
  function Leaf({id}: {id: string}) {
    const target = useFocusTarget({focusId: id});
    const host = React.useRef({requestTVFocus() {}}).current;
    React.useLayoutEffect(() => {
      target.ref(host as never);
      return () => target.ref(null);
    }, [target.ref, host]);
    capturedProps[id] = target as Record<string, unknown>;
    return React.createElement('Leaf', {id});
  }
  const host = await fabricHost();
  try {
    // Render left column pointing right -> empty `rows` region (read-only Server Settings General page).
    await host.render(
      React.createElement(
        FocusProvider,
        null,
        React.createElement(
          FocusRegion,
          {id: 'column', entry: 'general', order: ['general', 'libraries'], orientation: 'vertical', edges: {right: 'rows'}},
          React.createElement(Leaf, {id: 'general'}),
          React.createElement(Leaf, {id: 'libraries'}),
        ),
        React.createElement(
          FocusRegion,
          {id: 'rows', orientation: 'vertical', edges: {left: 'column'}},
          null,
        ),
      ),
    );
    assert.equal(capturedProps.general?.nextFocusRight, undefined, 'Kepler must not aim nextFocusRight at an empty TVFocusGuideView host');

    // Once a real focusable leaf mounts inside `rows`, `nextFocusRight` resolves to that leaf tag.
    await host.render(
      React.createElement(
        FocusProvider,
        null,
        React.createElement(
          FocusRegion,
          {id: 'column', entry: 'general', order: ['general', 'libraries'], orientation: 'vertical', edges: {right: 'rows'}},
          React.createElement(Leaf, {id: 'general'}),
          React.createElement(Leaf, {id: 'libraries'}),
        ),
        React.createElement(
          FocusRegion,
          {id: 'rows', orientation: 'vertical', edges: {left: 'column'}},
          React.createElement(Leaf, {id: 'row-0'}),
        ),
      ),
    );
    assert.equal(typeof capturedProps.general?.nextFocusRight, 'number', 'Kepler resolves nextFocusRight once a real leaf attaches');
  } finally {
    await host.unmount();
    // Restore default registry globals for other tests.
    deferStartFocus(false);
    setStartFocusRetryDelays([]);
  }
});

test('BUG-095: useScreenEntry on Kepler retries across Modal teardown until focus lands and then stops', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = setTimeout(() => cb(Date.now()), 0) as unknown as number;
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame;

  const registry = createFocusRegistry();
  let focusCalls = 0;
  const targetHost = {
    requestTVFocus() {
      focusCalls++;
      // Simulate Kepler Modal teardown dropping the first two focus attempts (~60 ms)
      // before accepting focus on attempt 3 (~180 ms).
      if (focusCalls >= 3) registry.didFocus({regionId: 'server.settings.pages', childId: 'general'});
    },
  };
  registry.configure({id: 'server.settings.pages', entry: 'general', order: ['general'], enabled: true});
  registry.attach({regionId: 'server.settings.pages', childId: 'general'}, targetHost, {});

  const {useScreenEntry} = await screenModule(new URL('../src-next/kit/layout/Screen.tsx', import.meta.url), {
    react,
    'react-native': {Platform: {OS: 'kepler', isTV: true}, Text: 'Text', View: 'View'},
    '../../kit/theme': {useTheme: () => ({isTV: true, colors: {text: '#fff', textSecondary: '#aaa'}})},
    '../../kit/shell/visual': {shellType: () => ({})},
    '../../kit/focus': {useFocusRegistry: () => registry},
    '../navigation/back': {registerBack: () => () => {}},
  });

  let onLayout: (() => void) | undefined;
  const hook = createFabricHookHost(() => {
    onLayout = useScreenEntry({regionId: 'server.settings.pages', childId: 'general'}, () => true);
  });
  try {
    await hook.mount();
    onLayout?.();
    await new Promise(resolve => setTimeout(resolve, 420));
    assert.equal(focusCalls, 3, 'Kepler retries across Modal teardown and stops immediately once focus lands');
    assert.deepEqual(registry.attachedFocus()?.childId, 'general');
  } finally {
    await hook.unmount();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('BUG-090: TVProfileSwitchPage renders inline without Modal on Kepler and uses Modal on Android TV', async () => {
  const load = async (os: 'kepler' | 'android') => {
    let modalHoldCalls = 0;
    const mod = await screenModule(new URL('../src-next/tv/auth/TVProfileSwitchPage.tsx', import.meta.url), {
      react,
      'react-native': {
        Platform: {OS: os, isTV: true},
        Modal: ({children, ...props}: {children?: ReactNode}) => React.createElement('NativeModal', props, children),
        View: ({children, ...props}: {children?: ReactNode}) => React.createElement('View', props, children),
      },
      '../../kit/focus': {
        createFocusRegistry,
        FocusProvider: ({children}: {children?: ReactNode}) => React.createElement('FocusProvider', {}, children),
        holdTVPageModal: () => {
          modalHoldCalls++;
          return {pageCurrent: () => true, release() {}};
        },
        UncoveredWindow: ({children}: {children?: ReactNode}) => React.createElement('UncoveredWindow', {}, children),
      },
      '../../kit/overlays/native-dismissal': {useNativeDismissal: (onGone: () => void) => ({visible: true, close: onGone, onDismiss() {}})},
      '../../kit/overlays/OverlayHost': {
        OverlayLayer: React.createContext(undefined),
        useOverlayLifecycle: () => ({}),
      },
      '../../kit/overlays/OverlayPaintContext': {
        OVERLAY_PAINT_LIVE: {visible: true, interactive: true, root: true},
        OverlayPaintProvider: ({children}: {children?: ReactNode}) => React.createElement('OverlayPaintProvider', {}, children),
      },
      '../../kit/shell/Layer': {Layer: ({children}: {children?: ReactNode}) => React.createElement('Layer', {}, children)},
    });
    return {TVProfileSwitchPage: mod.TVProfileSwitchPage, modalHoldCalls: () => modalHoldCalls};
  };

  // Kepler: inline in routeLayer (no Modal, no holdTVPageModal) so Profiles is never blank and Back restores Settings cleanly.
  const kepler = await load('kepler');
  const keplerLeave: {current: (() => void) | undefined} = {current: undefined};
  let keplerGone = false;
  const keplerHost = await fabricHost();
  try {
    await keplerHost.render(
      React.createElement(
        kepler.TVProfileSwitchPage,
        {leave: keplerLeave, onBack() {}, onGone: () => { keplerGone = true; }},
        React.createElement('ProfilePickerContent', {}),
      ),
    );
    assert.equal(elements(keplerHost.root).some(n => n.type === 'NativeModal'), false, 'Kepler must not wrap Profiles in a nested Modal');
    assert.equal(elements(keplerHost.root).some(n => n.type === 'ProfilePickerContent'), true, 'Profiles content renders inline on Kepler');
    assert.equal(kepler.modalHoldCalls(), 0, 'Kepler must not hold a native page modal lease');
    keplerLeave.current?.();
    assert.equal(keplerGone, true, 'leave.current invokes onGone cleanly on Kepler');
  } finally {
    await keplerHost.unmount();
  }

  // Android TV: keeps full-screen Modal wrapper unchanged.
  const android = await load('android');
  const androidLeave: {current: (() => void) | undefined} = {current: undefined};
  const androidHost = await fabricHost();
  try {
    await androidHost.render(
      React.createElement(
        android.TVProfileSwitchPage,
        {leave: androidLeave, onBack() {}, onGone() {}},
        React.createElement('ProfilePickerContent', {}),
      ),
    );
    assert.equal(elements(androidHost.root).some(n => n.type === 'NativeModal'), true, 'Android TV preserves Modal wrapper');
    assert.equal(android.modalHoldCalls(), 1);
  } finally {
    await androidHost.unmount();
  }
});

test('BUG-090: createDestinationEntryFocus retries on Kepler when focus drops during loading->ready swap', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    setTimeout(() => cb(Date.now()), 0);
    return 1;
  }) as typeof requestAnimationFrame;

  deferStartFocus(true);
  setStartFocusRetryDelays([25, 50]);
  const registry = createFocusRegistry();
  let calls = 0;
  registry.configure({id: 'audiobooks.row.recent', entry: 'book-1', enabled: true});
  registry.attach({regionId: 'audiobooks.row.recent', childId: 'book-1'}, {
    requestTVFocus() {
      calls++;
      if (calls >= 3) registry.didFocus({regionId: 'audiobooks.row.recent', childId: 'book-1'});
    },
  }, {});

  const entry = createDestinationEntryFocus(registry);
  try {
    const requested = entry({visible: true, intent: 'enter', revision: 1}, {regionId: 'audiobooks.row.recent', childId: 'book-1'});
    assert.equal(requested, true);
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(calls, 3, 'Kepler destination entry retries until book-1 accepts focus, then stops');
    assert.equal(registry.attachedFocus()?.childId, 'book-1');
  } finally {
    entry.stop();
    deferStartFocus(false);
    setStartFocusRetryDelays([]);
    globalThis.requestAnimationFrame = prevRaf;
  }
});
