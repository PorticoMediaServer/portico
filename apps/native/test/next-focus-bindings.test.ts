// @fabric-react
import {createTVKeyAdapter} from '../src-next/platform/tv-key-adapter.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';

type Host = {nativeTag: number; requestTVFocus(): void};
async function focusModule(isTV = true, os: 'android' | 'ios' | 'kepler' = 'android') {
  const contexts: {current: unknown}[] = [];
  const controlledReact = {...React, default: React,
    createContext: (current: unknown) => {const context = {current}; contexts.push(context); return context;},
    useContext: (context: {current: unknown}) => context.current,
  };
  let findNodeCalls = 0;
  const mod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: controlledReact,
    'react-native': {Platform: {OS: os, isTV}, findNodeHandle: (host: Host) => {findNodeCalls++; return host.nativeTag;}, TVFocusGuideView: 'TVFocusGuideView', View: 'View'},
    '../theme': {useTheme: () => ({isTV})}, './registry': registryModule, './CoveredLayer': {useLayerCovered: () => false}, './useHostRef': hostRefModule,
  });
  return {mod, contexts, findNodeCalls: () => findNodeCalls};
}
test('real target hook installs native edges only on boundary children and preserves caller host refs', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry; contexts[1]!.current = 'row';
  registry.configure({id: 'row', orientation: 'horizontal', order: ['a', 'b', 'c'], edges: {left: 'rail', up: 'spotlight', down: 'below'}});
  registry.attachRegion('rail', {nativeTag: 201, requestTVFocus() {}} as Host);
  registry.attachRegion('spotlight', {nativeTag: 202, requestTVFocus() {}} as Host);
  registry.attachRegion('below', {nativeTag: 203, requestTVFocus() {}} as Host);
  let focusId = 'a', disabled = false, bound: any;
  const actual = {nativeTag: 101, requestTVFocus() {}};
  const forwarded = {current: null as Host | null};
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId, disabled, ref: forwarded});});
  await driver.mount();
  try {
    bound.ref(actual); await driver.flush();
    assert.equal(forwarded.current, actual); assert.equal(registry.child({regionId: 'row', childId: 'a'}), actual);
    assert.equal(bound.testID, registryModule.focusTestID('row', 'a'));
    assert.equal(bound.nextFocusLeft, 201); assert.equal(bound.nextFocusUp, 202); assert.equal(bound.nextFocusDown, 203);
    bound.onFocus(); await driver.flush(); assert.equal(registry.capture()?.childId, 'a');
    focusId = 'b'; await driver.rerender();
    assert.equal(bound.nextFocusLeft, undefined, 'left from middle child stays under native intra-row search');
    assert.equal(bound.nextFocusDown, 203); assert.equal(registry.child({regionId: 'row', childId: 'a'}), undefined);
    assert.equal(registry.child({regionId: 'row', childId: 'b'}), actual);
    disabled = true; await driver.rerender();
    assert.equal(registry.child({regionId: 'row', childId: 'b'}), undefined);
    bound.ref(null); assert.equal(forwarded.current, null);
  } finally {await driver.unmount();}
});
test('real target hook retains supplied IDs, cursor identity and callback refs when waiting fills', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry; contexts[1]!.current = 'row';
  contexts[2]!.current = {focusId: 'source-cursor', testID: 'actual-resource-id', waiting: true};
  registry.configure({id: 'row', order: ['source-cursor']});
  const refs: unknown[] = [], callback = (host: unknown) => refs.push(host);
  let bound: any;
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({ref: callback});});
  await driver.mount();
  try {
    const host = {nativeTag: 10, requestTVFocus() {}};
    bound.ref(host); bound.onFocus(); await driver.flush();
    const ref = bound.ref; assert.equal(bound.waiting, true); assert.equal(bound.testID, 'actual-resource-id');
    contexts[2]!.current = {focusId: 'source-cursor', testID: 'actual-resource-id', waiting: false}; await driver.rerender();
    assert.equal(bound.ref, ref); assert.equal(bound.waiting, false); assert.equal(bound.testID, 'actual-resource-id');
    assert.equal(registry.child({regionId: 'row', childId: 'source-cursor'}), host);
    assert.deepEqual(refs, [host], 'data arriving neither detaches nor replaces native host');
  } finally {await driver.unmount();}
});
test('native guide composition uses one shared primitive with native holds and no directional handlers', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  let outer: any;
  const driver = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'actual-menu', hold: true, children: null}, null);});
  await driver.mount();
  let native: any;
  const guideDriver = createFabricHookHost(() => {native = outer.type.render(outer.props, null);});
  await guideDriver.mount();
  try {
    assert.equal(native.type, 'TVFocusGuideView'); assert.equal(native.props.autoFocus, true);
    for (const edge of ['Up', 'Down', 'Left', 'Right']) assert.equal(native.props[`trapFocus${edge}`], true);
    assert.equal(native.props.testID, 'portico.region.actual-menu');
    assert.equal(native.props.onKeyDown, undefined); assert.equal(native.props.onTVEvent, undefined);
  } finally {await guideDriver.unmount(); await driver.unmount();}
});

