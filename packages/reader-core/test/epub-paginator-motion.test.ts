import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {abortScope} from '../src/abort.ts';
import {ReaderError, throwIfAborted} from '../src/errors.ts';
import {watchReaderMotion} from '../src/motion-policy.ts';
import {createPageTurnAnimation, dragVelocity, pageGesture, sampleDrag} from '../src/epub/page-motion.ts';
import {chapterAt, findFragmentNode} from '../src/epub/chapter.ts';
import {READER_EDGE, surfacePoint} from '../src/epub/surface-point.ts';

/** Execute the production paginator's real private turn/touch/scroll/cleanup
 * methods. Fixture-only seeding supplies measured DOM geometry and a visible
 * text range, without implementing a second paginator or motion algorithm. */
function fixture({rtl = false, reduced = false, offset = 100, sections = 1, screens = 4} = {}) {
  let next = 0, now = 0, Constructor: any;
  const frames = new Map<number, (now: number) => void>();
  class Node extends EventTarget {
    style: any = {setProperty() {}};attributes = new Map<string, string>();ownerDocument: any;
    scrollLeft = 100;scrollTop = 0;width = 100;height = 100;children: any[] = [];
    constructor() {super();this.ownerDocument = document;}
    getBoundingClientRect() {return {left: 0, top: 0, width: this.width, height: this.height};}
    attachShadow() {const nodes = new Map<string, Node>();return {innerHTML: '', prepend() {}, getElementById(id: string) {let node = nodes.get(id);if (!node) {node = new Node();nodes.set(id, node);}return node;}};}
    hasAttribute(name: string) {return this.attributes.has(name);}
    getAttribute(name: string) {return this.attributes.get(name);}
    setAttribute(name: string, value: string) {this.attributes.set(name, value);}
    toggleAttribute(name: string, enabled: boolean) {if (enabled) this.setAttribute(name, '');else this.removeAttribute(name);}
    removeAttribute(name: string) {this.attributes.delete(name);}
    append(child: any) {this.children.push(child);}prepend() {}remove() {}
  }
  const document: any = {hidden: false, querySelector: () => null, createElement: () => new Node(), defaultView: {getSelection: () => null, matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}})}};
  const visibleRange: any = {startContainer: {ownerDocument: document}};visibleRange.cloneRange = () => visibleRange;
  const source = readFileSync(new URL('../src/epub/vendor/paginator.js', import.meta.url), 'utf8')
    .replace(/^import .*\n/gm, '').replace(/^export /gm, '')
    .replace('    #getVisibleRange() {', '    #getVisibleRange() { if (globalThis.__fixtureRange) return globalThis.__fixtureRange;')
    .replace('    prev(distance, signal) {', `    __fixtureSeed(view, rtl) {
      this.#view = {element:view, document:globalThis.__fixtureDocument, destroy(){}};
      this.#index=0;this.#rtl=rtl;this.#container.scrollLeft=rtl?-globalThis.__fixtureOffset:globalThis.__fixtureOffset;
      this.#scrollBounds=[this.#container.scrollLeft,100,100];this.sections=Array.from({length:globalThis.__fixtureSections},()=>({linear:'yes',unload(){},load:()=>{this.#cancelPageMotion();return globalThis.__sectionLoad?.() ?? null}}));
    }
    __fixtureReflow(){this.#cancelPageMotion();}
    __fixtureScroll(at){this.#container.scrollTop=at;}
    __fixtureRead(){return {offset:this.#container[this.scrollProp],locked:this.#locked,view:this.#view?.element};}
    prev(distance, signal) {`);
  const context: any = {Event, EventTarget, CustomEvent, DOMException, AbortController, HTMLElement: Node, document, console,
    NodeFilter: {SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3},
    ResizeObserver: class {observe() {}disconnect() {}}, matchMedia: () => ({addEventListener() {}, removeEventListener() {}}),
    customElements: {define(_name: string, value: any) {Constructor = value;}},
    requestAnimationFrame(callback: (now: number) => void) {const id = ++next;frames.set(id, callback);return id;}, cancelAnimationFrame(id: number) {frames.delete(id);},
    setTimeout, clearTimeout, queueMicrotask, createPageTurnAnimation, dragVelocity, pageGesture, sampleDrag,
    unprefixEpubCss: (s: string) => s, lastLinearIndex: () => 0, __fixtureRange: visibleRange, __fixtureOffset: offset, __fixtureSections: sections, __fixtureDocument: {...document, body: {}, hasFocus: () => false},
    visualViewport: {scale: 1}};
  runInNewContext(source + '\nglobalThis.__getVisibleRange=getVisibleRange;globalThis.__pagesHolding=pagesHolding;', context);
  const view = new Node();view.width = (screens + 2) * 100; // an empty page at either end
  const paginator = new Constructor();paginator.setAttribute('portico-motion', '');if (reduced) paginator.setAttribute('reduced-motion', '');paginator.__fixtureSeed(view, rtl);
  let turns = 0;paginator.addEventListener('portico-turn', () => {turns++;});
  const step = async (at: number) => {now = at;const callbacks = [...frames.values()];frames.clear();for (const callback of callbacks) callback(now);for (let pending = 0; pending < 8; pending++) await Promise.resolve();};
  const touch = (kind: string, x: number, at: number) => {
    const event = new Event(kind, {cancelable: true});Object.defineProperty(event, 'timeStamp', {value: at});
    Object.assign(event, {changedTouches: [{identifier: 1, screenX: x, screenY: 20, clientX: x, clientY: 20}], touches: kind === 'touchend' ? [] : [{identifier: 1, screenX: x, screenY: 20, clientX: x, clientY: 20}]});paginator.dispatchEvent(event);
  };
  return {paginator, view, frames, step, touch, context, document, get turns() {return turns;}};
}

