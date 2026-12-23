/**
 * Focus handed from one place to another: a panel that opens, a panel that closes, a page that is
 * uncovered. On Vega the request for it is dropped without a word whenever the native side is not
 * ready, so each test plays a Volta that is not ready in the way the device was seen to be.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type {KeplerFocusManagerLike} from '../src/shims/focus.tsx';
import {createVegaFabricHarness} from './fabric-harness.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Harness = Awaited<ReturnType<typeof createVegaFabricHarness>>;

/** Volta with a say in each request: `accept` decides, and an accepted one is reported as an event. */
async function screen(accept: (tag: number) => boolean = () => true) {
  const state = {held: undefined as number | undefined, asked: [] as number[], accept, links: [] as [number, number, string][]};
  let h: Harness | undefined;
  const land = (tag: number | undefined) => {
    const before = state.held;
    if (before === tag) return;
    state.held = tag;
    if (before !== undefined) h!.propsByTag.get(before)?.onBlur?.({});
    if (tag !== undefined) h!.propsByTag.get(tag)?.onFocus?.({});
  };
  const manager = {
    getFocused: () => state.held,
    focus(tag: number) { state.asked.push(tag); if (state.accept(tag)) land(tag); },
    blur(tag: number) { if (state.held === tag) land(undefined); },
    setNextFocus(from: number, to: number, way: string) { state.links.push([from, to, way]); },
    clearNextFocus() {},
  } as KeplerFocusManagerLike;
  h = await createVegaFabricHarness(manager);
  const at = h;
  return {
    h: at, state, manager, land,
    tag: (id: string) => at.tagByTestId.get(id)!,
    ask: (id: string) => (at.hostsByTag.get(at.tagByTestId.get(id)!) as {requestTVFocus(): void}).requestTVFocus(),
    key: (eventType: string) => at.remoteKeys.noteRemoteKey({eventType, eventKeyAction: 0}, false),
    props: (id: string) => at.propsByTag.get(at.tagByTestId.get(id)!)!,
    async show(...controls: Record<string, unknown>[]) {
      await at.render(at.React.createElement(at.React.Fragment, null, ...controls.map(props => at.React.createElement(at.Pressable, {key: props.testID as string, ...props} as any))));
      await at.drainFrames();
    },
  };
}

test('a panel takes focus from the control that opened it, though Volta reports that control until the panel has a window', async () => {
  const s = await screen();
  try {
    await s.show({testID: 'sort'}, {testID: 'title'});
    s.land(s.tag('sort'));
    s.key('select');
    // The panel's window does not exist yet: the request is dropped, and focus reads as before.
    let window = false;
    s.state.accept = tag => window && tag === s.tag('title');
    s.ask('title');
    await sleep(60);
    assert.equal(s.state.held, s.tag('sort'));
    window = true;
    await sleep(100);
    assert.equal(s.state.held, s.tag('title'), 'the first press of the remote has somewhere to start from');
  } finally { await s.h.dispose(); }
});

test('the opener of a closed panel is let go of before it is asked for, or Volta sees nothing to change', async () => {
  const s = await screen();
  try {
    await s.show({testID: 'opener'});
    // The main window still has the opener as its focused view; the manager reports no focus.
    let windowHolds: number | undefined = s.tag('opener');
    s.state.accept = tag => { if (windowHolds === tag) return false; windowHolds = tag; return true; };
    const blur = s.manager.blur!;
    (s.manager as {blur: (tag: number) => void}).blur = tag => { if (windowHolds === tag) windowHolds = undefined; blur(tag); };
    s.key('back');
    s.ask('opener');
    await sleep(180);
    assert.equal(s.state.held, s.tag('opener'));
  } finally { await s.h.dispose(); }
});

test('a request outlasts the pause between two re-arm waves and lands with the control\'s own re-arm', async () => {
  const s = await screen(() => false);
  try {
    await s.show({testID: 'card'});
    const {beginRearmWave, endRearmWave, noteFocusableTagRearmed} = s.h.focus;
    const first = {}, second = {};
    beginRearmWave(first);
    s.ask('card');
    noteFocusableTagRearmed(s.tag('card'));
    endRearmWave(first);
    await sleep(900);
    assert.equal(s.state.held, undefined);
    // The page's own wave comes later than every wave that was under way at first.
    beginRearmWave(second);
    s.state.accept = () => true;
    noteFocusableTagRearmed(s.tag('card'));
    assert.equal(s.state.held, s.tag('card'));
    endRearmWave(second);
  } finally { await s.h.dispose(); }
});