test('a guide sends native destinations only when the remembered host or guide changes', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  const first = {nativeTag: 101, requestTVFocus() {}}, second = {nativeTag: 102, requestTVFocus() {}};
  registry.attach({regionId: 'row', childId: 'a'}, first);
  registry.attach({regionId: 'row', childId: 'b'}, second);
  let outer: any, native: any;
  const root = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'row', order: ['a', 'b'], children: null}, null);}); await root.mount();
  const host = createFabricHookHost(() => {native = outer.type.render(outer.props, null);}); await host.mount();
  const sent: number[][] = [], replacementSent: number[][] = [];
  const guide = {nativeTag: 201, requestTVFocus() {}, setDestinations: (handles: number[]) => sent.push(handles)};
  try {
    native.props.ref(guide); await host.flush();
    assert.deepEqual(sent, [[101]]);
    registry.didFocus({regionId: 'row', childId: 'a'}); await host.flush();
    registry.didFocus({regionId: 'row', childId: 'a'}); await host.flush();
    registry.configure({id: 'unrelated', order: ['other']}); await host.flush();
    assert.deepEqual(sent, [[101]], 'unchanged entry and unrelated commits do not cross the native bridge');
    registry.didFocus({regionId: 'row', childId: 'b'}); await host.flush();
    assert.deepEqual(sent, [[101], [102]]);
    native.props.ref(null); await host.flush();
    native.props.ref({nativeTag: 202, requestTVFocus() {}, setDestinations: (handles: number[]) => replacementSent.push(handles)}); await host.flush();
    assert.deepEqual(replacementSent, [[102]], 'a newly attached guide receives its remembered destination');
  } finally {native.props.ref(null); await host.unmount(); await root.unmount();}
});

test('F-RAIL-5 and F-RAIL-8 declare native vertical end stops while leaving Right open', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  let outer: any, native: any;
  const driver = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'rail', orientation: 'vertical',
    order: ['search', 'home', 'settings', 'profile'], edges: {right: 'home-row'}, children: null}, null);});
  await driver.mount();
  const guideDriver = createFabricHookHost(() => {native = outer.type.render(outer.props, null);});
  await guideDriver.mount();
  try {
    assert.equal(native.props.trapFocusUp, true, 'Search cannot leave the rail through its top edge');
    assert.equal(native.props.trapFocusDown, true, 'profile cannot leave the rail through its bottom edge');
    assert.equal(native.props.trapFocusRight, false, 'Right can return to the page opener');
    assert.equal(native.props.onKeyDown, undefined); assert.equal(native.props.onTVEvent, undefined);
  } finally {await guideDriver.unmount(); await driver.unmount();}
});