test('real paginator next is320ms transform with one offset commit and no queued held turn', async () => {
  const f = fixture();const first = f.paginator.next(), duplicate = f.paginator.next();await duplicate;
  await f.step(0);await f.step(160);assert.equal(f.paginator.__fixtureRead().offset, 100);assert.match(f.view.style.transform, /translate3d\(-/);
  await f.step(320);await first;assert.equal(f.paginator.__fixtureRead().offset, 200);assert.equal(f.paginator.__fixtureRead().locked, false);
  assert.equal(f.view.style.transform, '');assert.equal(f.turns, 0, 'programmatic turn is not another gesture intent');f.paginator.destroy();
});

for (const rtl of [false, true]) test(`real touch ${rtl ? 'RTL' : 'LTR'} drags both columns and commits one gesture notification`, async () => {
  const f = fixture({rtl});const direction = rtl ? 1 : -1;
  f.touch('touchstart', 50, 0);f.touch('touchmove', 50 + direction * 30, 50);
  assert.match(f.view.style.transform, new RegExp(`translate3d\\(${direction * 30}px`));assert.equal(f.paginator.__fixtureRead().offset, rtl ? -100 : 100);
  f.touch('touchend', 50 + direction * 30, 60);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, rtl ? -200 : 200);assert.equal(f.turns, 1);assert.equal(f.paginator.__fixtureRead().locked, false);f.paginator.destroy();
});

