import test from 'node:test';
import assert from 'node:assert/strict';
import {afterLayerChange, createFocusRegistry, deferStartFocus, requestStartFocus} from '../src-next/kit/focus/registry.ts';
import {createTVLayerStack, LAYER_FOCUS_CONFIRM_MS, tvLayerSpecs, tvRouteLayerKeys} from '../src-next/kit/focus/layer-stack.ts';
import {holdTVPageModal, provideTVPage, tvPageModal} from '../src-next/kit/focus/tv-page-modal.ts';
import {tvFocusKit} from './helpers/tv-focus-kit.mjs';
import {tvRefusedPage} from './helpers/tv-refused-page.mjs';

// One stack owns which full-screen TV layer is on top, what it covers, and where
// focus goes when a layer opens over another or closes. Pure behaviour first, then D-pad sequences through the
// fake native focus engine with the real CoveredLayer, registry and Focusable.

function clock() {
  const timers = new Map<number, () => void>(); let next = 0;
  return {later: (run: () => void) => {timers.set(++next, run); return next;}, cancel: (id: unknown) => {timers.delete(id as number);},
    fire: () => {for (const [id, run] of [...timers]) {timers.delete(id); run();}}, size: () => timers.size};
}
const host = (log: string[], name: string, onFocus?: () => void) => ({requestTVFocus() {log.push(name); onFocus?.();}});

test('pushing a layer keeps the covered layer\'s focus and claims focus into the new one once, then as elements attach', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'grid', childId: 'blade-runner'};
  registry.configure({id: 'grid', order: ['blade-runner']}); registry.attach(card, host(log, 'card', () => registry.didFocus(card)));
  registry.didFocus(card);
  stack.sync([{key: 'page', host: () => host(log, 'page-layer')}]);
  assert.deepEqual(log, [], 'the first layer is the starting state: nothing claims');
  stack.sync([{key: 'page'}, {key: 'route:1', host: () => host(log, 'route-layer')}]);
  assert.equal(stack.top(), 'route:1');
  assert.deepEqual(stack.opener('page'), {...registry.capture(), order: ['blade-runner']});
  assert.equal(registry.isRegionActive('grid'), true, 'the opener is retained while covered');
  assert.deepEqual(log, ['route-layer']);
  const play = {regionId: 'title.actions', childId: 'play'};
  registry.configure({id: 'title.actions', order: ['play']}); registry.attach(play, host(log, 'play'));
  assert.deepEqual(log, ['route-layer', 'route-layer', 'route-layer'], 'asked again as the route\'s elements attach (configure, attach)');
  registry.didFocus(play);
  registry.configure({id: 'title.more', order: ['more']});
  assert.equal(log.length, 3, 'focus moved into the route: the claim is over');
  assert.equal(time.size(), 0, 'and its deadline is cancelled');
});

test('Android TV: focus dropped on the side rail as a route covers the page is not the route taking focus; it is claimed again', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time, undefined, focus => focus.regionId === 'rail');
  const card = {regionId: 'grid', childId: 'walk-show'}, rail = {regionId: 'rail', childId: 'shows'}, play = {regionId: 'title.actions', childId: 'play'};
  registry.configure({id: 'grid', order: ['walk-show']}); registry.attach(card, host(log, 'card'));
  registry.configure({id: 'rail', order: ['shows']}); registry.attach(rail, host(log, 'rail'));
  registry.didFocus(card);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]);
  stack.sync([page, {key: 'route:1', host: () => host(log, 'route-layer')}]);
  assert.deepEqual(log, ['route-layer']);
  // The page's layer blocks its descendants before the route can take focus: recovery puts it on the rail.
  registry.didFocus(rail);
  assert.deepEqual(log, ['route-layer', 'route-layer'], 'a landing on the rail is not done: the route is asked again');
  registry.configure({id: 'title.actions', order: ['play']}); registry.attach(play, host(log, 'play'));
  registry.didFocus(play);
  const asked = log.length;
  registry.configure({id: 'title.more', order: ['more']});
  assert.equal(log.length, asked, 'focus is in the route now: the claim is over');
  assert.equal(time.size(), 0);
  // Still on the rail at the deadline: one more ask.
  stack.sync([page]); stack.sync([page, {key: 'route:2', host: () => host(log, 'route-layer-2')}]);
  registry.didFocus(rail); log.length = 0;
  time.fire();
  assert.deepEqual(log, ['route-layer-2'], 'at the deadline a layer whose focus is still on the rail asks once more');
});

test('a route whose page asked for its own start is claimed on that control, and a sent claim is not repeated on every change', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time, undefined, focus => focus.regionId === 'rail');
  const card = {regionId: 'grid', childId: 'film'};
  registry.configure({id: 'grid', order: ['film']}); registry.attach(card, host(log, 'card', () => registry.didFocus(card)));
  registry.didFocus(card);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  registry.notePreferred(host(log, 'old-play')); // the page's own start, asked as it mounted
  stack.sync([page]);
  stack.sync([page, {key: 'route:0', host: () => host(log, 'route-layer-0')}]);
  assert.deepEqual(log, ['route-layer-0'], 'a start asked before the layer change is the old page\'s: the host is asked');
  stack.sync([page]); log.length = 0;
  // The new page's Play asks for itself in the commit that pushes its route (children's effects run first).
  registry.notePreferred(host(log, 'play'));
  stack.sync([page, {key: 'route:1', host: () => host(log, 'route-layer')}]);
  assert.deepEqual(log, ['play'], 'the claim asks the page\'s own start, not the layer host (on tvOS that lands on what the layer remembered)');
  registry.configure({id: 'title.actions', order: ['play', 'more']});
  registry.configure({id: 'title.related', order: ['cast']});
  assert.deepEqual(log, ['play'], 'a sent claim is not repeated as the page\'s regions configure');
});