test('vertical native end stops preserve each declared handoff and held sheets still trap every edge', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  let props = {id: 'column', orientation: 'vertical', edges: {} as {up?: string; down?: string}, hold: false, children: null};
  let outer: any, native: any;
  const driver = createFabricHookHost(() => {outer = mod.FocusRegion.render(props, null);}); await driver.mount();
  const guideDriver = createFabricHookHost(() => {native = outer.type.render(outer.props, null);}); await guideDriver.mount();
  try {
    for (const edges of [{up: 'toolbar'}, {down: 'next-row'}, {up: 'toolbar', down: 'next-row'}]) {
      props = {...props, edges}; await driver.rerender(); await guideDriver.rerender();
      assert.equal(native.props.trapFocusUp, !('up' in edges));
      assert.equal(native.props.trapFocusDown, !('down' in edges));
    }
    props = {...props, hold: true}; await driver.rerender(); await guideDriver.rerender();
    for (const edge of ['Up', 'Down', 'Left', 'Right']) assert.equal(native.props[`trapFocus${edge}`], true);
  } finally {await guideDriver.unmount(); await driver.unmount();}
});

test('F07 committed region configuration publishes a revision to reused target hooks without render-time mutation', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry; contexts[1]!.current = 'row';
  registry.attachRegion('rail', {nativeTag: 200, requestTVFocus() {}} as Host);
  let props = {id: 'row', orientation: 'horizontal', order: ['a', 'b'], edges: {left: 'rail'}};
  let outer: any, guide: any, bound: any, duringRender: unknown; const renderOrders: unknown[] = [];
  const outerDriver = createFabricHookHost(() => {outer = mod.FocusRegion.render(props, null);}); await outerDriver.mount();
  const regionDriver = createFabricHookHost(() => {guide = outer.type.render(outer.props, null); duringRender = registry.config('row')?.order; renderOrders.push(duringRender);}); await regionDriver.mount();
  const targetDriver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'a'});}); await targetDriver.mount();
  try {
    assert.equal(bound.nextFocusLeft, 200);
    const revision = registry.getSnapshot();
    renderOrders.length = 0; props = {...props, order: ['b', 'a']}; await outerDriver.rerender(); await regionDriver.rerender(); await targetDriver.flush();
    assert.deepEqual(renderOrders[0], ['a', 'b'], 'speculative rendering sees last committed config');
    assert.deepEqual(renderOrders.at(-1), ['b', 'a'], 'the subscription render sees the committed replacement');
    assert.deepEqual(registry.config('row')?.order, ['b', 'a']); assert.equal(bound.nextFocusLeft, undefined);
    assert.equal(registry.getSnapshot(), revision + 1);
    await regionDriver.rerender(); assert.equal(registry.getSnapshot(), revision + 1, 'equal config does not emit a render loop');
    assert.equal(guide.props.onKeyDown, undefined);
  } finally {await targetDriver.unmount(); await regionDriver.unmount(); await outerDriver.unmount();}
});

test('F11 actual target ref keeps one native callback while replacing and cleaning React 19 caller refs', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry; contexts[1]!.current = 'row';
  const host = {nativeTag: 1, requestTVFocus() {}}, calls: string[] = [];
  let ref: React.ForwardedRef<Host> = value => {assert.equal(value, host); calls.push('attach-a'); return () => {calls.push('cleanup-a');};};
  let bound: any;
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'a', ref});}); await driver.mount();
  const nativeRef = bound.ref, cleanup = nativeRef(host);
  try {
    ref = value => {assert.equal(value, host); calls.push('attach-b'); return () => {calls.push('cleanup-b');};}; await driver.rerender();
    assert.equal(bound.ref, nativeRef, 'Reanimated sees a stable native ref across consumer replacements');
    assert.deepEqual(calls, ['attach-a', 'cleanup-a', 'attach-b']);
    cleanup(); assert.deepEqual(calls, ['attach-a', 'cleanup-a', 'attach-b', 'cleanup-b']);
    assert.equal(registry.child({regionId: 'row', childId: 'a'}), undefined);
  } finally {await driver.unmount();}
  assert.deepEqual(calls, ['attach-a', 'cleanup-a', 'attach-b', 'cleanup-b']);
});