test('a touch from the left edge (iOS back gesture) never drags or turns; the adapter shows the controls for it', async () => {
  const f = fixture();f.touch('touchstart', 10, 0);f.touch('touchmove', 90, 50);
  assert.equal(f.view.style.transform ?? '', '');f.touch('touchend', 90, 60);
  for (let at = 0; at <= 1600; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(f.turns, 0);f.paginator.destroy();
});

test('a short paused touch returns to its original page; canceled and destroyed turns never land', async () => {
  const f = fixture();f.touch('touchstart', 50, 0);f.touch('touchmove', 30, 200);f.touch('touchend', 30, 400);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(f.turns, 0);
  const turning = f.paginator.next();await f.step(4000);const saved = [...f.frames.values()];f.paginator.destroy();
  for (const callback of saved) callback(5000);await turning;assert.equal(f.frames.size, 0);assert.equal(f.turns, 0);
});

test('initial reduced paginator tracks the decision without spatial dragging and settles in160', async () => {
  const f = fixture({reduced: true});f.touch('touchstart', 50, 0);f.touch('touchmove', 20, 50);assert.equal(f.view.style.transform ?? '', '');f.touch('touchend', 20, 60);
  await f.step(0);assert.equal(f.view.style.transform, 'translate3d(0px, 0, 0)');await f.step(40);assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(f.view.style.opacity, '0.5');
  await f.step(80);assert.equal(f.paginator.__fixtureRead().offset, 200);assert.equal(f.view.style.opacity, '0');await f.step(160);
  assert.equal(f.turns, 1);f.paginator.destroy();
});


test('real chapter crossing keeps original navigation and releases the lock after its own layout', async () => {
  const f = fixture({offset: 400, sections: 2});f.touch('touchstart', 50, 0);f.touch('touchmove', 20, 50);f.touch('touchend', 20, 60);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(f.paginator.__fixtureRead().locked, false);assert.equal(f.turns, 1);f.paginator.destroy();
});

test('ignored external goTo during a locked turn does not strand its lock; reflow cancels original paint', async () => {
  const f = fixture();const turning = f.paginator.next();await f.step(0);await f.paginator.goTo({index: 0, anchor: 0});await f.step(320);await turning;
  assert.equal(f.paginator.__fixtureRead().locked, false);
  const next = f.paginator.next();await f.step(400);await f.step(500);f.paginator.__fixtureReflow();await next;
  assert.equal(f.paginator.__fixtureRead().offset, 200);assert.equal(f.paginator.__fixtureRead().locked, false);assert.equal(f.view.style.transform, '');
  assert.equal(f.frames.size, 0);f.paginator.destroy();
});

for (const rtl of [false, true]) test(`a fast ${rtl ? 'RTL' : 'LTR'} swipe whose last touch steps back still turns the way it was dragged`, async () => {
  const f = fixture({rtl, offset: 200}), away = rtl ? 1 : -1;
  f.touch('touchstart', 50, 0);
  for (const [at, distance] of [[16, 12], [32, 40], [48, 80], [50, 76]]) f.touch('touchmove', 50 + away * distance, at);
  f.touch('touchend', 50 + away * 76, 52);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, rtl ? -300 : 300);assert.equal(f.turns, 1);f.paginator.destroy();
});

for (const rtl of [false, true]) test(`a fast ${rtl ? 'RTL' : 'LTR'} swipe counts the distance to where the finger lifted, past the last move reported`, async () => {
  const f = fixture({rtl, offset: 200}), away = rtl ? 1 : -1;
  f.touch('touchstart', 50, 0);f.touch('touchmove', 50 + away * 18, 60);f.touch('touchend', 50 + away * 42, 200);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, rtl ? -300 : 300);assert.equal(f.turns, 1);f.paginator.destroy();
});

test('a flick past the first real page never lands on its empty padding', async () => {
  const f = fixture();f.touch('touchstart', 50, 0);f.touch('touchmove', 90, 10);f.touch('touchend', 90, 20);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(f.turns, 0);f.paginator.destroy();
});


for (const turn of [false, true]) test(`mid-held reduction withdraws the original drag with opacity only; release ${turn ? 'turns once' : 'stays'}`, async () => {
  const f = fixture();f.touch('touchstart', 50, 0);f.touch('touchmove', 20, 50);
  assert.equal(f.view.style.transform, 'translate3d(-30px, 0, 0)');
  f.paginator.setReducedMotion(true);
  f.touch('touchmove', turn ? 5 : 40, 200);
  assert.equal(f.view.style.transform, 'translate3d(-30px, 0, 0)', 'policy switch cannot follow the finger or snap visible art');
  await f.step(0);await f.step(40);
  assert.equal(f.view.style.transform, 'translate3d(-30px, 0, 0)');assert.equal(f.view.style.opacity, '0.5');
  f.touch('touchend', turn ? 5 : 40, 400);
  await f.step(80);assert.equal(f.view.style.transform, 'translate3d(0px, 0, 0)');assert.equal(f.view.style.opacity, '0');
  await f.step(160);assert.equal(f.paginator.__fixtureRead().offset, 100);
  await f.step(160);await f.step(240);await f.step(320);
  assert.equal(f.paginator.__fixtureRead().offset, turn ? 200 : 100);assert.equal(f.turns, turn ? 1 : 0);
  assert.equal(f.frames.size, 0);f.paginator.destroy();
});

/** Production adapter mount and navigate composed with the production paginator.
 * DOM geometry and fonts are inert fixtures; neither command nor cancellation is
 * replaced by a test adapter. */