test('popping a layer returns the exact opener, waiting while it is not attached, then falls back once at the deadline', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'grid', childId: 'blade-runner'}, sort = {regionId: 'toolbar', childId: 'sort'};
  registry.configure({id: 'toolbar', order: ['sort']}); registry.attach(sort, host(log, 'sort', () => registry.didFocus(sort)));
  const grid = (enabled: boolean) => registry.configure({id: 'grid', order: ['blade-runner'], neighbors: {previous: 'toolbar'}, enabled});
  grid(true); registry.attach(card, host(log, 'card', () => registry.didFocus(card)));
  registry.didFocus(card);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]); stack.sync([page, {key: 'route:1'}]);
  grid(false);
  stack.sync([page]);
  assert.deepEqual(log, [], 'the card is re-enabling: wait, do not land on the toolbar');
  grid(true);
  assert.deepEqual(log, ['card'], 'asked as soon as it is back');
  assert.equal(time.size(), 0);
  // Never comes back: one fallback at the deadline (its region's neighbour).
  stack.sync([page, {key: 'route:2'}]); grid(false); log.length = 0;
  stack.sync([page]);
  time.fire();
  assert.deepEqual(log, ['sort']);
});

test('a layer that is not on top leaving changes nothing; the top leaving returns to the next one down', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'row', childId: 'card'};
  registry.configure({id: 'row', order: ['card']}); registry.attach(card, host(log, 'card', () => registry.didFocus(card)));
  registry.didFocus(card);
  stack.sync([{key: 'page'}]); stack.sync([{key: 'page'}, {key: 'player'}]); stack.sync([{key: 'page'}, {key: 'player'}, {key: 'listening'}]);
  registry.didBlur(card);
  stack.sync([{key: 'page'}, {key: 'listening'}]);
  assert.deepEqual(log, [], 'the player folding under the listening screen is not a return');
  stack.sync([{key: 'page'}]);
  assert.deepEqual(log, ['card'], 'the listening screen closing returns the page its card');
});

test('focus in an overlay when a layer opens: the covered layer is owed the overlay\'s opener, not the overlay control', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const programme = {regionId: 'guide', childId: 'programme-2'}, watch = {regionId: 'panel', childId: 'watch'};
  registry.configure({id: 'guide', order: ['programme-2']}); registry.attach(programme, host(log, 'programme', () => registry.didFocus(programme)));
  registry.didFocus(programme);
  registry.configure({id: 'panel', order: ['watch']}); registry.registerReturn('panel', registry.capture()); registry.attach(watch, host(log, 'watch'));
  registry.didFocus(watch);
  stack.sync([{key: 'page'}, {key: 'route:live'}]);
  stack.sync([{key: 'page'}, {key: 'route:live'}, {key: 'route:channel'}]);
  assert.equal(stack.opener('route:live')?.childId, 'programme-2');
  registry.attach(watch, null);
  stack.sync([{key: 'page'}, {key: 'route:live'}]);
  assert.deepEqual(log, ['programme']);
});

test('focus in a sub-region of an overlay (a programme panel\'s Watch live) still owes the covered layer the panel\'s opener', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const programme = {regionId: 'guide', childId: 'programme-2'}, watch = {regionId: 'panel.actions', childId: 'watch'};
  registry.configure({id: 'guide', order: ['programme-2']}); registry.attach(programme, host(log, 'programme', () => registry.didFocus(programme)));
  registry.didFocus(programme);
  registry.configure({id: 'panel', order: []}); registry.registerReturn('panel', registry.capture());
  registry.configure({id: 'panel.actions', parent: 'panel', order: ['watch']}); registry.attach(watch, host(log, 'watch'));
  registry.didFocus(watch);
  stack.sync([{key: 'page'}]); stack.sync([{key: 'page'}, {key: 'player'}]);
  assert.equal(stack.opener('page')?.childId, 'programme-2');
});

test('a restore is not ended by the platform putting focus on the layer\'s first control; it lands on the element it is owed', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'grid', childId: 'card'}, picker = {regionId: 'toolbar', childId: 'source'};
  let blocked = true;
  registry.configure({id: 'toolbar', order: ['source']}); registry.attach(picker, host(log, 'source', () => registry.didFocus(picker)));
  registry.configure({id: 'grid', order: ['card']}); registry.attach(card, host(log, 'card', () => {if (!blocked) registry.didFocus(card);}));
  registry.didFocus(card);
  stack.sync([{key: 'page'}]); stack.sync([{key: 'page'}, {key: 'player'}]);
  const pause = {regionId: 'player.transport', childId: 'pause'};
  registry.configure({id: 'player.transport', order: ['pause']}); registry.attach(pause, host(log, 'pause')); registry.didFocus(pause);
  log.length = 0;
  registry.attach(pause, null);
  stack.sync([{key: 'page'}]);
  assert.ok(log.length > 0 && log.every(name => name === 'card'), 'only the card is asked for, while the page is still blocked under the leaving player');
  blocked = false;
  registry.didFocus(picker);
  assert.deepEqual(registry.capture()?.childId, 'card', 'Android\'s recovery onto the first control does not end the restore');
  assert.equal(time.size(), 0);
});

