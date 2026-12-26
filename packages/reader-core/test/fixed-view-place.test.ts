import test from 'node:test';
import assert from 'node:assert/strict';
import {mountFixed, pagePixelBudget, type FixedPageLoader, type FixedPreferences} from '../src/pdf/fixed-view.ts';
import type {ReaderLocation, ReaderViewport} from '../src/ports.ts';

// A small document that lays its boxes out: enough for the view's own arithmetic (page offsets,
// scroll heights and what is on screen) without a browser.
class Box {
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  children: Box[] = [];
  parent: Box | null = null;
  scrollLeft = 0; scrollTop = 0; clientWidth = 0; clientHeight = 0; tabIndex = 0;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly ownerDocument: unknown;
  constructor(ownerDocument: unknown) {this.ownerDocument = ownerDocument;}
  get height(): number {
    const own = parseFloat(this.style.height ?? '');
    return Number.isFinite(own) && this.style.height!.endsWith('px') ? own : this.children.reduce((sum, child) => sum + child.height, 0);
  }
  get width(): number {const own = parseFloat(this.style.width ?? ''); return Number.isFinite(own) && this.style.width!.endsWith('px') ? own : 0;}
  get scrollHeight() {return Math.max(this.clientHeight, this.children.reduce((sum, child) => sum + child.height, 0));}
  get scrollWidth() {return Math.max(this.clientWidth, ...this.children.map(child => child.width));}
  get offsetTop(): number {let top = 0; for (const other of this.parent?.children ?? []) {if (other === this) break; top += other.height;} return top;}
  get firstElementChild() {return this.children[0] ?? null;}
  setAttribute() {} removeAttribute() {}
  remove() {if (this.parent) {this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null;}}
  append(...nodes: Box[]) {for (const node of nodes) {node.remove(); node.parent = this; this.children.push(node);}}
  insertBefore(node: Box, before: Box | null) {node.remove(); node.parent = this; this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node); return node;}
  replaceChildren(...nodes: Box[]) {for (const child of [...this.children]) child.remove(); this.append(...nodes);}
  addEventListener(type: string, fn: (event: unknown) => void) {const set = this.listeners.get(type) ?? new Set(); set.add(fn); this.listeners.set(type, set);}
  removeEventListener(type: string, fn: (event: unknown) => void) {this.listeners.get(type)?.delete(fn);}
  querySelectorAll(selector: string): Box[] {
    const page = /="(\d+)"/.exec(selector)?.[1], found: Box[] = [];
    const walk = (box: Box) => {for (const child of box.children) {if (child.dataset.readerPage !== undefined && (page === undefined || child.dataset.readerPage === page)) found.push(child); walk(child);}};
    walk(this); return found;
  }
  querySelector(selector: string) {return this.querySelectorAll(selector)[0] ?? null;}
  getBoundingClientRect() {
    const host = this.dataset.readerFixed !== undefined, scroller = this.parent?.parent;
    const top = host ? 0 : this.offsetTop - (scroller?.scrollTop ?? 0), height = host ? this.clientHeight : this.height;
    return {top, bottom: top + height, left: 0, right: this.width, width: this.width, height};
  }
}

const settle = async () => {for (let i = 0; i < 30; i++) await new Promise(setImmediate);};
type Size = Readonly<{width: number; height: number}>;