test('F11 guide forwards its real host and honors ref cleanup on replacement and unmount', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry(); contexts[0]!.current = registry;
  const calls: string[] = [], host = {nativeTag: 2, requestTVFocus() {}, setDestinations() {}};
  let ref: React.ForwardedRef<any> = value => {assert.equal(value, host); calls.push('attach'); return () => {calls.push('cleanup');};};
  let outer: any, guide: any;
  const outerDriver = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'menu', children: null}, ref);}); await outerDriver.mount();
  const driver = createFabricHookHost(() => {guide = outer.type.render(outer.props, outer.props.ref);}); await driver.mount();
  guide.props.ref(host);
  try {
    ref = {current: null}; await outerDriver.rerender(); await driver.rerender(); assert.deepEqual(calls, ['attach', 'cleanup']); assert.equal(ref.current, host);
  } finally {await driver.unmount(); await outerDriver.unmount();}
  assert.equal(ref.current, null); assert.equal(registry.host('menu'), undefined);
});

test('F-HOME-63 shared native boundary retries data once per Right stroke only on actual failed tail', async () => {
  const registry = registryModule.createFocusRegistry(); let listener: ((event: any) => void) | undefined, removed = 0, retries = 0;
  registry.configure({id: 'row', order: ['a', 'b']});
  registry.attach({regionId: 'row', childId: 'b'}, {nativeTag: 17, requestTVFocus() {throw new Error('Retry must not select a target');}} as Host);
  const mod = await screenModule(new URL('../src-next/kit/focus/page-boundary.ts', import.meta.url), {
    '../../platform/tv-key-adapter': {createTVKeyAdapter}, '../../platform/tv-key-source': {tvKeySource: 'native'},
    react: {...React, default: React}, 'react-native': {findNodeHandle: (host: Host) => host.nativeTag,
      TVEventHandler: {addListener: (value: typeof listener) => {listener = value; return {remove() {listener = undefined; removed++;}};}}},
  });
  let page = {waitingId: 'cursor', hasMore: true, failed: true, loading: false, requestNext: () => {retries++;}};
  const driver = createFabricHookHost(() => {mod.useRowPageBoundary(true, registry, 'row', 'b', page);}); await driver.mount();
  try {
    registry.didFocus({regionId: 'row', childId: 'a'}); listener!({eventType: 'right', eventKeyAction: 0}); listener!({eventType: 'right', eventKeyAction: 1}); assert.equal(retries, 0);
    registry.didFocus({regionId: 'row', childId: 'b'});
    listener!({eventType: 'right', eventKeyAction: 0, tag: 18}); listener!({eventType: 'right', eventKeyAction: 1}); assert.equal(retries, 0);
    listener!({eventType: 'right', eventKeyAction: 0, tag: 17}); listener!({eventType: 'right', eventKeyAction: 0, tag: 17}); listener!({eventType: 'right', eventKeyAction: 1}); assert.equal(retries, 1);
    listener!({eventType: 'right', eventKeyAction: 0, tag: 17}); listener!({eventType: 'right', eventKeyAction: 1}); assert.equal(retries, 2);
    page = {...page, loading: true}; await driver.rerender(); assert.equal(listener, undefined); assert.equal(removed, 1);
    page = {...page, loading: false}; await driver.rerender(); listener!({eventType: 'right', eventKeyAction: 0, tag: 17}); assert.equal(retries, 3, 'same failed cursor can be retried after another failure');
  } finally {await driver.unmount();}
  assert.equal(removed, 2);
});

test('opted-in cell bindings resolve semantic first-column and short-row destinations on real native hosts', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry; contexts[1]!.current = 'grid';
  contexts[2]!.current = {focusId: 'last', cell: {index: 10}};
  registry.configure({id: 'grid', grid: {columns: 4, count: 11}, edges: {left: 'keyboard'}});
  registry.attachRegion('keyboard', {nativeTag: 20, requestTVFocus() {}} as Host);
  const previous = {nativeTag: 7, requestTVFocus() {}} as Host;
  registry.attach({regionId: 'grid', childId: 'previous'}, previous, {}, {index: 7});
  registry.didFocus({regionId: 'grid', childId: 'previous'});
  let bound: any;
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({});}); await driver.mount();
  try {
    bound.ref({nativeTag: 10, requestTVFocus() {}}); await driver.flush(); bound.onFocus(); await driver.flush();
    assert.equal(bound.nextFocusUp, 7, 'native Up restores the column before the short row');
    assert.equal(bound.nextFocusRight, 10, 'the native host owns the true-end stop');
    contexts[2]!.current = {focusId: 'first-column', cell: {index: 8}}; await driver.rerender();
    assert.equal(bound.nextFocusLeft, 20, 'Left on a later first-column cell reaches the keyboard region');
    const before = registry.getSnapshot();
    contexts[2]!.current = {focusId: 'first-column', cell: {index: 8}}; await driver.rerender();
    assert.equal(registry.getSnapshot(), before, 'equal inline descriptors do not detach or republish the native host');
  } finally {await driver.unmount();}
});