test('after the deadline fallback runs, no late listener remains to hijack focus on later moves', () => {
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const cell = {regionId: 'grid', childId: 'cell'}, picker = {regionId: 'toolbar', childId: 'source'};
  let blocked = true;
  registry.configure({id: 'toolbar', order: ['source']}); registry.attach(picker, host(log, 'source', () => registry.didFocus(picker)));
  registry.configure({id: 'grid', order: ['cell']}); registry.attach(cell, host(log, 'cell', () => {if (!blocked) registry.didFocus(cell);}));
  registry.didFocus(cell);
  stack.sync([{key: 'page'}]); stack.sync([{key: 'page'}, {key: 'player'}]);
  const pause = {regionId: 'player.transport', childId: 'pause'};
  registry.configure({id: 'player.transport', order: ['pause']}); registry.attach(pause, host(log, 'pause')); registry.didFocus(pause);
  registry.attach(pause, null);
  stack.sync([{key: 'page'}]);
  time.fire();
  assert.equal(time.size(), 0, 'no post-deadline late-restore timer is scheduled');
  blocked = false; log.length = 0;
  registry.didFocus(picker);
  assert.equal(registry.capture()?.childId, 'source', 'focus stays where the user or platform moved it');
  assert.deepEqual(log, [], 'no late listener hijacks focus back to the expired opener');
});

test('the shell derives one layer per route occurrence above the page, then the player and the listening screen', () => {
  const navigation = (stack: any[]) => ({subscribe: () => () => {}, getSnapshot: () => ({route: stack.at(-1).route, revision: 0, authority: {} as any}), presentationStack: () => stack});
  const home = {occurrence: '0', route: {kind: 'shell', destination: {kind: 'home'}}};
  assert.equal(tvRouteLayerKeys(navigation([home]) as any), '[]');
  assert.equal(tvRouteLayerKeys(navigation([home, {occurrence: '3', route: {kind: 'title'}}, {occurrence: '4', route: {kind: 'person'}}]) as any), '["route:3","route:4"]');
  assert.equal(tvRouteLayerKeys(navigation([{occurrence: '1', route: {kind: 'title'}}, {occurrence: '2', route: {kind: 'shell', destination: {kind: 'saved'}}}]) as any), '[]',
    'routes under a later page are not over it');
  const specs = tvLayerSpecs(['route:3'], true, true, () => null, () => null);
  assert.deepEqual(specs.map(spec => spec.key), ['page', 'route:3', 'player', 'listening']);
  assert.equal(specs[2]!.host, undefined, 'the player claims focus itself');
  assert.equal(specs[3]!.host, undefined);
  assert.equal(specs[3]!.claim!(), false, 'no listening screen provides its claim: nothing is asked');
});

test('the listening screen says which control it opens on; the stack asks it when the layer goes on top, then as elements attach, then stops', async () => {
  const {provideTVLayerClaim} = await import('../src-next/kit/focus/layer-stack.ts');
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'album', childId: 'play'};
  registry.configure({id: 'album', order: ['play']}); registry.attach(card, host(log, 'album-play', () => registry.didFocus(card)));
  registry.didFocus(card);
  let attached = false;
  const release = provideTVLayerClaim('listening', () => {log.push('claim'); return attached;});
  try {
    stack.sync(tvLayerSpecs([], false, false, () => host(log, 'page-layer'), () => null));
    stack.sync(tvLayerSpecs([], false, true, () => host(log, 'page-layer'), () => null));
    assert.equal(stack.top(), 'listening');
    assert.deepEqual(stack.opener('page')?.childId, 'play', 'the album keeps where focus was');
    assert.deepEqual(log, ['claim'], 'asked once as it goes on top, not the page host');
    const toggle = {regionId: 'listening.transport', childId: 'toggle'};
    registry.configure({id: 'listening.transport', order: ['toggle']});
    assert.deepEqual(log, ['claim', 'claim'], 'asked again as its views attach');
    attached = true; registry.attach(toggle, host(log, 'toggle')); registry.didFocus(toggle);
    const before = log.length;
    registry.configure({id: 'listening.queue', order: ['row']});
    assert.equal(log.length, before, 'focus is inside: the claim is over');
    assert.equal(time.size(), 0);
    stack.sync(tvLayerSpecs([], false, false, () => host(log, 'page-layer'), () => null));
    assert.deepEqual(registry.capture() && {regionId: registry.capture()!.regionId, childId: registry.capture()!.childId}, card, 'closing it returns the album\'s Play');
  } finally {release(); stack.dispose();}
  assert.equal(tvLayerSpecs([], false, true, () => null, () => null)[1]!.claim!(), false, 'a released claim is gone');
});

test('a listening screen still moving in declines; the stack asks again when its transport region turns enabled, and then it lands', async () => {
  const {provideTVLayerClaim} = await import('../src-next/kit/focus/layer-stack.ts');
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'album', childId: 'play'};
  registry.configure({id: 'album', order: ['play']}); registry.attach(card, host(log, 'album-play', () => registry.didFocus(card)));
  registry.didFocus(card);
  const toggle = {regionId: 'listening.transport', childId: 'toggle'};
  // The screen's views attach while its region is still disabled (page not ready).
  registry.configure({id: 'listening.transport', order: ['toggle'], enabled: false});
  registry.attach(toggle, host(log, 'toggle', () => registry.didFocus(toggle)));
  let ready = false;
  const release = provideTVLayerClaim('listening', () => {log.push('claim'); if (!ready) return false; registry.child(toggle)?.requestTVFocus?.(); return true;});
  try {
    stack.sync(tvLayerSpecs([], false, false, () => host(log, 'page-layer'), () => null));
    stack.sync(tvLayerSpecs([], false, true, () => host(log, 'page-layer'), () => null));
    assert.deepEqual(log, ['claim'], 'asked as it goes on top: declines while moving in');
    ready = true;
    registry.configure({id: 'listening.transport', order: ['toggle'], enabled: true});
    assert.deepEqual(log, ['claim', 'claim', 'toggle'], 'the enabled flip asks again, and it lands on Play/Pause');
    assert.equal(registry.capture()?.childId, 'toggle');
    assert.equal(time.size(), 0, 'the claim is over');
  } finally {release(); stack.dispose();}
});