test('original adapter caller abort retires only its turn; saved RAF and old cleanup cannot affect a successor', async () => {
  const f = fixture();
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/epub/adapter.ts', import.meta.url), 'utf8'))
    .replace(/^import .*?;\s*$/gm, '').replace(/^export /gm, '');
  const create = f.document.createElement;
  f.document.createElement = (name: string) => name === 'foliate-paginator' ? f.paginator : create();
  f.paginator.open = () => {};f.paginator.render = () => {};f.paginator.setStyles = () => {};
  f.paginator.goTo = async () => {};
  let locations = 0;
  Object.assign(f.context, {chapterAt, findFragmentNode, abortScope, ReaderError, throwIfAborted, watchReaderMotion,
    URL: {createObjectURL: () => 'blob:fixture', revokeObjectURL() {}},
    epubDisplay: () => ({background: '', top: 0, bottom: 0, flow: 'paginated', gap: 0, columns: 1, maxInlineSize: 100, css: ''}),
    joinIndir: () => 'epubcfi(/fixture)', fromRange: () => '/fixture'});
  runInNewContext(source + '\nglobalThis.__mountEpub=mountEpub;', f.context);
  const lifetime = new AbortController(), caller = new AbortController();
  const book = {sections: [{id: 'one', cfi: '/one', size: 1}], metadata: {}};
  const mounted = await f.context.__mountEpub(book, {container: create(), preferences: {layout: 'pages'}, viewport: {width: 100, height: 100},
    signal: lifetime.signal, onLocation() {locations++;}, onSelection() {}}, {fonts: {literata: {}, manrope: {}}}, new Map(), lifetime.signal, () => {});
  const original = mounted.navigate({kind: 'next'}, caller.signal);
  await f.step(0);await f.step(100);const saved = [...f.frames.values()];
  caller.abort();assert.equal(f.frames.size, 0, 'abort synchronously withdraws the original RAF');
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(locations, 0);
  const successor = mounted.navigate({kind: 'next'}, new AbortController().signal);
  for (const callback of saved) callback(1000);
  await assert.rejects(original, {code: 'aborted'});
  assert.equal(f.paginator.__fixtureRead().locked, true, 'old settlement cannot unlock the new command');
  assert.equal(f.paginator.__fixtureRead().offset, 100);assert.equal(locations, 0);assert.equal(f.turns, 0);
  await f.step(1100);await f.step(1420);await successor;
  assert.equal(f.paginator.__fixtureRead().offset, 200);assert.equal(locations, 1);assert.equal(f.turns, 0);
  assert.equal(f.paginator.__fixtureRead().locked, false);mounted.dispose();
});


test('caller abort during original section IO refuses its old continuation after a new turn starts', async () => {
  const f = fixture({offset: 400, sections: 2}), caller = new AbortController();
  let release!: (src: null) => void;
  f.context.__sectionLoad = () => new Promise<null>(resolve => {release = resolve;});
  const original = f.paginator.next(undefined, caller.signal);
  await f.step(0);await f.step(320);assert.equal(typeof release, 'function');
  caller.abort();const successor = f.paginator.prev(undefined, new AbortController().signal);
  release(null);await original;
  assert.equal(f.paginator.__fixtureRead().locked, true);
  assert.equal(f.paginator.__fixtureRead().offset, 500);
  await f.step(400);await f.step(720);await successor;
  assert.equal(f.paginator.__fixtureRead().offset, 400);assert.equal(f.paginator.__fixtureRead().locked, false);
  f.paginator.destroy();
});

test('the last of 300 screens is the end of the book, although its place is short of the whole; a chapter\'s last screen is not', async () => {
  const turn = async (sections: number, offset: number) => {
    const f = fixture({screens: 300, offset, sections}), places: any[] = [];
    f.paginator.addEventListener('relocate', (event: any) => {places.push(event.detail);});
    const next = f.paginator.next();await f.step(0);await f.step(320);await next;f.paginator.destroy();
    return places.at(-1);
  };
  const last = await turn(1, 299 * 100);
  assert.ok(last.fraction < 0.999, `${last.fraction}`);assert.equal(last.atEnd, true);
  assert.equal((await turn(1, 298 * 100)).atEnd, false);
  assert.equal((await turn(2, 299 * 100)).atEnd, false);
});