test('a guide that was disabled and is enabled again sends its destination anew', async () => {
  const {mod, contexts} = await focusModule(), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  registry.attach({regionId: 'row', childId: 'a'}, {nativeTag: 101, requestTVFocus() {}} as Host);
  let enabled = true, outer: any, native: any;
  const root = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'row', order: ['a'], enabled, children: null}, null);}); await root.mount();
  const host = createFabricHookHost(() => {native = outer.type.render(outer.props, null);}); await host.mount();
  const sent: number[][] = [];
  try {
    native.props.ref({nativeTag: 201, requestTVFocus() {}, setDestinations: (handles: number[]) => sent.push(handles)}); await host.flush();
    assert.deepEqual(sent, [[101]]);
    // The native guide drops its destinations when it is disabled; enabling it must send them again.
    enabled = false; await root.rerender(); await host.rerender();
    enabled = true; await root.rerender(); await host.rerender();
    assert.equal(sent.at(-1)?.[0], 101);
    assert.ok(sent.length >= 3, 'a send after each enabled change');
  } finally {native.props.ref(null); await host.unmount(); await root.unmount();}
});

test('touch (!isTV) FocusRegion and useFocusTarget perform zero registry work, subscriptions, or native handles', async () => {
  const {mod, contexts, findNodeCalls} = await focusModule(false);
  const registryCalls: string[] = [];
  const spyRegistry = new Proxy({}, {
    get(_target, prop) {
      return (..._args: unknown[]) => {registryCalls.push(String(prop)); throw new Error(`unexpected touch registry call: ${String(prop)}`);};
    },
  });
  contexts[0]!.current = spyRegistry;
  let regionEl: any;
  const forwardedRegion = {current: null as any};
  const regionDriver = createFabricHookHost(() => {
    regionEl = mod.FocusRegion.render({id: 'touch-row', orientation: 'horizontal', order: ['a', 'b'], edges: {left: 'rail'}, testID: 'row-view', style: {flex: 1}, children: 'content'}, forwardedRegion);
  });
  await regionDriver.mount();
  try {
    assert.equal(regionEl.type, 'View', 'touch FocusRegion renders a plain View directly without TVFocusGuideView or Region');
    assert.equal(regionEl.props.testID, 'row-view');
    assert.equal(regionEl.props.ref ?? regionEl.ref, forwardedRegion);
    assert.equal(regionEl.props.orientation, undefined, 'focus config props do not leak onto View');
    assert.equal(regionEl.props.edges, undefined);
    assert.deepEqual(registryCalls, []);
    assert.equal(findNodeCalls(), 0);
  } finally {await regionDriver.unmount();}

  const withinEvents: Array<[boolean, unknown]> = [];
  let scrollRowCalls = 0, focusRequests = 0;
  contexts[1]!.current = 'touch-row';
  contexts[2]!.current = {focusId: 'a', cell: {index: 0}, waiting: true};
  contexts[3]!.current = () => {scrollRowCalls++;};
  contexts[4]!.current = (focused: boolean, host: unknown) => withinEvents.push([focused, host]);
  contexts[5]!.current = 'a';
  const forwarded = {current: null as Host | null};
  const actual = {nativeTag: 77, requestTVFocus() {focusRequests++;}};
  let bound: any;
  const targetDriver = createFabricHookHost(() => {
    bound = mod.useFocusTarget({ref: forwarded, preferred: true});
  });
  await targetDriver.mount();
  try {
    bound.ref(actual); await targetDriver.flush();
    assert.equal(forwarded.current, actual, 'ref forwarding stays intact on touch');
    assert.equal(bound.testID, registryModule.focusTestID('touch-row', 'a'), 'stable testID is preserved');
    assert.equal(bound.waiting, true);
    assert.equal(bound.nextFocusLeft, undefined);
    assert.equal(bound.nextFocusRight, undefined);
    assert.equal(bound.nextFocusUp, undefined);
    assert.equal(bound.nextFocusDown, undefined);
    bound.onFocus(); bound.onBlur();
    assert.deepEqual(withinEvents, [[true, actual], [false, actual]], 'FocusWithin still receives focus/blur');
    assert.equal(scrollRowCalls, 0, 'touch does not register TVRow scroll stops');
    assert.equal(focusRequests, 0, 'touch never sends preferred/start TV focus requests');
    assert.deepEqual(registryCalls, [], 'zero registry subscriptions, reads, or mutations on touch');
    assert.equal(findNodeCalls(), 0, 'zero findNodeHandle calls on touch');
  } finally {await targetDriver.unmount();}
});