/** The shell's page and route layers with the real stack doing the claims and returns, and the real refused-link
 * page as a native `Modal` over them (the fake engine's window model, D12-D15). The scene plays NativeShell's part
 * for the page `Modal`: its layers are covered by context only while the page is held, and it gives the hold its
 * page identity and entry (DS-427). */
async function layered(platform: 'android' | 'tvos' = 'android') {
  const kit = await tvFocusKit({platform}), {e, engine, focus, Stop, React} = kit, n = engine.native;
  const registry = focus.createFocusRegistry();
  const pageHost: {current: any} = React.createRef(), routeHost: {current: any} = React.createRef();
  const stack = focus.createTVLayerStack(registry);
  const refused = await tvRefusedPage(kit);
  // Which layer hosts the stack asked to take focus (its claim into a layer that is owed nothing of its own).
  const claims: string[] = [];
  const claimed = (name: string, ref: {current: any}) => () => ref.current && {requestTVFocus() {claims.push(name); focus.requestNativeFocus(ref.current);}};
  const pageClaim = claimed('page', pageHost), routeClaim = claimed('route', routeHost);
  const card = {w: 300, h: 170};
  const identity = {current: ''}, enter = {current: () => {}};
  const offPage = provideTVPage({identity: () => identity.current, enter: () => enter.current()});
  const Scene = ({routes = [], titles = ['Alien', 'Arrival', 'Blade Runner', 'Brazil'], player = false, playerAsk = true, presented = false, page = 'page', pageStart, routeStart, dock = false}: {routes?: string[]; titles?: string[]; player?: boolean;
    /** Whether the player's Pause asks to be focused (the chrome asking again as it reappears). */ playerAsk?: boolean;
    /** Something else first in the window's focus order (a docked control). When the refused page goes, the
     *  engine's native recovery can land on it, so only a request can put focus on the page or route. */ dock?: boolean;
    /** The refused-link page over everything: mounted while true, until its Home or Back reports it gone. */ presented?: boolean;
    /** The page's own identity: a new value remounts it (a profile switch under a PIN pad or the refused page). */ page?: string;
    /** The control the page or the route says it opens on (`preferredFocus`). */ pageStart?: string; routeStart?: string}) => {
    const specs = tvLayerSpecs(routes.map(route => `route:${route}`), player, false, pageClaim, routeClaim);
    const top = specs.at(-1)!.key;
    const modal = React.useSyncExternalStore(tvPageModal.subscribe, tvPageModal.getSnapshot);
    identity.current = JSON.stringify([page, top]);
    enter.current = () => {if (top === 'page') focus.requestNativeFocus(pageHost.current); else if (top.startsWith('route:')) focus.requestNativeFocus(routeHost.current);};
    React.useLayoutEffect(() => {stack.sync(specs);});
    const route = routes.at(-1);
    const covered = (child: any) => e(focus.CoveredSignal, {covered: modal}, child);
    return e(focus.FocusProvider, {registry}, e(n.View, {style: {flex: 1}},
      dock ? covered(e(focus.CoveredLayer, {covered: false, testID: 'scene-dock', style: {position: 'absolute', left: 0, top: 0, width: 400, height: 90}},
        e(Stop, {id: 'dock-play', w: 120, h: 80}))) : null,
      covered(e(focus.CoveredLayer, {covered: top !== 'page', autoFocus: true, hostRef: pageHost, testID: 'native-shell-base', style: {position: 'absolute', inset: 0}},
        e(n.View, {key: page, style: {flex: 1}},
          e(focus.FocusRegion, {id: 'library.toolbar', orientation: 'horizontal', edges: {down: 'library.grid'}, style: {flexDirection: 'row', gap: 20}},
            e(Stop, {id: 'switch-library', w: 360, h: 60, preferredFocus: pageStart === 'switch-library'}), e(Stop, {id: 'sort', w: 200, h: 60})),
          e(focus.FocusRegion, {id: 'library.grid', orientation: 'horizontal', edges: {up: 'library.toolbar'}, style: {flexDirection: 'row', gap: 24, marginTop: 40}},
            titles.map((title, slot) => e(focus.FocusItem, {key: `slot-${slot}`, focusId: `slot-${slot}`, entityId: title}, e(Stop, {id: `slot-${slot}`, focusId: `slot-${slot}`, preferredFocus: pageStart === `slot-${slot}`, ...card}))))))),
      covered(e(focus.CoveredLayer, {covered: !top.startsWith('route:'), autoFocus: true, hostRef: routeHost, testID: 'native-shell-routes', style: {position: 'absolute', inset: 0}},
        route ? e(n.View, {key: route, style: {position: 'absolute', left: 0, top: 500, width: 1920, height: 580}},
          e(focus.FocusRegion, {id: `${route}.actions`, orientation: 'horizontal', style: {flexDirection: 'row', gap: 20}},
            e(Stop, {id: `${route}-play`, w: 240, h: 80, preferredFocus: routeStart === `${route}-play`}), e(Stop, {id: `${route}-more`, w: 240, h: 80, preferredFocus: routeStart === `${route}-more`}))) : null)),
      player ? covered(e(n.View, {style: {position: 'absolute', left: 0, top: 900, width: 1920, height: 180}},
        e(focus.FocusRegion, {id: 'player.controls', orientation: 'horizontal', hold: true, style: {flexDirection: 'row', gap: 20}},
          e(Stop, {id: 'player-pause', w: 120, h: 80, preferredFocus: playerAsk}), e(Stop, {id: 'player-next', w: 120, h: 80})))) : null),
      // Drawn beside the shell, as RestoredShell draws NativeContentLinks.
      presented ? e(refused.Refused, {}) : null);
  };
  /** The step that put focus where it is now: 'request' for a JS request (the stack's claim, the page's entry or a
   *  control's own preferred ask), 'window-close' or 'recover*' when the fake engine's native side picked it. */
  const landing = () => engine.log.filter((step: any) => step.to !== undefined).at(-1)?.why;
  /** Home on the refused page, then (tvOS) UIKit finishing the dismissal. */
  const home = async () => {await engine.press('select'); if (platform === 'tvos') await engine.finishDismissals();};
  return {...kit, Scene, stack, claims, landing, home, dispose: () => {offPage(); stack.dispose();}};
}

