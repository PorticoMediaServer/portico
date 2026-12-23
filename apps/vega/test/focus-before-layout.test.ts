/**
 * Focus asked for before Volta knows the view: the request waits for the layout instead of being
 * refused as an invalid tag, so the first press of the remote always has somewhere to start from.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  focusHostWithRetry, noteFocusableTagCommitted, noteFocusableTagDetached, noteFocusableTagLive, resetFocusableTagTracking, resetFocusRecoveryState, seekFocus,
  type KeplerFocusManagerLike, type Member,
} from '../src/shims/focus.tsx';
import {createVegaFabricHarness} from './fabric-harness.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Volta: it focuses views it has laid out, and refuses any other tag. */
function volta(...known: number[]) {
  const views = new Set(known), refused: number[] = [], asked: number[] = [];
  let held: number | undefined;
  const manager = {
    getFocused: () => held,
    focus(tag: number) { asked.push(tag); if (views.has(tag)) held = tag; else refused.push(tag); },
    blur() { held = undefined; },
  } as KeplerFocusManagerLike;
  return {views, refused, asked, manager, get held() { return held; }};
}
const reset = () => { resetFocusRecoveryState(); resetFocusableTagTracking(); };

test('a request for a control that is not laid out yet lands the moment it is, with no refused call', () => {
  const v = volta();
  try {
    noteFocusableTagLive(41);
    const stop = focusHostWithRetry({_nativeTag: 41}, undefined, v.manager);
    assert.deepEqual(v.asked, []);
    v.views.add(41);
    noteFocusableTagCommitted(41);
    assert.equal(v.held, 41);
    assert.deepEqual(v.refused, []);
    stop();
  } finally { reset(); }
});

test('a control whose layout is never reported is asked for once before the request gives up', async () => {
  const v = volta(42);
  try {
    noteFocusableTagLive(42);
    focusHostWithRetry({_nativeTag: 42}, undefined, v.manager, [5, 15, 30]);
    await sleep(20);
    assert.deepEqual(v.asked, []);
    await sleep(40);
    assert.equal(v.held, 42);
  } finally { reset(); }
});

test('a control that has gone is never asked for, and its request ends', async () => {
  const v = volta();
  let raw = 0;
  try {
    noteFocusableTagDetached(43);
    focusHostWithRetry({_nativeTag: 43}, () => { raw++; }, v.manager, [5]);
    // Unmounted while its request was waiting.
    noteFocusableTagLive(44);
    focusHostWithRetry({_nativeTag: 44}, () => { raw++; }, v.manager, [5, 15]);
    noteFocusableTagDetached(44);
    await sleep(40);
    assert.deepEqual(v.asked, []);
    assert.equal(raw, 0);
  } finally { reset(); }
});

test('a view no control reported (a text input) is asked for at once', () => {
  const v = volta(45);
  try {
    focusHostWithRetry({_nativeTag: 45}, undefined, v.manager);
    assert.equal(v.held, 45);
  } finally { reset(); }
});

test('a guide choosing where focus starts waits for the layout of its choice', async () => {
  const v = volta();
  const h = await createVegaFabricHarness(v.manager, {layout: 'held'});
  try {
    // The harness's own copy of the shim reads its focus manager from the SDK, as the app does.
    const shim = await h.load('../src/shims/focus.tsx', {'./typing': h.typing, './remote-keys': h.remoteKeys}) as {seekFocus: typeof seekFocus; noteFocusableTagLive: typeof noteFocusableTagLive; noteFocusableTagCommitted: typeof noteFocusableTagCommitted};
    shim.noteFocusableTagLive(46);
    const member = {node: () => ({_nativeTag: 46}), open: true, live: true, prefers: false} as Member;
    const stop = shim.seekFocus(() => member, () => v.held === 46);
    await sleep(20);
    assert.deepEqual(v.asked, []);
    v.views.add(46);
    shim.noteFocusableTagCommitted(46);
    assert.equal(v.held, 46);
    assert.deepEqual(v.refused, []);
    stop();
  } finally { await h.dispose(); }
});

test('the first control of a panel that opens holds focus as soon as it is laid out', async () => {
  const v = volta();
  const h = await createVegaFabricHarness(v.manager, {layout: 'held'});
  try {
    await h.render(h.React.createElement(h.TVFocusGuideView, {testID: 'panel', autoFocus: true},
      h.React.createElement(h.Pressable, {testID: 'title', preferredFocus: true}),
      h.React.createElement(h.Pressable, {testID: 'year'})));
    await h.drainFrames();
    const tag = h.tagByTestId.get('title')!;
    assert.deepEqual(v.asked, [], 'nothing is asked of Volta before the layout');
    v.views.add(tag);
    h.pressablePropsByTestId.get('title')!.onLayout({nativeEvent: {layout: {x: 0, y: 0, width: 1, height: 1}}});
    assert.equal(v.held, tag);
    assert.deepEqual(v.refused, []);
  } finally { await h.dispose(); }
});

test('a new ref callback does not make a control that is laid out forget it', async () => {
  const v = volta();
  const links: [number, number, string][] = [];
  const h = await createVegaFabricHarness({...v.manager, setNextFocus: (from: number, to: number, way: string) => { links.push([from, to, way]); }} as KeplerFocusManagerLike);
  try {
    const tree = (down: number | undefined) => h.React.createElement(h.React.Fragment, null,
      // As a screen that passes `ref={node => …}`: another function at each render.
      h.React.createElement(h.Pressable, {testID: 'top', ref: () => {}, nextFocusDown: down}),
      h.React.createElement(h.Pressable, {testID: 'bottom'}));
    await h.render(tree(undefined));
    await h.drainFrames();
    const top = h.tagByTestId.get('top')!, bottom = h.tagByTestId.get('bottom')!;
    v.views.add(top);
    await h.render(tree(bottom));
    await h.drainFrames();
    assert.ok(links.some(([from, to, way]) => from === top && to === bottom && way === 'down'), 'its direction links are still written');
    (h.hostsByTag.get(top) as {requestTVFocus(): void}).requestTVFocus();
    assert.equal(v.held, top, 'and focus lands on it at once');
  } finally { await h.dispose(); }
});
