import test from 'node:test';
import assert from 'node:assert/strict';
import {fixedPageViewport, mountFixed, type FixedPageLoader, type FixedPreferences, type PageSurface} from '../src/pdf/fixed-view.ts';

// Geometry only: this exercises the pure projection that the fixed view
// publishes on `ReaderLocation.viewport`. Mounting needs a real DOM, so the
// scroll/zoom wiring itself stays with the browser reader harness.
const page={pageWidth:600,pageHeight:800},viewport={width:1000,height:700};
const at=(left:number,top:number,scale=2,fittedScale=1)=>
  fixedPageViewport({...page,page:0,scale,fittedScale,scroll:{left,top,width:viewport.width,height:viewport.height},viewport});
const edge=(value:number)=>Math.abs(value-Math.round(value*1e6)/1e6)<1e-9;

test('a page at or below its fitted scale publishes no viewport',()=>{
  assert.equal(at(0,0,1,1),undefined);
  assert.equal(at(0,0,.8,1),undefined);
  // A fit preference keeps the admitted scale equal to the fitted one.
  assert.equal(fixedPageViewport({...page,page:3,scale:1.333333333,fittedScale:1.333333333,scroll:{left:40,top:90,width:800,height:600},viewport:{width:800,height:600}}),undefined);
});

test('pan clamps the visible rectangle at every page edge',()=>{
  const topLeft=at(0,0);
  assert.ok(topLeft);
  assert.equal(topLeft.x,0);assert.equal(topLeft.y,0);
  assert.equal(topLeft.width,1000/1200);assert.equal(topLeft.height,700/1600);
  // The scroll range of a 1200x1600 page in a 1000x700 box.
  const bottomRight=at(200,900);
  assert.ok(bottomRight);
  assert.equal(bottomRight.x,200/1200);assert.equal(bottomRight.y,900/1600);
  assert.ok(edge(bottomRight.x+bottomRight.width-1)&&edge(bottomRight.y+bottomRight.height-1),'reaches the page edges');
  // Overscroll past the real range can only clamp to the page.
  const past=at(500,5000);
  assert.ok(past);
  assert.equal(past.width,1-500/1200);assert.equal(past.x+past.width,1);
  assert.equal(past.height,0);assert.equal(past.y,1);
  // A rubber-band overscroll behind the origin never leaves the page.
  const before=at(-120,-80);
  assert.ok(before);
  assert.equal(before.x,0);assert.equal(before.y,0);
});

test('the rectangle always stays inside the page',()=>{
  for(const pageWidth of [300,600,1414])for(const pageHeight of [200,800,2000])
    for(const scale of [.3,1,1.75,3.5,8])for(const left of [-200,-1,0,37,250,900,4000])for(const top of [-50,0,15,480,3000]){
      const value=fixedPageViewport({page:7,pageWidth,pageHeight,scale,fittedScale:.2,scroll:{left,top,width:viewport.width,height:viewport.height},viewport});
      assert.ok(value,'a zoomed page always reports geometry');
      for(const fraction of [value.x,value.y,value.width,value.height])assert.ok(Number.isFinite(fraction)&&fraction>=0&&fraction<=1,`fraction in 0..1: ${fraction}`);
      assert.ok(value.x+value.width<=1+1e-9&&value.y+value.height<=1+1e-9,'the rectangle cannot pass the page edge');
      assert.ok(Object.isFrozen(value),'the published observation is immutable');
    }
});

test('a page narrower than the box shows its whole width and only part of its height',()=>{
  // Fit is height (1000x700 box, 500x1000 page), so a 1.5 scale is beyond it.
  const value=fixedPageViewport({page:0,pageWidth:500,pageHeight:1000,scale:1.5,fittedScale:.7,scroll:{left:0,top:250,width:1000,height:700},viewport});
  assert.ok(value);
  assert.equal(value.x,0);assert.equal(value.width,1);
  assert.equal(value.y,250/1500);assert.equal(value.height,700/1500);
});

test('page replacement reports the new page and its own dimensions',()=>{
  const next=fixedPageViewport({page:41,pageWidth:1224,pageHeight:1584,scale:1.25,fittedScale:.61,scroll:{left:120,top:60,width:viewport.width,height:viewport.height},viewport});
  assert.ok(next);
  assert.equal(next.page,41);assert.equal(next.pageWidth,1224);assert.equal(next.pageHeight,1584);assert.equal(next.scale,1.25);
  assert.equal(next.x,120/1530);assert.equal(next.y,60/1980);
});

test('an unusable box or page publishes nothing instead of a guessed rectangle',()=>{
  assert.equal(fixedPageViewport({...page,page:0,scale:2,fittedScale:1,scroll:{left:0,top:0,width:0,height:0},viewport:{width:0,height:0}}),undefined);
  assert.equal(fixedPageViewport({...page,page:0,scale:Number.NaN,fittedScale:1,scroll:{left:0,top:0,width:800,height:600},viewport}),undefined);
  assert.equal(fixedPageViewport({...page,page:-1,scale:2,fittedScale:1,scroll:{left:0,top:0,width:800,height:600},viewport}),undefined);
  assert.equal(fixedPageViewport({pageWidth:0,pageHeight:800,page:0,scale:2,fittedScale:1,scroll:{left:0,top:0,width:800,height:600},viewport}),undefined);
});