async function open(t: {mock: any; after(fn: () => void): void}, pages: readonly Size[], options: Readonly<{preferences?: Partial<FixedPreferences>; viewport?: ReaderViewport; memory?: number; fail?: (page: number) => boolean; format?: 'pdf' | 'cbz'; load?: FixedPageLoader}> = {}) {
  const document: Record<string, unknown> = {documentElement: {dataset: {}}, defaultView: {devicePixelRatio: 1, navigator: {deviceMemory: options.memory}}, querySelector: () => null};
  document.createElement = () => new Box(document); document.head = new Box(document);
  const container = new Box(document), locations: ReaderLocation[] = [], swipes: string[] = [], loads: number[] = [], disposed: number[] = [];
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame, globalThis.HTMLElement] as const;
  globalThis.HTMLElement = Box as unknown as typeof HTMLElement;
  globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {};
  const viewport = options.viewport ?? {width: 800, height: 1000};
  const view = await mountFixed(options.format ?? 'cbz', pages.length, 'ltr', async (page, request) => {
    loads.push(page);
    if (options.load) return options.load(page, request);
    if (options.fail?.(page)) throw new Error('source_unavailable');
    return {...pages[page]!, async mount() {return () => {};}, dispose() {disposed.push(page);}};
  }, {
    container: container as unknown as HTMLElement, viewport, signal: new AbortController().signal, onSelection() {}, onLocation: location => {locations.push(location);},
    onSurfaceInput: input => {if (input.kind === 'swipe') swipes.push(input.direction);},
    preferences: {twoPages: false, firstPageAlone: false, comicFit: 'width', comicDirection: 'file', pdfView: 'automatic', ...options.preferences},
  });
  t.after(() => {view.dispose(); [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame, globalThis.HTMLElement] = saved;});
  const host = container.children[0]!, size = (next: Size) => {host.clientWidth = next.width; host.clientHeight = next.height;};
  size(viewport); await settle();
  const signal = new AbortController().signal;
  let clock = 0;
  const send = (type: string, x: number, y = 100) => {
    for (const fn of host.listeners.get(type) ?? []) fn({type, pointerId: 1, pointerType: 'touch', button: 0, clientX: x, clientY: y, timeStamp: clock, target: {}});
  };
  return {send, view, host, swipes, locations, loads, disposed, signal,
    at: () => locations.at(-1)!,
    page: (page: number) => host.querySelector(`[data-reader-page="${page}"]`),
    /** One finger along `points` (x, or [x, y]), 16 ms apart; returns the page turns it asked for. */
    drag(points: readonly (number | readonly [number, number])[], pause = 0) {
      const before = swipes.length;
      const at = points.map(point => typeof point === 'number' ? [point, 100] as const : point);
      clock += 1000; send('pointerdown', ...at[0]!);
      for (const point of at.slice(1)) {clock += 16; send('pointermove', ...point);}
      clock += pause; send('pointerup', ...at.at(-1)!);
      return swipes.slice(before);
    },
    async resize(next: Size) {size(next); await view.resize(next, signal);},
    async scroll(top: number) {host.scrollTop = top; for (const fn of host.listeners.get('scroll') ?? []) fn({}); await settle();}};
}
const same = (count: number, size: Size) => Array.from({length: count}, () => size);
const portrait = {width: 800, height: 1200};

test('the last spread of a comic is its end, although it starts one page before the last', async t => {
  const reader = await open(t, same(6, portrait), {viewport: {width: 1440, height: 900}, preferences: {twoPages: true, comicFit: 'height'}});
  assert.equal(reader.at().atEnd, false);
  await reader.view.navigate({kind: 'location', location: {format: 'cbz', page: 4, progression: .8}}, reader.signal);
  assert.deepEqual([(reader.at() as {page: number}).page, reader.at().progression, reader.at().atEnd], [4, .8, true]);
  await reader.view.navigate({kind: 'previous'}, reader.signal);
  assert.equal(reader.at().atEnd, false);
});

test('a spread says which two pages it shows, and a single page does not', async t => {
  const landscape = {width: 1200, height: 800}, pages = Array.from({length: 6}, () => ({width: 600, height: 800}));
  const reader = await open(t, pages, {viewport: landscape, preferences: {twoPages: true, firstPageAlone: true}});
  assert.equal(reader.at().spread, undefined, 'the cover stands alone');
  await reader.view.navigate({kind: 'location', location: {format: 'cbz', page: 2, progression: .4}}, reader.signal);
  assert.deepEqual(reader.at().spread, [1, 2]);
  await reader.resize({width: 800, height: 1200}); assert.equal(reader.at().spread, undefined);
});
test('a book of one page is at its end as soon as it opens', async t => {
  const reader = await open(t, [portrait], {format: 'pdf'});
  assert.deepEqual([reader.at().progression, reader.at().atEnd], [0, true]);
});

test('a column of pages ends at its bottom edge, even when the last page is only a strip', async t => {
  const reader = await open(t, [...same(3, {width: 800, height: 2000}), {width: 800, height: 200}], {preferences: {comicDirection: 'vertical'}});
  await reader.scroll(4000);
  assert.deepEqual([(reader.at() as {page: number}).page, reader.at().atEnd], [2, false]);
  await reader.scroll(5200);
  assert.deepEqual([(reader.at() as {page: number}).page, reader.at().atEnd], [2, true]);
  await reader.scroll(5000); assert.equal(reader.at().atEnd, false);
});