/** Two paragraphs of ten characters each, ten pixels a character, on pages 100 px wide with no gap between them. */
function lines(f: ReturnType<typeof fixture>) {
  const text = (name: string, left: number) => ({name, left, nodeType: 3, nodeValue: 'abcdefghij'});
  const nodes = [text('previous', 0), text('page', 100), text('next', 200)];
  const createRange = (): any => {
    const range: any = {setStart(node: any, offset: number) {range.start = [node, offset];}, setEnd(node: any, offset: number) {range.end = [node, offset];},
      selectNodeContents(node: any) {range.setStart(node, 0);range.setEnd(node, 10);},
      getBoundingClientRect() {return {left: range.start[0].left + range.start[1] * 10, right: range.end[0].left + range.end[1] * 10, top: 0, bottom: 10};},
      getClientRects() {return [range.getBoundingClientRect()];}};
    return range;
  };
  f.context.DOMRect ??= class {left: number;right: number;constructor(x: number, _y: number, width: number) {this.left = x;this.right = x + width;}};
  const doc = {body: {}, createRange, createTreeWalker: (_root: unknown, _show: unknown, {acceptNode}: any) => {
    let at = 0;return {nextNode() {while (at < nodes.length) {const node = nodes[at++];if (acceptNode(node) === 1) return node;}return null;}};
  }};
  return (start: number) => f.context.__getVisibleRange(doc, start, start + 100, (rect: any) => rect);
}

test('with no gap between pages the place kept is on the page in view, not the end of the page before', () => {
  const f = fixture(), visible = lines(f);
  for (const start of [100, 99.6, 100.4]) {
    const range = visible(start);
    assert.equal(range.start[0].name, 'page', `${start}`);assert.equal(range.start[1], 0);
    assert.equal(range.end[0].name, 'page', `${start}`);
  }
  f.paginator.destroy();
});

test('text a sliver wider than its last page does not add an empty page to the chapter', () => {
  const f = fixture(), pages = f.context.__pagesHolding;
  assert.equal(pages(2148.015625, 716), 3);assert.equal(pages(2148, 716), 3);
  assert.equal(pages(2160, 716), 4);assert.equal(pages(40, 716), 1);assert.equal(pages(0, 716), 0);
  f.paginator.destroy();
});

test('a turn commanded while a finger holds the page lands on a whole page, and the release that follows moves nothing', async () => {
  const f = fixture();f.touch('touchstart', 50, 0);f.touch('touchmove', 5, 50);assert.match(f.view.style.transform, /-45px/);
  const turning = f.paginator.next();
  f.touch('touchend', 5, 60);
  for (let at = 0; at <= 800; at += 16) await f.step(at);
  await turning;await f.step(900);
  assert.equal(f.paginator.__fixtureRead().offset, 200);assert.equal(f.view.style.transform, '');
  assert.equal(f.paginator.__fixtureRead().locked, false);assert.equal(f.frames.size, 0);f.paginator.destroy();
});

test('a view left between two pages is brought to a whole one when the gesture ends', async () => {
  const f = fixture({offset: 130});f.touch('touchstart', 50, 0);f.touch('touchmove', 30, 200);f.touch('touchend', 30, 400);
  for (let at = 0; at <= 3200; at += 16) await f.step(at);
  assert.equal(f.paginator.__fixtureRead().offset % 100, 0, `${f.paginator.__fixtureRead().offset}`);assert.equal(f.view.style.transform ?? '', '');
  assert.equal(f.paginator.__fixtureRead().locked, false);f.paginator.destroy();
});

/** A chapter 400 px tall in a 100 px window, in scrolling mode, with a chapter after it. */
function scrolling(scrollTop: number) {
  const f = fixture({sections: 2});f.paginator.setAttribute('flow', 'scrolled');f.view.height = 400;
  const loads: number[] = [];f.context.__sectionLoad = () => {loads.push(1);return null;};
  const settle = async () => {for (let pending = 0; pending < 20; pending++) await Promise.resolve();};
  f.paginator.__fixtureScroll(scrollTop);
  const wheel = (deltaY: number, at: number) => {const event = new Event('wheel');Object.defineProperty(event, 'timeStamp', {value: at});Object.assign(event, {deltaY, deltaX: 0, deltaMode: 0, ctrlKey: false});f.paginator.dispatchEvent(event);};
  const drag = (from: number, to: number) => {for (const [kind, y] of [['touchstart', from], ['touchend', to]] as const) {
    const event = new Event(kind, {cancelable: true}), touch = {identifier: 1, screenX: 20, screenY: y, clientX: 20, clientY: y};
    Object.assign(event, {changedTouches: [touch], touches: kind === 'touchend' ? [] : [touch]});f.paginator.dispatchEvent(event);
  }};
  return {...f, loads, settle, wheel, drag, get turns() {return f.turns;}};
}