test('A3 P2-2: vertical webtoon re-runs scroll sync after in-flight syncVerticalWindow and infers page in spacer territory', async () => {
  // Minimal mock DOM sufficient for mountFixed() vertical windowing without a real browser.
  type FakeEl = {
    tagName: string;
    dataset: Record<string, string>;
    style: Record<string, string>;
    children: FakeEl[];
    parent: FakeEl | null;
    listeners: Map<string, Set<(e: unknown) => void>>;
    scrollTop: number;
    scrollLeft: number;
    clientWidth: number;
    clientHeight: number;
    offsetTop: number;
    tabIndex: number;
    ownerDocument: unknown;
    setAttribute: (k: string, v: string) => void;
    append: (...nodes: FakeEl[]) => void;
    insertBefore: (node: FakeEl, ref: FakeEl | null) => FakeEl;
    remove: () => void;
    replaceChildren: (...nodes: FakeEl[]) => void;
    addEventListener: (type: string, fn: (e: unknown) => void) => void;
    removeEventListener: (type: string, fn: (e: unknown) => void) => void;
    dispatch: (type: string) => void;
    querySelector: (sel: string) => FakeEl | null;
    querySelectorAll: (sel: string) => FakeEl[];
    getBoundingClientRect: () => {top: number; bottom: number; left: number; right: number; width: number; height: number};
  };
  const makeEl = (tag: string, ownerDocument: unknown): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      children: [],
      parent: null,
      listeners: new Map(),
      scrollTop: 0,
      scrollLeft: 0,
      clientWidth: 800,
      clientHeight: 1000,
      offsetTop: 0,
      tabIndex: 0,
      ownerDocument,
      setAttribute() {},
      append(...nodes) {
        for (const n of nodes) {
          if (n.parent) n.remove();
          n.parent = el;
          el.children.push(n);
        }
      },
      insertBefore(node, ref) {
        if (node.parent) node.remove();
        node.parent = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, node);
        else el.children.push(node);
        return node;
      },
      remove() {
        if (!el.parent) return;
        const i = el.parent.children.indexOf(el);
        if (i >= 0) el.parent.children.splice(i, 1);
        el.parent = null;
      },
      replaceChildren(...nodes) {
        for (const c of [...el.children]) c.parent = null;
        el.children = [];
        el.append(...nodes);
      },
      addEventListener(type, fn) {
        let set = el.listeners.get(type);
        if (!set) { set = new Set(); el.listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type, fn) { el.listeners.get(type)?.delete(fn); },
      dispatch(type) { for (const fn of [...(el.listeners.get(type) ?? [])]) fn({type, target: el}); },
      querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const out: FakeEl[] = [];
        const pageMatch = /^\[data-reader-page="(\d+)"\]$/.exec(sel);
        const walk = (node: FakeEl) => {
          for (const child of node.children) {
            if (sel === '[data-reader-page]' && child.dataset.readerPage !== undefined) out.push(child);
            else if (pageMatch && child.dataset.readerPage === pageMatch[1]) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      getBoundingClientRect() {
        if (el.dataset.readerFixed) return {top: 0, bottom: el.clientHeight, left: 0, right: el.clientWidth, width: el.clientWidth, height: el.clientHeight};
        if (el.dataset.readerPage !== undefined) {
          const idx = Number(el.dataset.readerPage);
          // Host scrollTop shifts each 1000px-tall page in viewport coordinates.
          const host = el.parent?.parent;
          const top = idx * 1000 - (host?.scrollTop ?? 0);
          return {top, bottom: top + 1000, left: 0, right: 800, width: 800, height: 1000};
        }
        return {top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0};
      },
    };
    return el;
  };
  const fakeDoc: Record<string, unknown> = {
    defaultView: {devicePixelRatio: 1},
    head: null,
    createElement: (tag: string) => makeEl(tag, fakeDoc),
    querySelector: () => null,
  };
  fakeDoc.head = makeEl('head', fakeDoc);
  const container = makeEl('div', fakeDoc);
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  const locations: number[] = [];
  const gates = new Map<number, () => void>();
  const makeSurface = (): PageSurface => ({width: 800, height: 1000, async mount() { return () => {}; }, dispose() {}});
  const loader: FixedPageLoader = async pageIdx => {
    if (pageIdx === 4) {
      await new Promise<void>(resolve => { gates.set(4, resolve); });
    }
    return makeSurface();
  };
  const prefs: FixedPreferences = {twoPages: false, firstPageAlone: false, comicFit: 'width', comicDirection: 'vertical', pdfView: 'width'};
  const ac = new AbortController();
  const view = await mountFixed('cbz', 10, 'vertical', loader, {
    container: container as unknown as HTMLElement,
    viewport: {width: 800, height: 1000},
    preferences: prefs,
    signal: ac.signal,
    onLocation: loc => { if (loc.format !== 'epub') locations.push(loc.page); },
  });
  try {
    const host = container.children[0]!;
    // Scroll to page 2 -> triggers syncVerticalWindow(2), which blocks on slow load(4).
    host.scrollTop = 2000;
    host.dispatch('scroll');
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.ok(gates.has(4), 'syncVerticalWindow(2) is in flight awaiting page 4');
    assert.equal(locations.at(-1), 2);

    // While scrolling === true, user scrolls rapidly into unmounted spacer territory at page 6!
    host.scrollTop = 6000;
    host.dispatch('scroll');
    // Resolve page 4 so syncVerticalWindow(2) finishes -> finishScroll() MUST re-run onScroll(),
    // infer page 6 from host.scrollTop even though page 6 was in spacer territory, mount [5..8], and publish page 6!
    gates.get(4)!();
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assert.equal(locations.at(-1), 6, 'dropped scroll during in-flight window sync recovers via scrollDirty + inferVerticalPage');
    const mountedPages = host.querySelectorAll('[data-reader-page]').map(el => Number(el.dataset.readerPage)).sort((a, b) => a - b);
    assert.deepEqual(mountedPages, [5, 6, 7, 8]);
  } finally {
    view.dispose();
    ac.abort();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});