test('TV preferred start focus requests once without a 30-frame rAF retry loop', async () => {
  const frames: Array<() => void> = [];
  const prevRaf = (globalThis as {requestAnimationFrame?: unknown}).requestAnimationFrame;
  (globalThis as {requestAnimationFrame?: unknown}).requestAnimationFrame = (fn: () => void) => {frames.push(fn); return frames.length;};
  try {
    const {mod, contexts} = await focusModule(true, 'android');
    const registry = registryModule.createFocusRegistry();
    contexts[0]!.current = registry; contexts[1]!.current = 'page';
    let asks = 0;
    const actual = {nativeTag: 55, requestTVFocus() {asks++;}};
    let bound: any;
    const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'start', preferred: true});});
    await driver.mount();
    try {
      // Attach host before preferred flips true.
      bound.ref(actual);
      // Re-mount with preferred already true after host attaches:
      assert.equal(asks, 0, 'no native focus asked before host existed');
    } finally {await driver.unmount();}

    let preferred = false;
    const driver2 = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'start', preferred});});
    await driver2.mount();
    try {
      bound.ref(actual); await driver2.flush();
      frames.length = 0; asks = 0;
      preferred = true; await driver2.rerender();
      assert.equal(asks, 0, 'Android TV defers start focus by one frame via requestStartFocus');
      assert.equal(frames.length, 1, 'exactly one rAF scheduled by afterLayerChange, no polling loop');
      for (let i = 0; i < 35 && frames.length; i++) frames.shift()!();
      assert.equal(asks, 1, 'requested exactly once across 35 frames');
      assert.equal(frames.length, 0, 'no further rAF frames scheduled');
    } finally {await driver2.unmount();}
  } finally {
    registryModule.deferStartFocus(false);
    (globalThis as {requestAnimationFrame?: unknown}).requestAnimationFrame = prevRaf;
  }
});

test('UX-25: entryPolicy=entry FocusRegion disables autoFocus and clears native focusGuide when focus enters while preserving memory regions', async () => {
  const {mod, contexts} = await focusModule(true, 'ios'), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  const filmsNode = {nativeTag: 301, requestTVFocus() {}} as unknown as Host;
  registry.attach({regionId: 'rail', childId: 'films'}, filmsNode);
  const sent: number[][] = [];
  const guide = {nativeTag: 401, requestTVFocus() {}, setDestinations: (handles: number[]) => sent.push(handles)};
  let outer: any, native: any;
  const root = createFabricHookHost(() => {
    outer = mod.FocusRegion.render({id: 'rail', entry: 'films', entryPolicy: 'entry', destinations: [filmsNode], order: ['search', 'films'], children: null}, null);
  });
  await root.mount();
  const host = createFabricHookHost(() => {native = outer.type.render(outer.props, null);});
  await host.mount();
  try {
    native.props.ref(guide); await host.flush();
    assert.equal(native.props.autoFocus, false, 'closed entry region with explicit destinations disables autoFocus');
    assert.deepEqual(native.props.destinations, [filmsNode]);

    // Focus enters the rail on `films` -> FocusRegion sends setDestinations([]) with autoFocus=false and then drops destinations.
    registry.didFocus({regionId: 'rail', childId: 'films'});
    await host.flush();
    assert.deepEqual(sent.at(-1), [], 'entering entryPolicy=entry region clears native destinations');
    assert.equal(native.props.autoFocus, false, 'autoFocus stays false while region owns focus so tvOS removes the focusGuide');
    assert.equal(native.props.destinations, undefined, 'destinations prop clears after native guide removal');
  } finally {
    native.props.ref(null);
    await host.unmount();
    await root.unmount();
  }
});