test('a route opened from a card takes focus; nothing under it is reachable; Back returns to the card', async () => {
  const s = await layered(), {engine, e, Scene} = s;
  await engine.render(e(Scene, {}));
  await engine.focus('slot-2');
  await engine.render(e(Scene, {routes: ['title']}));
  assert.equal(engine.focused, 'title-play');
  for (const key of ['up', 'left', 'up', 'down'] as const) {await engine.press(key); assert.match(engine.focused ?? '', /^title-/);}
  await engine.press('select');
  assert.deepEqual(s.presses, ['title-play']);
  await engine.render(e(Scene, {}));
  assert.equal(engine.focused, 'slot-2', 'Back lands on the card the title was opened from');
});

test('route over route returns to the exact element; the windowed grid return follows the title', async () => {
  const s = await layered(), {engine, e, Scene} = s;
  await engine.render(e(Scene, {}));
  await engine.focus('slot-2');
  await engine.render(e(Scene, {routes: ['title']}));
  await engine.press('right');
  assert.equal(engine.focused, 'title-more');
  await engine.render(e(Scene, {routes: ['title', 'person']}));
  assert.equal(engine.focused, 'person-play');
  await engine.render(e(Scene, {routes: ['title']}));
  assert.equal(engine.focused, 'title-more', 'Back from the person page returns to More, not the title\'s first action');
  // The grid re-projects while covered: Blade Runner now lives in slot 0.
  await engine.render(e(Scene, {routes: ['title'], titles: ['Blade Runner', 'Brazil', 'Casablanca', 'Dune']}));
  await engine.render(e(Scene, {titles: ['Blade Runner', 'Brazil', 'Casablanca', 'Dune']}));
  assert.equal(engine.focused, 'slot-0');
});

test('the player over the page: the page is covered, the player claims itself, and closing it returns the card', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    const s = await layered(platform), {engine, e, Scene} = s;
    await engine.render(e(Scene, {}));
    await engine.focus('slot-1');
    await engine.render(e(Scene, {player: true}));
    assert.equal(engine.focused, 'player-pause', `${platform}: the player's own preferred control`);
    assert.equal(engine.focusable('slot-1'), false);
    await engine.render(e(Scene, {}));
    assert.equal(engine.focused, 'slot-1', platform);
  }
});

test('step 4: preferredFocus asks once on both platforms; a layout change on tvOS never takes focus back, and a page returned to by Back keeps the stack\'s restore', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    const kit = await tvFocusKit({platform}), {e, engine, focus, Stop} = kit, n = engine.native;
    const registry = focus.createFocusRegistry();
    const Title = ({wide, covered}: {wide: boolean; covered: boolean}) => e(focus.FocusProvider, {registry},
      e(focus.CoveredLayer, {covered, autoFocus: true, style: {position: 'absolute', inset: 0}},
        e(focus.FocusRegion, {id: 'title.actions', orientation: 'horizontal', style: {flexDirection: 'row', gap: 20}},
          e(Stop, {id: 'play', w: wide ? 320 : 240, h: 80, preferredFocus: true}), e(Stop, {id: 'more', w: 240, h: 80}))),
      e(n.View, {style: {position: 'absolute', left: 0, top: 600}}, e(n.Pressable, {testID: 'over', style: {width: 200, height: 100}})));
    await engine.render(e(Title, {wide: false, covered: false}));
    assert.equal(engine.focused, 'play', `${platform}: the declared start`);
    await engine.press('right');
    await engine.render(e(Title, {wide: true, covered: false}));
    assert.equal(engine.focused, 'more', `${platform}: Play's label grew; focus stays on More`);
    await engine.render(e(Title, {wide: true, covered: true}));
    await engine.focus('over');
    await engine.render(e(Title, {wide: true, covered: false}));
    assert.notEqual(engine.focused, 'play', `${platform}: uncovering does not ask again`);
  }
});

test('a TV page Modal hold: the shell sees it held while it is, and a page that changed under it is asked for its own entry', () => {
  let identity = 'profile-a', entries = 0, notified = 0;
  const offPage = provideTVPage({identity: () => identity, enter: () => {entries++;}});
  const off = tvPageModal.subscribe(() => {notified++;});
  try {
    assert.equal(tvPageModal.getSnapshot(), false);
    const first = holdTVPageModal();
    assert.equal(tvPageModal.getSnapshot(), true); assert.equal(notified, 1);
    assert.equal(first.pageCurrent(), true);
    first.release(); first.release();
    assert.equal(tvPageModal.getSnapshot(), false); assert.equal(notified, 2, 'released once');
    assert.equal(entries, 0, 'the same page: the opener return gives focus back, no entry');
    const second = holdTVPageModal();
    identity = 'profile-b';
    assert.equal(second.pageCurrent(), false, 'the page under it changed');
    let heldAtEntry: boolean | undefined;
    const offEntry = provideTVPage({identity: () => identity, enter: () => {entries++; heldAtEntry = tvPageModal.getSnapshot();}});
    second.release();
    assert.equal(entries, 1, 'the new page takes its own entry');
    assert.equal(heldAtEntry, true, 'asked before the shell uncovers its layers, so a declared start lands after it');
    offEntry();
  } finally {off(); offPage();}
});