test('turning the device keeps the place within a tall page', async t => {
  const reader = await open(t, same(4, {width: 800, height: 8000}), {preferences: {comicDirection: 'vertical'}});
  await reader.scroll(8000 + 6000);
  assert.equal((reader.at() as {page: number}).page, 1);
  await reader.resize({width: 400, height: 1000});
  const page = reader.page(1)!;
  assert.equal(page.height, 4000);
  assert.equal(reader.host.scrollTop - page.offsetTop, 3000, 'three quarters down, as before');
  await reader.resize({width: 800, height: 900});
  assert.equal(reader.host.scrollTop - reader.page(1)!.offsetTop, 6000);
});

test('a page scrolled within its fit keeps its place on resize; another page or layout starts at its top', async t => {
  const reader = await open(t, same(4, {width: 800, height: 4000}));
  await reader.scroll(1000);
  await reader.resize({width: 400, height: 700});
  assert.equal(reader.host.scrollTop, 500);
  await reader.view.navigate({kind: 'next'}, reader.signal);
  assert.equal(reader.host.scrollTop, 0);
  await reader.scroll(500);
  await reader.view.applyPreferences({twoPages: false, firstPageAlone: false, comicFit: 'height', comicDirection: 'file', pdfView: 'automatic'}, reader.signal);
  assert.equal(reader.host.scrollTop, 500 / 2000 * reader.host.scrollHeight);
});

test('a page of a column that cannot be loaded is asked for again until it comes, and holds its place meanwhile', async t => {
  let away = false;
  const reader = await open(t, same(12, {width: 800, height: 1000}), {preferences: {comicDirection: 'vertical'}, fail: page => away && page >= 5});
  t.mock.timers.enable({apis: ['setTimeout']});
  await reader.scroll(2000);
  away = true;
  await reader.scroll(5000);
  assert.equal((reader.at() as {page: number}).page, 5);
  const gap = reader.page(5)!;
  assert.equal(gap.height, 1000); assert.equal(gap.offsetTop, 5000, 'the others stay where they were');
  assert.ok(reader.page(4), 'the pages that could be loaded show');
  const asks = () => reader.loads.filter(page => page === 5).length, before = asks();
  t.mock.timers.tick(999); await settle(); assert.equal(asks(), before);
  t.mock.timers.tick(1); await settle(); assert.equal(asks(), before + 1);
  t.mock.timers.tick(1000); await settle(); assert.equal(asks(), before + 1, 'each wait is longer');
  away = false;
  t.mock.timers.tick(1000); await settle(); assert.equal(asks(), before + 2);
  assert.notEqual(reader.page(5), gap); assert.equal(reader.host.querySelectorAll('[data-reader-page="5"]').length, 1);
  assert.equal(reader.host.scrollTop, 5000);
  const settled = reader.loads.length; t.mock.timers.tick(60_000); await settle(); assert.equal(reader.loads.length, settled);
});

test('a reader closed while a page is missing asks for nothing more', async t => {
  const reader = await open(t, same(12, {width: 800, height: 1000}), {preferences: {comicDirection: 'vertical'}, fail: page => page === 6});
  t.mock.timers.enable({apis: ['setTimeout']});
  await reader.scroll(5000);
  const asked = reader.loads.length; reader.view.dispose();
  t.mock.timers.tick(60_000); await settle(); assert.equal(reader.loads.length, asked);
});

test('large pages are let go by their pixels, small ones by their number, and those on screen never', async t => {
  assert.ok(pagePixelBudget(4) < pagePixelBudget(undefined) && pagePixelBudget(undefined) < pagePixelBudget(8));
  const large = {width: 2048, height: 3072}, budget = pagePixelBudget(4), fits = Math.floor(budget / (large.width * large.height));
  const reader = await open(t, same(20, large), {memory: 4});
  const held = () => reader.loads.length - reader.disposed.length;
  for (let i = 0; i < 10; i++) {await reader.view.navigate({kind: 'next'}, reader.signal); await settle(); assert.ok(held() <= fits + 1, `${held()} pages held`);}
  assert.ok(!reader.disposed.includes(11), 'the next page is ready');
  const huge = await open(t, same(4, {width: 2000, height: 30_000}), {memory: 4});
  assert.deepEqual([huge.loads, huge.disposed], [[0], []], 'a page over the limit by itself still shows, and nothing is fetched beside it');
  const small = await open(t, same(20, {width: 400, height: 600}), {memory: 4});
  for (let i = 0; i < 10; i++) {await small.view.navigate({kind: 'next'}, small.signal); await settle();}
  assert.equal(small.loads.length - small.disposed.length, 7);
});