test('BUG-007 (Android TV): useFocusTarget self-clamps declared boundary stops on single-child, horizontal, and vertical regions without trapping multi-child free regions', async () => {
  const {mod, contexts} = await focusModule(true, 'android'), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  registry.attachRegion('rail', {nativeTag: 201, requestTVFocus() {}} as Host);

  // 1. Single-child region (like Customize Home): stops={down: true, right: true} self-clamps Down and Right while keeping Left -> rail.
  contexts[1]!.current = 'customize';
  registry.configure({id: 'customize', order: ['customize'], edges: {left: 'rail'}, stops: {down: true, right: true}});
  const customizeHost = {nativeTag: 301, requestTVFocus() {}} as Host;
  let bound: any;
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'customize'});});
  await driver.mount();
  try {
    bound.ref(customizeHost); await driver.flush();
    assert.equal(bound.nextFocusLeft, 201, 'Left still targets rail');
    assert.equal(bound.nextFocusDown, 301, 'Down self-clamps on single-child bottom stop');
    assert.equal(bound.nextFocusRight, 301, 'Right self-clamps on single-child right stop');
    assert.equal(bound.nextFocusUp, undefined, 'undeclared Up stays unset');
  } finally {await driver.unmount();}

  // 2. Multi-child free region with stops={down: true} must NOT self-clamp internal items.
  contexts[1]!.current = 'free-multi';
  registry.configure({id: 'free-multi', orientation: 'free', order: ['a', 'b'], stops: {down: true}});
  const freeHost = {nativeTag: 302, requestTVFocus() {}} as Host;
  const freeDriver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'a'});});
  await freeDriver.mount();
  try {
    bound.ref(freeHost); await freeDriver.flush();
    assert.equal(bound.nextFocusDown, undefined, 'multi-child free region preserves internal vertical search');
  } finally {await freeDriver.unmount();}
});