// A screen that mounts while
// covered has no focus of its own to be given back. When the cover goes it must get its entry focus (the control it
// opens on, else its first), at once, on both platforms; never nothing, never a stale element from before it mounted.
test('mounted while covered: a route opened under the refused-link page gets its entry focus when the page closes', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    for (const routeStart of [undefined, 'title-more'] as const) {
      const s = await layered(platform), {engine, e, Scene} = s, label = `${platform}, ${routeStart ?? 'no declared start'}`;
      try {
        await engine.render(e(Scene, {dock: true}));
        await engine.focus('slot-2');
        await engine.render(e(Scene, {dock: true, presented: true}));
        assert.equal(engine.focused, 'refused-home', `${label}: the refused page takes focus`);
        assert.deepEqual(engine.windows().length, 1, `${label}: in its own window`);
        // A deep link navigates under it: the route mounts covered.
        await engine.render(e(Scene, {dock: true, presented: true, routes: ['title'], routeStart}));
        assert.equal(engine.focused, 'refused-home', `${label}: nothing under the page takes focus, not even the route's declared start`);
        assert.equal(engine.focusable('title-play'), false, label);
        assert.equal(engine.focusable('dock-play'), false, `${label}: the dock is under the window too`);
        await s.home();
        await engine.render(e(Scene, {dock: true, routes: ['title'], routeStart}));
        assert.equal(engine.focused, routeStart ?? 'title-play', `${label}: the route's entry focus`);
        await engine.render(e(Scene, {dock: true}));
        assert.equal(engine.focused, 'slot-2', `${label}: Back from the route still returns to the card`);
      } finally {s.dispose();}
    }
  }
});

test('mounted while covered: a page that remounts under the refused-link page opens on its own entry, not the old page\'s focus', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    for (const pageStart of ['slot-0', undefined] as const) {
      const s = await layered(platform), {engine, e, Scene} = s, label = `${platform}, ${pageStart ?? 'no declared start'}`;
      try {
        await engine.render(e(Scene, {dock: true, page: 'profile-a'}));
        await engine.focus('slot-2');
        await engine.render(e(Scene, {dock: true, page: 'profile-a', presented: true}));
        // The profile changes under it: a new page with other titles.
        const titles = ['Heat', 'Ran', 'Up', 'Zodiac'];
        await engine.render(e(Scene, {dock: true, page: 'profile-b', presented: true, titles, pageStart}));
        assert.equal(engine.focused, 'refused-home', `${label}: still on the refused page`);
        await s.home();
        await engine.render(e(Scene, {dock: true, page: 'profile-b', titles, pageStart}));
        // DS-427: its declared start, else its first control; never slot-2 of the old page.
        assert.equal(engine.focused, pageStart ?? 'switch-library', label);
        assert.equal(s.landing(), 'request', `${label}: a request, not the engine's recovery`);
      } finally {s.dispose();}
    }
  }
});

test('covered before it took focus: the page under the refused-link page is never left without focus', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    const s = await layered(platform), {engine, e, Scene} = s;
    try {
      // Cold start from a refused link: the shell is up, but nothing on the page may have taken focus yet when the
      // link's check refuses it (NativeContentLinks presents in a later commit than the shell's first).
      await engine.render(e(Scene, {dock: true}));
      const before = engine.focused;
      await engine.render(e(Scene, {dock: true, presented: true}));
      assert.equal(engine.focused, 'refused-home', `${platform} (focus before: ${before})`);
      await s.home();
      await engine.render(e(Scene, {dock: true}));
      assert.ok(engine.focused && !engine.focused.startsWith('refused-'), `${platform}: focus is on the shell (got ${engine.focused})`);
      if (before) assert.equal(engine.focused, before, `${platform}: where it was`);
    } finally {s.dispose();}
  }
});

test('Apple TV: focus returns only once the refused page has fully gone; Android returns it at once', async () => {
  for (const platform of ['android', 'tvos'] as const) {
    const s = await layered(platform), {engine, e, Scene} = s;
    try {
      await engine.render(e(Scene, {dock: true}));
      await engine.focus('slot-2');
      await engine.render(e(Scene, {dock: true, presented: true}));
      await engine.press('select');
      if (platform === 'android') {
        assert.equal(engine.windows().length, 0, 'android: the dialog window goes with the element');
        assert.equal(engine.focused, 'slot-2');
        continue;
      }
      assert.deepEqual(engine.windows().map((w: any) => w.dismissing), [true], 'tvOS: still on screen, dismissing');
      assert.equal(engine.focused, 'refused-home', 'tvOS: no ring under the closing page');
      await engine.press('down');
      assert.equal(engine.focused, 'refused-home', 'tvOS: nothing moves during the dismissal');
      await engine.finishDismissals();
      assert.equal(engine.windows().length, 0);
      assert.equal(engine.focused, 'slot-2', 'tvOS: back on the card once it has gone');
      await engine.press('right');
      assert.equal(engine.focused, 'slot-3');
    } finally {s.dispose();}
  }
});