test('scrolling on from the end of a chapter opens the next one, by wheel or by finger', async () => {
  const wheeled = scrolling(300);wheeled.wheel(40, 1000);await wheeled.settle();assert.equal(wheeled.loads.length, 0, 'a nudge is not yet a pull');
  wheeled.wheel(40, 1050);await wheeled.settle();assert.equal(wheeled.loads.length, 1);wheeled.paginator.destroy();
  const dragged = scrolling(300);dragged.drag(90, 10);await dragged.settle();assert.equal(dragged.loads.length, 1);assert.equal(dragged.turns, 1);dragged.paginator.destroy();
});

test('a movement that only arrives at the end of a chapter rests there', async () => {
  const f = scrolling(200);f.wheel(80, 1000);f.paginator.__fixtureScroll(300);f.wheel(80, 1050);f.wheel(80, 1100);await f.settle();
  assert.equal(f.loads.length, 0, 'momentum carried it here');
  f.wheel(80, 1500);await f.settle();assert.equal(f.loads.length, 1, 'a new movement goes on');f.paginator.destroy();
});

test('neither the first chapter\'s start nor a short pull leaves the chapter', async () => {
  const f = scrolling(0);f.wheel(-200, 1000);f.drag(10, 90);await f.settle();assert.equal(f.loads.length, 0);f.paginator.destroy();
  const g = scrolling(300);g.drag(90, 60);await g.settle();assert.equal(g.loads.length, 0);g.paginator.destroy();
});

test('a contents entry without a fragment never stops the place from being recorded, and opens at the start of its section', async () => {
  const f = fixture();
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/epub/adapter.ts', import.meta.url), 'utf8')).replace(/^import .*?;\s*$/gm, '').replace(/^export /gm, '');
  const create = f.document.createElement, went: any[] = [], places: any[] = [];
  f.document.createElement = (name: string) => name === 'foliate-paginator' ? f.paginator : create();
  f.paginator.open = () => {};f.paginator.render = () => {};f.paginator.setStyles = () => {};f.paginator.goTo = async (target: any) => {went.push(target);};
  Object.assign(f.context, {chapterAt, findFragmentNode, abortScope, ReaderError, throwIfAborted, watchReaderMotion, URL: {createObjectURL: () => 'blob:fixture', revokeObjectURL() {}},
    epubDisplay: () => ({background: '', top: 0, bottom: 0, flow: 'paginated', gap: 0, columns: 1, maxInlineSize: 100, css: ''}), joinIndir: () => 'epubcfi(/6/2!/4)', fromRange: () => '/4'});
  runInNewContext(source + '\nglobalThis.__mountEpub=mountEpub;', f.context);
  const life = new AbortController(), cfi = 'epubcfi(/6/2)';
  const book = {sections: [{id: 'one', cfi, size: 1}], metadata: {}, resolveCFI: () => ({index: 0, anchor: () => {throw new TypeError('no path in the document');}})};
  const view = await f.context.__mountEpub(book, {container: create(), preferences: {layout: 'pages'}, viewport: {width: 100, height: 100}, signal: life.signal, onLocation(value: any) {places.push(value);}, onSelection() {}},
    {fonts: {literata: {}, manrope: {}}}, new Map([[0, [{label: 'Chapter 1', cfi}]]]), life.signal, () => {});
  const turning = view.navigate({kind: 'next'}, life.signal);await f.step(0);await f.step(320);await turning;
  assert.equal(places.length, 1);assert.equal(places[0].cfi, 'epubcfi(/6/2!/4)');
  await view.navigate({kind: 'location', location: {format: 'epub', cfi, progression: 0, chapter: 'Chapter 1'}}, life.signal);
  assert.deepEqual({...went.at(-1)}, {index: 0, anchor: 0});view.dispose();
});