test('a control Volta picks by itself does not end the request, and one the viewer moves to does', async () => {
  const s = await screen(() => false);
  try {
    await s.show({testID: 'subtitles'}, {testID: 'pause'});
    s.key('back');
    s.ask('subtitles');
    s.land(s.tag('pause'));
    s.state.accept = () => true;
    await sleep(400);
    assert.equal(s.state.held, s.tag('subtitles'), 'nobody pressed a key: the opener is still owed focus');

    s.state.accept = () => false;
    s.land(undefined);
    s.ask('subtitles');
    s.key('left');
    s.land(s.tag('pause'));
    s.state.accept = () => true;
    await sleep(400);
    assert.equal(s.state.held, s.tag('pause'), 'the viewer went there');
  } finally { await s.h.dispose(); }
});

test('a request that runs out with focus nowhere gives the front screen focus without a key press', async () => {
  const s = await screen(() => false);
  try {
    const {React, TVFocusGuideView, Pressable, focus} = s.h;
    const page = (gone: boolean) => React.createElement(TVFocusGuideView, {testID: 'page', autoFocus: true, focusable: true} as any,
      React.createElement(Pressable, {key: 'continue', testID: 'continue'} as any),
      gone ? null : React.createElement(Pressable, {key: 'old', testID: 'old'} as any));
    await s.h.render(page(false));
    await s.h.drainFrames();
    // Past the page's own attempts as it appeared.
    await sleep(1000);
    focus.focusHostWithRetry(s.h.hostsByTag.get(s.tag('old')), undefined, s.manager, [10, 30]);
    s.state.accept = tag => tag === s.tag('continue');
    await sleep(120);
    assert.equal(s.state.held, s.tag('continue'));
  } finally { await s.h.dispose(); }
});

test('a preference that turns on because focus came back does not take it from the opener', async () => {
  const s = await screen();
  try {
    const controls = (prefers: boolean) => [{testID: 'pause', preferredFocus: prefers}, {testID: 'subtitles'}] as const;
    await s.show(...controls(false));
    s.key('back');
    s.ask('subtitles');
    assert.equal(s.state.held, s.tag('subtitles'));
    // Play/Pause prefers focus while no control is owed it: that is now.
    await s.show(...controls(true));
    // The shared control makes the same request for itself.
    await sleep(60);
    assert.equal(s.state.held, s.tag('subtitles'), 'focus stays on the button that opened the panel');

    // After a press of the remote the same change is a new wish.
    await s.show(...controls(false));
    s.key('select');
    await s.show(...controls(true));
    assert.equal(s.state.held, s.tag('pause'));
  } finally { await s.h.dispose(); }
});

test('a request made through the control itself yields with its preference, and only then', async () => {
  const s = await screen();
  try {
    await s.show({testID: 'pause'}, {testID: 'subtitles'});
    s.key('back');
    s.ask('subtitles');
    await s.h.render(s.h.React.createElement(s.h.React.Fragment, null,
      s.h.React.createElement(s.h.Pressable, {key: 'pause', testID: 'pause', preferredFocus: true} as any),
      s.h.React.createElement(s.h.Pressable, {key: 'subtitles', testID: 'subtitles'} as any)));
    // On the next frame, as `requestStartFocus` does.
    s.ask('pause');
    assert.equal(s.state.held, s.tag('subtitles'));
    await s.h.drainFrames();
    s.ask('pause');
    assert.equal(s.state.held, s.tag('pause'), 'asked for by name later, it takes focus');
  } finally { await s.h.dispose(); }
});

test('a control that appears with a preference takes focus', async () => {
  const s = await screen();
  try {
    await s.show({testID: 'card'});
    s.ask('card');
    await s.show({testID: 'card'}, {testID: 'play', preferredFocus: true});
    assert.equal(s.state.held, s.tag('play'));
  } finally { await s.h.dispose(); }
});