test('Apple TV: a dismissal never reported (D15) still closes the page and returns focus after the bounded wait', async () => {
  const s = await layered('tvos'), {engine, e, Scene} = s;
  try {
    await engine.render(e(Scene, {}));
    await engine.focus('slot-1');
    await engine.render(e(Scene, {presented: true}));
    await engine.press('back');
    assert.deepEqual(engine.windows().map((w: any) => w.dismissing), [true], 'Back (Menu) closes it like Home');
    await new Promise(resolve => setTimeout(resolve, 120));
    await engine.settle();
    assert.equal(engine.windows().length, 0, 'the fallback unmounted it');
    assert.equal(engine.focused, 'slot-1');
  } finally {s.dispose();}
});

test('Android: the player under the refused page never asks for focus in its own window, so closing never lands on a hidden picture', async () => {
  const s = await layered('android'), {engine, e, Scene} = s;
  try {
    await engine.render(e(Scene, {player: true, playerAsk: true}));
    assert.equal(engine.focused, 'player-pause');
    await engine.press('right');
    assert.equal(engine.focused, 'player-next');
    await engine.render(e(Scene, {player: true, playerAsk: false, presented: true}));
    assert.equal(engine.focused, 'refused-home');
    // The chrome asks for its preferred control again while covered (it reappears under the page).
    await engine.render(e(Scene, {player: true, playerAsk: true, presented: true}));
    assert.equal(engine.windowFocus(undefined), 'player-next', 'the app window keeps the focus it had (D13): the ask is held');
    await s.home();
    assert.equal(engine.focused, 'player-pause', 'the held ask lands only once the page has gone (Focusable\'s preferredBlocked), on the control it asked for');
  } finally {s.dispose();}
});

test('Android TV: a page\'s start ask and a return to its opener go on the next frame, never in the commit that uncovers the layer (the TV artist page stuck on Play; Back landed on the Music tab)', () => {
  const frames: (() => void)[] = [], asked: string[] = [], host = {requestTVFocus: () => {asked.push('play');}};
  const raf = (globalThis as any).requestAnimationFrame;
  (globalThis as any).requestAnimationFrame = (run: () => void) => {frames.push(run); return frames.length;};
  try {
    deferStartFocus(true);
    assert.equal(requestStartFocus(host), true, 'the request is sent');
    assert.deepEqual(asked, [], 'not in this commit');
    frames.shift()!(); assert.deepEqual(asked, ['play'], 'on the next frame');
    assert.equal(requestStartFocus(undefined), false, 'nothing to ask');
    deferStartFocus(false);
    requestStartFocus(host); assert.deepEqual(asked, ['play', 'play'], 'tvOS (and touch) ask at once, as before');
    deferStartFocus(true);
    const returned: string[] = [];
    assert.equal(afterLayerChange(() => {returned.push('card'); return true;}), true);
    assert.deepEqual(returned, [], 'a return to the opener waits a frame too'); frames.shift()!(); assert.deepEqual(returned, ['card']);
    // Layer-host claim and TV page Modal release also wait a frame on Android TV so opening a route
    // from a modal (e.g. Profile & Server sheet -> Switch server) never asks in the uncover commit.
    const registry = createFocusRegistry(), hostAsked: string[] = [], stack = createTVLayerStack(registry, clock());
    stack.sync([{key: 'page', host: () => ({requestTVFocus() {hostAsked.push('page');}})}]);
    stack.sync([{key: 'page'}, {key: 'route:servers', host: () => ({requestTVFocus() {hostAsked.push('route-host');}})}]);
    assert.deepEqual(hostAsked, [], 'Android TV defers layer-host claim to the next frame');
    assert.equal(frames.length, 1);
    frames.shift()!();
    assert.deepEqual(hostAsked, ['route-host'], 'layer-host claim runs on the next frame');
    stack.dispose();
    let pageId = 'page';
    const entered: string[] = [];
    const offPage = provideTVPage({identity: () => pageId, enter: () => {entered.push('enter');}});
    try {
      const lease = holdTVPageModal();
      pageId = 'route:servers';
      lease.release();
      assert.deepEqual(entered, [], 'Android TV defers modal-close page entry to the next frame');
      assert.equal(frames.length, 1);
      frames.shift()!();
      assert.deepEqual(entered, ['enter'], 'modal-close page entry runs on the next frame');
    } finally {offPage();}
  } finally {deferStartFocus(false); (globalThis as any).requestAnimationFrame = raf;}
});

test('a restore the registry already names is not done until focus actually arrives; recovery elsewhere is asked again', () => {
  // Back from an audiobook author: the registry still names the author card from before the route, the request lands a
  // frame later, and Android TV's recovery first puts focus on the page's first control.
  const registry = createFocusRegistry(), time = clock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'grid', childId: 'author'}, switcher = {regionId: 'header', childId: 'switch'};
  registry.configure({id: 'header', order: ['switch']}); registry.attach(switcher, host(log, 'switch', () => registry.didFocus(switcher)));
  registry.configure({id: 'grid', order: ['author']});
  let lands = false;
  registry.attach(card, host(log, 'author', () => {if (lands) registry.didFocus(card);}));
  registry.didFocus(card);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]); stack.sync([page, {key: 'route:1'}]); log.length = 0;
  stack.sync([page]);
  assert.ok(log.length && log.every(name => name === 'author'), 'asked for the author card');
  lands = true; log.length = 0;
  registry.didFocus(switcher);
  assert.deepEqual(log, ['author'], 'the recovery onto the first control is not where the person was: asked again');
  assert.equal(registry.capture()?.childId, 'author');
});