/** A chapter on screen under the production adapter and paginator. Its iframe moves with the page a finger drags, so a
 * finger's clientX there is where it is on screen less how far the page has come. */
async function chapterUnderFinger(rtl = false) {
  const f = fixture({rtl, offset: 200}), inputs: any[] = [];
  const source = stripTypeScriptTypes(readFileSync(new URL('../src/epub/adapter.ts', import.meta.url), 'utf8')).replace(/^import .*?;\s*$/gm, '').replace(/^export /gm, '');
  const create = f.document.createElement;
  f.document.createElement = (name: string) => name === 'foliate-paginator' ? f.paginator : create();
  f.paginator.open = () => {};f.paginator.render = () => {};f.paginator.setStyles = () => {};f.paginator.goTo = async () => {};
  const dragged = () => Number(/translate3d\((-?[\d.]+)px/.exec(f.view.style.transform ?? '')?.[1] ?? 0);
  const page: any = Object.assign(new EventTarget(), {documentElement: {}, defaultView: {getSelection: () => null, frameElement: {setAttribute() {}, getBoundingClientRect: () => ({left: dragged(), x: dragged(), y: 0})}}});
  Object.assign(f.context, {chapterAt, findFragmentNode, abortScope, ReaderError, throwIfAborted, watchReaderMotion, READER_EDGE, surfacePoint, performance: {now: () => clock},
    applyBookStyleAttributes() {}, metadataLanguage: () => 'en', URL: {createObjectURL: () => 'blob:fixture', revokeObjectURL() {}},
    epubDisplay: () => ({background: '', top: 0, bottom: 0, flow: 'paginated', gap: 0, columns: 1, maxInlineSize: 100, css: ''}), joinIndir: () => 'epubcfi(/fixture)', fromRange: () => '/fixture'});
  runInNewContext(source + '\nglobalThis.__mountEpub=mountEpub;', f.context);
  let clock = 0;const life = new AbortController();
  const view = await f.context.__mountEpub({sections: [{id: 'one', cfi: '/one', size: 1}], metadata: {}}, {container: create(), preferences: {layout: 'pages'}, viewport: {width: 100, height: 100},
    signal: life.signal, onLocation() {}, onSelection() {}, onSurfaceInput(input: any) {inputs.push({...input});}}, {fonts: {literata: {}, manrope: {}}}, new Map(), life.signal, () => {}, new Set());
  f.paginator.dispatchEvent(new CustomEvent('load', {detail: {doc: page, index: 0}}));
  const point = (kind: string, x: number, at: number) => {
    clock = at;page.dispatchEvent(Object.assign(new Event(kind), {pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: x - dragged(), clientY: 20, screenX: x, screenY: 20}));
  };
  return {...f, inputs, dispose: () => view.dispose(),
    /** The browser reports a lifted finger as a pointer before it reports it as a touch. */
    async swipe(from: number, to: number, ms: number) {
      point('pointerdown', from, 0);f.touch('touchstart', from, 0);
      for (const part of [.25, .5, .75, 1]) f.touch('touchmove', from + (to - from) * part, ms * part);
      point('pointerup', to, ms + 2);f.touch('touchend', to, ms + 2);
      for (let at = 0; at <= 3200; at += 16) await f.step(at);
    }};
}

for (const rtl of [false, true]) for (const [from, to] of [[85, 25], [25, 85]]) test(`a quick ${rtl ? 'RTL' : 'LTR'} swipe to the ${to < from ? 'left' : 'right'} is a page turn, never also a tap where it ended`, async () => {
  const f = await chapterUnderFinger(rtl);await f.swipe(from, to, 200);
  assert.deepEqual(f.inputs, [{kind: 'turned'}]);
  assert.equal(f.paginator.__fixtureRead().offset, 200 + (to < from ? 100 : -100) - (rtl ? 400 : 0));f.dispose();
});

test('a touch that stays where it landed is still a tap there', async () => {
  const f = await chapterUnderFinger();await f.swipe(80, 78, 100);
  assert.deepEqual(f.inputs, [{kind: 'tap', fraction: .78}]);f.dispose();
});