test('a control that becomes enabled can be reached from above, and takes focus if it prefers to', async () => {
  const s = await screen();
  try {
    // As the shared focus region does: a disabled control has no handle to aim at.
    const page = (enabled: boolean) => [{testID: 'address', nextFocusDown: enabled ? s.tag('continue') : undefined}, {testID: 'continue', disabled: !enabled, focusable: enabled}];
    await s.show(...page(false));
    s.land(s.tag('address'));
    s.state.links.length = 0;
    const sentAfterRearm: typeof s.state.links = [];
    const setNextFocus = s.manager.setNextFocus!;
    (s.manager as {setNextFocus: typeof setNextFocus}).setNextFocus = (from, to, way) => {
      const writes = s.h.propWrites.filter(write => write.id === 'continue').map(write => write.focusable);
      if (writes.slice(-3).join() === 'true,false,true') sentAfterRearm.push([from, to, way]);
    };
    await s.show(...page(true));
    // The link is dropped while Volta cannot focus the target, and nobody gives `address` focus again.
    const sent = sentAfterRearm.filter(([from, to, way]) => from === s.tag('address') && to === s.tag('continue') && way === 'down');
    assert.ok(sent.length > 0, 'the link is sent once more when the target can be focused');
    assert.equal(s.props('address').nextFocusDown, s.tag('continue'));
    assert.equal(s.props('continue').focusable, true, 're-armed after it was enabled');

    await s.show({testID: 'address'}, {testID: 'continue', disabled: true, focusable: false, preferredFocus: true});
    s.key('select');
    await s.show({testID: 'address'}, {testID: 'continue', preferredFocus: true});
    assert.equal(s.state.held, s.tag('continue'));
  } finally { await s.h.dispose(); }
});

test('a guide whose caller never says it is focusable is not left blocked by its own re-arm', async () => {
  // Nothing in it has focus: a guide that holds focus is not re-armed.
  const s = await screen(() => false);
  try {
    const {React, TVFocusGuideView, Pressable} = s.h;
    const page = (covered: boolean) => React.createElement(TVFocusGuideView, {testID: 'page', autoFocus: true, focusable: !covered} as any,
      React.createElement(TVFocusGuideView, {testID: 'buttons', autoFocus: true, destinations: []} as any,
        React.createElement(Pressable, {testID: 'continue'} as any)),
      React.createElement(TVFocusGuideView, {testID: 'rows', trapFocusDown: true} as any,
        React.createElement(Pressable, {testID: 'card'} as any)));
    await s.h.render(page(true));
    await s.h.drainFrames();
    await s.h.render(page(false));
    await s.h.drainFrames();
    const writes = (id: string) => s.h.propWrites.filter(write => write.id === id).map(write => write.focusable);
    assert.ok(writes('buttons').includes(false), 're-armed with the page');
    // Unset is not the same as `true` to the native guide once it has been `false`.
    assert.equal(writes('buttons').at(-1), true);
    assert.equal(writes('rows').at(-1), undefined, 'a view that only traps focus is not made a place to stop');
  } finally { await s.h.dispose(); }
});

/** What the SDK's `Pressable` calls for one press of Select, as its own timer and events order them. */
function select(props: Record<string, any>, {longPressRuns = false} = {}) {
  props.onPressIn({});
  if (longPressRuns) props.onLongPress({});
  return () => { props.onPressOut({}); if (!longPressRuns) props.onPress({}); };
}

test('Select right after Back does nothing to the control that was behind the rail', async () => {
  const s = await screen();
  const did: string[] = [];
  try {
    await s.show({testID: 'card', onPress: () => did.push('open'), onLongPress: () => did.push('options'), onPressIn: () => did.push('in')});
    s.key('back');
    s.land(s.tag('card'));
    const release = select(s.props('card'));
    // Held on or reported late, it is still that press.
    s.props('card').onLongPress({});
    release();
    assert.deepEqual(did, []);
    await sleep(320);
    select(s.props('card'))();
    assert.deepEqual(did, ['in', 'open'], 'the next one is the viewer\'s answer to what is on the screen');
  } finally { await s.h.dispose(); }
});