// Two 800 by 900 pages fitted to the height of a 1100 by 900 window: a spread 500 wider than the screen.
const landscapeWindow = {viewport: {width: 1100, height: 900}, preferences: {twoPages: true, comicFit: 'height'}} as const;

test('a spread wider than the screen is panned by a swipe until its edge, and turned by the next one', async t => {
  const reader = await open(t, same(6, {width: 800, height: 900}), landscapeWindow);
  assert.equal(reader.host.scrollWidth, 1600);
  assert.deepEqual(reader.drag([900, 860, 700, 500]), []);assert.equal(reader.host.scrollLeft, 400, 'away from the edge it pans');
  // A quick pan that runs into the edge shows the rest of the spread and stays on it.
  assert.deepEqual(reader.drag([900, 800, 700, 650]), []);assert.equal(reader.host.scrollLeft, 500);
  assert.deepEqual(reader.drag([900, 880, 820, 740]), ['left'], 'a flick from the edge turns');
  assert.deepEqual(reader.drag([300, 360, 600, 700]), [], 'the other way it pans back');assert.equal(reader.host.scrollLeft, 100);
});

test('a drag that reaches the edge of a wide spread turns once it has gone a quarter of the screen further', async t => {
  const reader = await open(t, same(6, {width: 800, height: 900}), landscapeWindow);
  await reader.view.navigate({kind: 'location', location: {format: 'cbz', page: 2, progression: .4}}, reader.signal);
  assert.deepEqual(reader.drag([1050, 900, 540, 400, 200]), ['left']);
  // Reaching the start and then coming back pans again instead of drawing the page on the other side.
  reader.host.scrollLeft = 60;
  assert.deepEqual(reader.drag([300, 340, 420, 330, 200]), []);assert.ok(reader.host.scrollLeft > 60);
  reader.host.scrollLeft = 0;
  assert.deepEqual(reader.drag([300, 340, 460]), ['right'], 'from its start a swipe right goes back');
});

test('a spread read from the right is panned and turned the other way round', async t => {
  const reader = await open(t, same(6, {width: 800, height: 900}), {...landscapeWindow, preferences: {...landscapeWindow.preferences, comicDirection: 'rtl'}});
  await reader.view.navigate({kind: 'location', location: {format: 'cbz', page: 2, progression: .4}}, reader.signal);
  assert.equal(reader.host.scrollLeft, 500, 'it opens on its right-hand page');
  assert.deepEqual(reader.drag([300, 400, 700, 900]), []);assert.equal(reader.host.scrollLeft, 0);
  assert.deepEqual(reader.drag([300, 340, 460]), ['right']);
});

test('a page that fits turns on any swipe, and a zoomed one only pans', async t => {
  const reader = await open(t, same(3, portrait), {preferences: {comicFit: 'page'}});
  await reader.view.navigate({kind: 'location', location: {format: 'cbz', page: 1, progression: .5}}, reader.signal);
  assert.deepEqual(reader.drag([500, 460, 380]), ['left']);assert.deepEqual(reader.drag([500, 540, 620]), ['right']);
  await reader.view.setZoom!({kind: 'scale', value: 3}, reader.signal);reader.host.scrollLeft = 10_000;
  assert.deepEqual(reader.drag([500, 460, 380]), []);
});

