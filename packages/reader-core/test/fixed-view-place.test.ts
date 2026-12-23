import test from 'node:test';
import assert from 'node:assert/strict';
import {mountFixed, pagePixelBudget, type FixedPreferences} from '../src/pdf/fixed-view.ts';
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

async function open(t: {mock: any; after(fn: () => void): void}, pages: readonly Size[], options: Readonly<{preferences?: Partial<FixedPreferences>; viewport?: ReaderViewport; memory?: number; fail?: (page: number) => boolean; format?: 'pdf' | 'cbz'}> = {}) {
  const document: Record<string, unknown> = {documentElement: {dataset: {}}, defaultView: {devicePixelRatio: 1, navigator: {deviceMemory: options.memory}}, querySelector: () => null};
  document.createElement = () => new Box(document); document.head = new Box(document);
  const container = new Box(document), locations: ReaderLocation[] = [], swipes: string[] = [], loads: number[] = [], disposed: number[] = [];
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame, globalThis.HTMLElement] as const;
  globalThis.HTMLElement = Box as unknown as typeof HTMLElement;
  globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {};
  const viewport = options.viewport ?? {width: 800, height: 1000};
  const view = await mountFixed(options.format ?? 'cbz', pages.length, 'ltr', async page => {
    loads.push(page);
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
  return {view, host, swipes, locations, loads, disposed, signal,
    at: () => locations.at(-1)!,
    page: (page: number) => host.querySelector(`[data-reader-page="${page}"]`),
    /** One finger along `points` (x, or [x, y]), 16 ms apart; returns the page turns it asked for. */
    drag(points: readonly (number | readonly [number, number])[], pause = 0) {
      const before = swipes.length, send = (type: string, x: number, y: number) => {
        for (const fn of host.listeners.get(type) ?? []) fn({type, pointerId: 1, pointerType: 'touch', button: 0, clientX: x, clientY: y, timeStamp: clock, target: {}});
      };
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