test('Select waits for focus to arrive after Back, and never longer than a second', async t => {
  const s = await screen();
  let opened = 0;
  try {
    await s.show({testID: 'card', onPress: () => { opened++; }});
    t.mock.timers.enable({apis: ['Date'], now: 50_000});
    s.key('back');
    t.mock.timers.tick(600);
    s.land(s.tag('card'));
    t.mock.timers.tick(100);
    select(s.props('card'))();
    await sleep(0);
    assert.equal(opened, 0, 'focus had only just come back');
    t.mock.timers.tick(150);
    select(s.props('card'))();
    assert.equal(opened, 1);
    s.key('back');
    s.land(undefined);
    t.mock.timers.tick(990);
    s.land(s.tag('card'));
    t.mock.timers.tick(20);
    select(s.props('card'))();
    assert.equal(opened, 2);
    // The keyboard's Back is not the screen's.
    s.h.remoteKeys.noteRemoteKey({eventType: 'back', eventKeyAction: 0}, true);
    select(s.props('card'))();
    assert.equal(opened, 3);
  } finally { t.mock.timers.reset(); await s.h.dispose(); }
});

test('a short press is not a long one because the app was busy when it was released', async t => {
  const s = await screen();
  const did: string[] = [];
  try {
    await s.show({testID: 'card', onPress: () => did.push('open'), onLongPress: () => did.push('options')});
    t.mock.timers.enable({apis: ['Date'], now: 50_000});
    // The app is busy for 900 ms: the SDK's timer runs first, the release behind it.
    s.props('card').onPressIn({});
    t.mock.timers.tick(900);
    s.props('card').onLongPress({});
    s.props('card').onPressOut({});
    await sleep(120);
    assert.deepEqual(did, ['open']);
    // Held all along: no release comes.
    s.props('card').onPressIn({});
    t.mock.timers.tick(900);
    s.props('card').onLongPress({});
    await sleep(120);
    assert.deepEqual(did, ['open', 'options']);
    s.props('card').onPressOut({});
    // On time: at once.
    s.props('card').onPressIn({});
    t.mock.timers.tick(505);
    s.props('card').onLongPress({});
    assert.deepEqual(did, ['open', 'options', 'options']);
  } finally { t.mock.timers.reset(); await s.h.dispose(); }
});

test('a control that loses focus with Select down does not take the key for held', async () => {
  const s = await screen();
  const did: string[] = [];
  try {
    await s.show({testID: 'card', onPress: () => did.push('open'), onLongPress: () => did.push('options')}, {testID: 'rail'});
    s.land(s.tag('card'));
    s.props('card').onPressIn({});
    s.land(s.tag('rail'));
    // The release went to the rail, so the card's timer runs out.
    s.props('card').onLongPress({});
    assert.deepEqual(did, []);
    s.land(s.tag('card'));
    s.props('card').onPressIn({});
    s.props('card').onLongPress({});
    assert.deepEqual(did, ['options'], 'held on the control, it is a long press');
  } finally { await s.h.dispose(); }
});

test('a press on a screen that listens to no keys still finds focus that is nowhere', async () => {
  const s = await screen();
  try {
    const {React, Pressable} = s.h;
    let hear: ((event: {eventType: string; eventKeyAction: number}) => void) | undefined;
    const menu: unknown[] = [];
    const {MenuKey} = await s.h.load('../src/shims/menu-key.tsx', {
      '@amazon-devices/react-native-kepler': {useTVEventHandler: (handler: typeof hear) => { hear = handler; }},
      '../overrides/native-next/platform/menu-key': {dispatchMenuKey: (event: unknown) => { menu.push(event); }},
      './focus': s.h.focus, './typing': s.h.typing, './remote-keys': s.h.remoteKeys,
    });
    await s.h.render(React.createElement(React.Fragment, null, React.createElement(MenuKey),
      React.createElement(Pressable, {testID: 'sign-in'} as any)));
    await s.h.drainFrames();
    assert.equal(s.state.held, undefined);
    hear!({eventType: 'select', eventKeyAction: 0});
    assert.equal(menu.length, 1, 'the Menu key is still passed on');
    await sleep(450);
    assert.equal(s.state.held, s.tag('sign-in'));
  } finally { await s.h.dispose(); }
});