/** Pages in `slow` load only when the test says so. Each surface fails the test if it is drawn after its release. */
function slowPages(slow: readonly number[], size: Size = portrait) {
  const calls: {page: number; width: number; signal: AbortSignal; released: number; mounts: number; finish(): Promise<void>; fail(): Promise<void>}[] = [];
  const load: FixedPageLoader = (page, {width, signal}) => new Promise((resolve, reject) => {
    const call = {page, width, signal, released: 0, mounts: 0,
      async finish() {
        resolve({...size, async mount() {assert.equal(call.released, 0, `page ${page} drawn after its release`); call.mounts++; return () => {};}, dispose() {call.released++;}});
        await settle();
      },
      async fail() {reject(new Error('source_unavailable')); await settle();}};
    calls.push(call);
    if (!slow.includes(page)) void call.finish();
  });
  const of = (page: number) => calls.filter(call => call.page === page);
  /** Closes the reader; every page that arrived has then been released exactly once. */
  const allReleased = async (view: {dispose(): void | Promise<void>}) => {
    await view.dispose(); await settle();
    assert.deepEqual(calls.map(call => [call.page, call.released]), calls.map(call => [call.page, 1]));
  };
  return {load, of, allReleased};
}
const paged = {comicFit: 'page'} as const;
const to = (page: number, count: number) => ({kind: 'location', location: {format: 'cbz', page, progression: page / (count - 1)}}) as const;

test('turning to a page the look-ahead is still loading waits for that load instead of starting another', async t => {
  const pages = slowPages([1]), reader = await open(t, same(8, portrait), {preferences: paged, load: pages.load});
  assert.equal(pages.of(1).length, 1, 'the look-ahead asked for it');
  const turn = reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  // Asking again while the turn is waiting still shares the one load.
  const again = reader.view.navigate({kind: 'next'}, reader.signal); await assert.rejects(turn); await settle();
  assert.equal(pages.of(1).length, 1); assert.equal(pages.of(1)[0]!.signal.aborted, false);
  await pages.of(1)[0]!.finish(); await again;
  assert.equal((reader.at() as {page: number}).page, 1); assert.equal(pages.of(1)[0]!.mounts, 1);
  assert.equal(pages.of(1).length, 1);
  await pages.allReleased(reader.view);
});

test('turning back to a spread joins the load of its second page as well', async t => {
  const size = {width: 600, height: 800}, pages = slowPages([5], size);
  const reader = await open(t, same(8, size), {viewport: {width: 1200, height: 800}, preferences: {twoPages: true}, load: pages.load});
  await reader.view.navigate(to(6, 8), reader.signal); await settle();
  assert.deepEqual([pages.of(5).length, pages.of(4).length], [1, 0], 'the look-ahead is on page 5 and has not reached page 4');
  const turn = reader.view.navigate(to(4, 8), reader.signal); await settle();
  assert.deepEqual([pages.of(5).length, pages.of(4).length], [1, 1]); assert.equal(pages.of(5)[0]!.signal.aborted, false);
  await pages.of(5)[0]!.finish(); await turn;
  assert.deepEqual(reader.at().spread, [4, 5]);
  await pages.allReleased(reader.view);
});

test('a swipe and the look-ahead share one load, and either may let go of the page first', async t => {
  const pages = slowPages([1]), reader = await open(t, same(8, portrait), {preferences: paged, load: pages.load});
  const swipe = () => {reader.send('pointerdown', 500); reader.send('pointermove', 480); reader.send('pointermove', 450);};
  swipe(); await settle();
  assert.equal(pages.of(1).length, 1);
  await pages.of(1)[0]!.finish();
  assert.equal(pages.of(1)[0]!.mounts, 1, 'the neighbour shows beside the finger');
  // The swipe springs back: its neighbour goes, but the look-ahead keeps the page for the next turn.
  reader.send('pointercancel', 450); await settle();
  assert.equal(pages.of(1)[0]!.released, 0);
  swipe(); await settle();
  await reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  assert.equal(pages.of(1).length, 1); assert.equal((reader.at() as {page: number}).page, 1);
  await pages.allReleased(reader.view);
});

test('a swipe that turns takes over the shared page, and one given up early leaves the load to the look-ahead', async t => {
  const pages = slowPages([1, 2]), reader = await open(t, same(8, portrait), {preferences: paged, load: pages.load});
  reader.send('pointerdown', 500); reader.send('pointermove', 300);
  await pages.of(1)[0]!.finish();
  await reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  assert.equal(pages.of(1).length, 1); assert.equal(pages.of(1)[0]!.released, 0);
  reader.send('pointerup', 300); await settle();
  assert.equal(pages.of(2).length, 1);
  reader.send('pointerdown', 500); reader.send('pointermove', 480); await settle();
  reader.send('pointercancel', 480); await settle();
  assert.equal(pages.of(2).length, 1); assert.equal(pages.of(2)[0]!.signal.aborted, false);
  await pages.of(2)[0]!.finish();
  await reader.view.navigate({kind: 'next'}, reader.signal);
  assert.equal(pages.of(2).length, 1); assert.equal((reader.at() as {page: number}).page, 2);
  await pages.allReleased(reader.view);
});