test('the player takes focus as it draws: the page keeps the tile it was played from, so Back returns there', () => {
  const registry = createFocusRegistry(), log: string[] = [];
  const stack = createTVLayerStack(registry, clock());
  const tile = {regionId: 'title.episodes.row', childId: 'bloodbath'}, toggle = {regionId: 'watch-transport', childId: 'watch-toggle'};
  registry.configure({id: 'title.episodes.row', order: ['bloodbath']}); registry.attach(tile, host(log, 'tile'));
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]);
  registry.didFocus(tile);
  // The player draws and its preferred control takes focus before the stack hears the player is up.
  registry.configure({id: 'watch-transport', order: ['watch-toggle']}); registry.attach(toggle, host(log, 'toggle'));
  registry.didFocus(toggle);
  stack.sync(tvLayerSpecs([], true, false, () => host(log, 'page-layer'), () => host(log, 'route-layer')).map((layer, index) => index === 0 ? page : layer));
  assert.equal(stack.opener('page')?.childId, 'bloodbath', 'the page is owed the tile, not the player\'s control');
});

test('focus nowhere as the player covers the page (Android TV): the page is still owed the tile', async () => {
  const registry = createFocusRegistry(), log: string[] = [];
  const stack = createTVLayerStack(registry, clock());
  const tile = {regionId: 'title.episodes.row', childId: 'bloodbath'};
  registry.configure({id: 'title.episodes.row', order: ['bloodbath']}); registry.attach(tile, host(log, 'tile'));
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]);
  registry.didFocus(tile);
  registry.didBlur(tile);
  await Promise.resolve();
  assert.equal(registry.capture(), undefined, 'nothing holds focus as the player is pushed');
  stack.sync(tvLayerSpecs([], true, false, () => host(log, 'page-layer'), () => host(log, 'route-layer')).map((layer, index) => index === 0 ? page : layer));
  assert.equal(stack.opener('page')?.childId, 'bloodbath');
});

test('a focus from a page that is gone is never owed: the covered layer gets no opener and claims as before', async () => {
  const registry = createFocusRegistry(), log: string[] = [];
  const stack = createTVLayerStack(registry, clock());
  const card = {regionId: 'home.row', childId: 'dune'};
  registry.configure({id: 'home.row', order: ['dune']}); registry.attach(card, host(log, 'card'));
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]);
  registry.didFocus(card);
  // Another destination replaces Home: its card goes, and nothing on the new page has focus yet.
  registry.didBlur(card); registry.attach(card, null);
  await Promise.resolve();
  stack.sync([page, {key: 'route:1', host: () => host(log, 'route-layer')}]);
  assert.equal(stack.opener('page'), undefined, 'the dead Home card is not the opener');
});

/** A clock that runs what is due, in order. */
function timedClock() {
  const timers = new Map<number, {at: number; run: () => void}>(); let next = 0, now = 0;
  return {later: (run: () => void, wait = 0) => {timers.set(++next, {at: now + wait, run}); return next;}, cancel: (id: unknown) => {timers.delete(id as number);},
    pass(milliseconds: number) {
      const end = now + milliseconds;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].run();
      }
      now = end;
    }, size: () => timers.size};
}

test('a return to the control the platform already focused is over soon, so Left reaches the rail and focus is not pulled back', () => {
  const registry = createFocusRegistry(), time = timedClock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const card = {regionId: 'grid', childId: 'album'}, rail = {regionId: 'rail', childId: 'music'};
  registry.configure({id: 'rail', order: ['music']}); registry.attach(rail, host(log, 'rail', () => registry.didFocus(rail)));
  registry.configure({id: 'grid', order: ['album']}); registry.attach(card, host(log, 'album'));
  registry.didFocus(card);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]); stack.sync([page, {key: 'route:1'}]); log.length = 0;
  stack.sync([page]);
  assert.equal(stack.isSettling(), true);
  time.pass(LAYER_FOCUS_CONFIRM_MS);
  assert.equal(stack.isSettling(), false, 'no focus event ever comes for a control that already has focus: the return is over');
  assert.equal(registry.capture()?.childId, 'album');
  registry.didFocus(rail); log.length = 0;
  time.pass(5000);
  assert.deepEqual(log, [], 'the person moved on to the rail: the album is not asked for again');
  assert.equal(time.size(), 0);
});

test('Back from a channel returns to the same row when the programme it was played from has ended', () => {
  const registry = createFocusRegistry(), time = timedClock(), log: string[] = [];
  const stack = createTVLayerStack(registry, time);
  const cell = (row: number, start: number, end: number) => ({kind: 'programme' as const, row, start, end});
  const grid = {id: 'guide', order: ['news', 'film'], timeGrid: {initialTime: 10, start: 0, end: 60}};
  const old = {regionId: 'guide', childId: 'news'}, now = {regionId: 'guide', childId: 'film'};
  registry.configure(grid);
  registry.attach(old, host(log, 'news', () => registry.didFocus(old)), undefined, cell(1, 0, 30));
  registry.didFocus(old);
  const page = {key: 'page', host: () => host(log, 'page-layer')};
  stack.sync([page]); stack.sync([page, {key: 'player'}]);
  registry.attach(old, null); registry.configure({...grid, order: ['film']}); registry.attach(now, host(log, 'film', () => registry.didFocus(now)), undefined, cell(1, 30, 60));
  log.length = 0; stack.sync([page]); time.pass(400);
  assert.deepEqual([...new Set(log)], ['film'], 'the programme now on that channel, not the guide\'s first control');
  assert.equal(registry.capture()?.childId, 'film');
  assert.equal(stack.isSettling(), false);
});