test('BUG-063: tvOS entryPolicy=entry FocusRegion without destinations always sends setDestinations([]) on focus entry even when initial entry handle was null, and Vega skips the tvOS two-commit hold', async () => {
  // 1. tvOS: mount entryPolicy=entry region BEFORE entry child attaches (initial handle=null), then focus enters.
  const {mod: tvosMod, contexts: tvosContexts} = await focusModule(true, 'ios');
  const tvosRegistry = registryModule.createFocusRegistry();
  tvosContexts[0]!.current = tvosRegistry;
  const tvosSent: number[][] = [];
  const tvosGuide = {nativeTag: 501, requestTVFocus() {}, setDestinations: (handles: number[]) => tvosSent.push(handles)};
  let outer: any, native: any;
  const root = createFabricHookHost(() => {
    outer = tvosMod.FocusRegion.render({id: 'watch-panel', hold: true, entry: 'choice-1', entryPolicy: 'entry', children: null}, null);
  });
  await root.mount();
  const host = createFabricHookHost(() => {native = outer.type.render(outer.props, null);});
  await host.mount();
  try {
    native.props.ref(tvosGuide); await host.flush();
    assert.deepEqual(tvosSent, [[]], 'initial mount with unresolved entry sent [] while autoFocus=true');
    assert.equal(native.props.autoFocus, true);
    const choiceNode = {nativeTag: 502, requestTVFocus() {}} as unknown as Host;
    tvosRegistry.attach({regionId: 'watch-panel', childId: 'choice-1'}, choiceNode);
    // Focus arrives directly before a separate non-null destination commit or with null cached handle:
    // reset sent count after entry attaches or test immediate didFocus while handle is still null.
    tvosRegistry.attach({regionId: 'watch-panel', childId: 'choice-1'}, null);
    await host.flush();
    const sentBeforeEnter = tvosSent.length;
    tvosRegistry.didFocus({regionId: 'watch-panel', childId: 'choice-1'});
    await host.flush();
    assert.ok(tvosSent.length > sentBeforeEnter, 'clearingEntryGuide MUST send setDestinations([]) even when previous handle was null so tvOS removes self.focusGuide');
    assert.deepEqual(tvosSent.at(-1), []);
    assert.equal(native.props.autoFocus, false);
    assert.equal(native.props.destinations, undefined);
  } finally {
    native.props.ref(null);
    await host.unmount();
    await root.unmount();
  }

  // 2. Vega Kepler: skips tvOS-only clearingEntryGuide two-commit emptyDestinations hold.
  const {mod: vegaMod, contexts: vegaContexts} = await focusModule(true, 'kepler');
  const vegaRegistry = registryModule.createFocusRegistry();
  vegaContexts[0]!.current = vegaRegistry;
  const vegaGuide = {nativeTag: 601, requestTVFocus() {}, setDestinations() {}};
  let vOuter: any, vNative: any;
  const observedVegaDests: unknown[] = [];
  const vRoot = createFabricHookHost(() => {
    vOuter = vegaMod.FocusRegion.render({id: 'watch-panel', hold: true, entry: 'choice-1', entryPolicy: 'entry', children: null}, null);
  });
  await vRoot.mount();
  const vHost = createFabricHookHost(() => {
    vNative = vOuter.type.render(vOuter.props, null);
    observedVegaDests.push(vNative.props.destinations);
  });
  await vHost.mount();
  try {
    vNative.props.ref(vegaGuide); await vHost.flush();
    vegaRegistry.didFocus({regionId: 'watch-panel', childId: 'choice-1'});
    await vHost.flush();
    assert.ok(observedVegaDests.every(d => d === undefined), 'Vega never receives emptyDestinations prop during entry focus clear');
  } finally {
    vNative.props.ref(null);
    await vHost.unmount();
    await vRoot.unmount();
  }
});

test('Wave 4 Android P1-2: horizontal shelf self-clamps unresolved/disabled vertical edges and bridges to live lower shelf instead of escaping to TVRail', async () => {
  const {mod, contexts} = await focusModule(true, 'android'), registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'row-popular';
  registry.attachRegion('rail', {nativeTag: 201, requestTVFocus() {}} as Host);
  registry.configure({id: 'row-popular', orientation: 'horizontal', order: ['card-0'], edges: {left: 'rail', down: 'row-recent'}});
  const card0 = {nativeTag: 301, requestTVFocus() {}} as Host;
  let bound: any;
  const driver = createFabricHookHost(() => {bound = mod.useFocusTarget({focusId: 'card-0'});});
  await driver.mount();
  try {
    bound.ref(card0); await driver.flush();
    assert.equal(bound.nextFocusLeft, 201, 'Left still targets rail');
    assert.equal(bound.nextFocusDown, 301, 'unmounted lower shelf self-clamps Down on Android TV instead of leaving View.NO_ID to escape to TVRail');

    // Disabled lower shelf with a mounted guide host must NOT be targeted as nextFocusDown.
    registry.configure({id: 'row-recent', orientation: 'horizontal', order: ['r-0'], enabled: false, edges: {down: 'customize'}});
    registry.attachRegion('row-recent', {nativeTag: 401, requestTVFocus() {}} as Host);
    await driver.flush();
    assert.equal(bound.nextFocusDown, 301, 'disabled lower shelf is never targeted; stays self-clamped until enabled or bridged');

    // Once row-recent mounts its enabled leaf, nextFocusDown binds directly to that leaf handle.
    const recentCard = {nativeTag: 402, requestTVFocus() {}} as Host;
    registry.configure({id: 'row-recent', orientation: 'horizontal', order: ['r-0'], enabled: true, edges: {down: 'customize'}});
    registry.attach({regionId: 'row-recent', childId: 'r-0'}, recentCard);
    await driver.flush();
    assert.equal(bound.nextFocusDown, 402, 'enabled lower shelf leaf becomes nextFocusDown target');
  } finally {await driver.unmount();}
});