test('a clearly wider picture is loaded afresh and the narrow load stops; a slightly wider one shares it', async t => {
  const slow: number[] = [], pages = slowPages(slow), reader = await open(t, same(1, portrait), {preferences: paged, load: pages.load});
  slow.push(0);
  const zoom = (value: number) => reader.view.setZoom!({kind: 'scale', value}, reader.signal);
  const first = zoom(1.2); await settle();
  assert.deepEqual(pages.of(0).map(call => call.width), [800, 1152]);
  const near = zoom(1.3); await assert.rejects(first); await settle();
  assert.equal(pages.of(0).length, 2); assert.equal(pages.of(0)[1]!.signal.aborted, false);
  const far = zoom(4); await assert.rejects(near); await settle();
  assert.deepEqual(pages.of(0).map(call => [call.width, call.signal.aborted]), [[800, false], [1152, true], [2048, false]]);
  await pages.of(0)[2]!.finish(); await far; await pages.of(0)[1]!.finish();
  assert.deepEqual(pages.of(0).map(call => [call.mounts, call.released]), [[1, 1], [0, 1], [1, 0]], 'only the widest is kept');
  await pages.allReleased(reader.view);
});

test('a load nobody waits for any more is stopped, and a page that still arrives is released', async t => {
  const pages = slowPages([1, 6]), reader = await open(t, same(8, portrait), {preferences: paged, load: pages.load});
  const turn = reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  const away = reader.view.navigate(to(4, 8), reader.signal); await assert.rejects(turn); await away;
  assert.equal(pages.of(1)[0]!.signal.aborted, true);
  await pages.of(1)[0]!.finish();
  assert.deepEqual([pages.of(1)[0]!.mounts, pages.of(1)[0]!.released], [0, 1]);
  // Wanted again, it is loaded again rather than joined to the stopped load.
  const back = reader.view.navigate(to(1, 8), reader.signal); await settle();
  assert.equal(pages.of(1).length, 2); await pages.of(1)[1]!.finish(); await back;
  // Closing stops a load that a look-ahead and a turn both wait for.
  await reader.view.navigate(to(5, 8), reader.signal); await settle();
  const last = reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  assert.equal(pages.of(6).length, 1);
  const closing = assert.rejects(last); await reader.view.dispose(); await closing;
  assert.equal(pages.of(6)[0]!.signal.aborted, true);
  await pages.of(6)[0]!.finish();
  await pages.allReleased(reader.view);
});

test('a turn does not fail with the look-ahead it joined: it asks once more itself', async t => {
  const pages = slowPages([1]), reader = await open(t, same(8, portrait), {preferences: paged, load: pages.load});
  const turn = reader.view.navigate({kind: 'next'}, reader.signal); await settle();
  await pages.of(1)[0]!.fail();
  assert.equal(pages.of(1).length, 2); await pages.of(1)[1]!.finish(); await turn;
  assert.equal((reader.at() as {page: number}).page, 1);
  const failing = slowPages([1]), other = await open(t, same(8, portrait), {preferences: paged, load: failing.load});
  const lost = assert.rejects(other.view.navigate({kind: 'next'}, other.signal), /source_unavailable/); await settle();
  await failing.of(1)[0]!.fail(); await failing.of(1)[1]!.fail(); await lost;
  assert.equal(failing.of(1).length, 2, 'its own failure is the answer');
});

test('a column shares a page between its window and the look-ahead, and keeps one copy', async t => {
  const pages = slowPages([3], {width: 800, height: 1000});
  const reader = await open(t, same(12, {width: 800, height: 1000}), {preferences: {comicDirection: 'vertical'}, load: pages.load});
  await reader.scroll(5000);
  assert.equal(pages.of(3).length, 1, 'the look-ahead is on the page above the window');
  await reader.scroll(4000);
  assert.equal(pages.of(3).length, 1);
  await pages.of(3)[0]!.finish();
  assert.ok(reader.page(3)); assert.equal(pages.of(3).length, 1);
  await pages.allReleased(reader.view);
});
