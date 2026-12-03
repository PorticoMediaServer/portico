import test from 'node:test';
import assert from 'node:assert/strict';
import {styleNonce, createNonceStyle} from '../src/style-nonce.ts';
import {epubDisplay, type EpubDisplayPreferences} from '../src/epub/display.ts';
import {extractFixedViewport, wrapSvgSpine, BOOK_CSP} from '../src/epub/security.ts';
import {planFixedLayout} from '../src/layout.ts';
import {comicInfo, rasterInfo} from '../src/comic/image.ts';
import {mountFixed, type PageSurface} from '../src/pdf/fixed-view.ts';

const basePrefs: EpubDisplayPreferences = {
  theme: 'dark', font: 'literata', textSize: 4, lineSpacing: 'normal', margins: 'normal',
  alignment: 'justified', layout: 'pages', twoPages: true, hyphenation: true, tapToTurn: true, highlightColour: 'yellow',
};

test('styleNonce falls back to Tauri runtime <style nonce> when meta keeps placeholder', () => {
  const metaDoc = {
    querySelector(selector: string) {
      if (selector === 'meta[name="portico-style-nonce"]') return {content: '__PORTICO_STYLE_NONCE__'};
      if (selector === 'style[nonce]') return {nonce: 'tauri-runtime-abc', getAttribute: () => 'tauri-runtime-abc'};
      return null;
    },
  };
  assert.equal(styleNonce(metaDoc as never), 'tauri-runtime-abc');

  const unreplacedTauri = {
    querySelector(selector: string) {
      if (selector === 'meta[name="portico-style-nonce"]') return {content: '__PORTICO_STYLE_NONCE__'};
      if (selector === 'style[nonce]') return {nonce: '__TAURI_STYLE_NONCE__', getAttribute: () => '__TAURI_STYLE_NONCE__'};
      return null;
    },
  };
  assert.equal(styleNonce(unreplacedTauri as never), undefined);

  const created: {nonce?: string; textContent: string} = {textContent: ''};
  const target = {createElement: () => created};
  createNonceStyle(target as never, 'body{}', metaDoc as never);
  assert.equal(created.nonce, 'tauri-runtime-abc');
});

test('epubDisplay scopes theme/font overrides to descendants excluding media/code/marks and preserves paragraph spacing', () => {
  const dark = epubDisplay(basePrefs, {width: 1280, height: 800}, {literata: 'blob:lit', manrope: 'blob:man'});
  assert.match(dark.css, /body :not\(img\):not\(svg\):not\(svg \*\):not\(canvas\):not\(code\):not\(pre\):not\(pre \*\):not\(kbd\):not\(samp\):not\(mark\)\{color:inherit!important;background-color:transparent!important;font-family:Literata,serif!important;\}/);
  assert.doesNotMatch(dark.css, /p\{margin:0;text-indent:1\.6em;\}/);

  const pub = epubDisplay({...basePrefs, font: 'publisher', theme: 'sepia'}, {width: 1280, height: 800}, {literata: 'blob:lit', manrope: 'blob:man'});
  assert.match(pub.css, /color:inherit!important;background-color:transparent!important;\}/);
  assert.doesNotMatch(pub.css, /font-family:Literata,serif!important/);
});

test('extractFixedViewport reads FXL viewport meta and wrapSvgSpine enforces BOOK_CSP', () => {
  assert.deepEqual(extractFixedViewport('<html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=1200, height=1600"/></head></html>'), {width: 1200, height: 1600});
  assert.equal(extractFixedViewport('<html><head><meta name="viewport" content="width=device-width"/></head></html>'), undefined);
  const wrapped = wrapSvgSpine('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>', undefined);
  assert.ok(wrapped.includes('http-equiv="Content-Security-Policy"'));
  assert.ok(wrapped.includes(BOOK_CSP.replace(/"/g, '&quot;')));
  assert.ok(wrapped.includes("script-src 'none'"));
  assert.ok(wrapped.includes('<svg'));
});

test('planFixedLayout renders double-page wide scans solo and keeps subsequent spreads aligned', () => {
  const viewport = {width: 1440, height: 900};
  const doublePages = new Set([2]);
  const base = {format: 'cbz' as const, viewport, pageCount: 6, twoPages: true, firstPageAlone: true, direction: 'ltr' as const, fit: 'auto' as const, doublePages};
  // Page 0: cover alone [0]
  assert.deepEqual(planFixedLayout({...base, page: 0}).pages, [0]);
  // Page 1: before wide page 2, so solo [1]
  assert.deepEqual(planFixedLayout({...base, page: 1}).pages, [1]);
  assert.equal(planFixedLayout({...base, page: 1}).nextPage, 2);
  // Page 2: wide scan solo [2]
  assert.deepEqual(planFixedLayout({...base, page: 2}).pages, [2]);
  assert.equal(planFixedLayout({...base, page: 2}).previousPage, 1);
  assert.equal(planFixedLayout({...base, page: 2}).nextPage, 3);
  // Pages 3 & 4: paired [3, 4]
  assert.deepEqual(planFixedLayout({...base, page: 3}).pages, [3, 4]);
  assert.equal(planFixedLayout({...base, page: 3}).previousPage, 2);
  assert.equal(planFixedLayout({...base, page: 3}).nextPage, 5);
});

test('rasterInfo parses AVIF dimensions and comicInfo parses extended fields and DoublePage', () => {
  // Minimal ISO BMFF AVIF header: ftyp(avif) + meta(fullbox) -> iprp -> ipco -> ispe(800x1200)
  const box = (type: string, payload: Buffer) => {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, 'ascii');
    payload.copy(out, 8);
    return out;
  };
  const ftyp = box('ftyp', Buffer.from('avif\0\0\0\0mif1avif', 'binary'));
  const ispePayload = Buffer.alloc(12);
  ispePayload.writeUInt32BE(800, 4);
  ispePayload.writeUInt32BE(1200, 8);
  const ipco = box('ipco', box('ispe', ispePayload));
  const iprp = box('iprp', ipco);
  const meta = box('meta', Buffer.concat([Buffer.alloc(4), iprp]));
  const avif = new Uint8Array(Buffer.concat([ftyp, meta]));
  assert.deepEqual(rasterInfo(avif), {mime: 'image/avif', width: 800, height: 1200});

  const info = comicInfo(Buffer.from(
    '<ComicInfo><Title>Arc Issue</Title><Volume>2</Volume><Writer>W</Writer><Penciller>P</Penciller><Inker>I</Inker><Colorist>C</Colorist><StoryArc>Nova</StoryArc><AgeRating>Teen</AgeRating><Manga>Yes</Manga><Pages><Page Image="4" Type="DoublePage"/><Page Image="1" DoublePage="true"/></Pages></ComicInfo>',
  ));
  assert.deepEqual(info, {
    title: 'Arc Issue', author: 'W', direction: 'rtl',
    volume: '2', penciller: 'P', inker: 'I', colorist: 'C',
    storyArc: 'Nova', ageRating: 'Teen', doublePages: [1, 4],
  });
});

test('mountFixed caches up to 7 pages in LRU order and preloads adjacent pages', async () => {
  type FakeEl = {
    tagName: string; style: Record<string, string>; dataset: Record<string, string>;
    children: FakeEl[]; parent: FakeEl | null; tabIndex: number; scrollLeft: number; scrollTop: number;
    scrollWidth: number; clientWidth: number; clientHeight: number; offsetTop: number;
    setAttribute(): void; removeAttribute(): void; append(...nodes: FakeEl[]): void;
    insertBefore(node: FakeEl, ref: FakeEl | null): void; replaceChildren(...nodes: FakeEl[]): void;
    remove(): void; addEventListener(): void; removeEventListener(): void;
    getBoundingClientRect(): {left: number; top: number; right: number; bottom: number; width: number; height: number};
    querySelector(): FakeEl | null; querySelectorAll(): FakeEl[];
    get firstElementChild(): FakeEl | null;
  };
  const makeEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag, style: {}, dataset: {}, children: [], parent: null, tabIndex: 0,
      scrollLeft: 0, scrollTop: 0, scrollWidth: 800, clientWidth: 800, clientHeight: 1200, offsetTop: 0,
      setAttribute() {}, removeAttribute() {},
      append(...nodes) {for (const n of nodes) {n.parent = el; el.children.push(n);}},
      insertBefore(node, ref) {node.parent = el; const idx = ref ? el.children.indexOf(ref) : -1; if (idx >= 0) el.children.splice(idx, 0, node); else el.children.push(node);},
      replaceChildren(...nodes) {el.children = []; el.append(...nodes);},
      remove() {if (el.parent) {const i = el.parent.children.indexOf(el); if (i >= 0) el.parent.children.splice(i, 1); el.parent = null;}},
      addEventListener() {}, removeEventListener() {},
      getBoundingClientRect: () => ({left: 0, top: 0, right: 800, bottom: 1200, width: 800, height: 1200}),
      querySelector: () => null, querySelectorAll: () => [],
      get firstElementChild() {return el.children[0] ?? null;},
    };
    return el;
  };
  const head = makeEl('head');
  const fakeDoc = {
    head, documentElement: {dataset: {}},
    defaultView: {devicePixelRatio: 1},
    createElement: (tag: string) => makeEl(tag),
    querySelector: () => null,
    getSelection: () => ({isCollapsed: true}),
  };
  const container = makeEl('div') as FakeEl & {ownerDocument: typeof fakeDoc};
  container.ownerDocument = fakeDoc;

  const loads: number[] = [];
  const disposed: number[] = [];
  const requestedWidths: number[] = [];
  const load = async (page: number, opts: {width: number; signal: AbortSignal}): Promise<PageSurface> => {
    loads.push(page);
    requestedWidths.push(opts.width);
    return {
      width: 600, height: 900,
      async mount() {return () => {};},
      dispose() {disposed.push(page);},
    };
  };
  const controller = new AbortController();
  const view = await mountFixed('cbz', 12, 'ltr', load, {
    container: container as never,
    preferences: {twoPages: false, firstPageAlone: true, comicFit: 'auto', comicDirection: 'ltr', pdfView: 'automatic'},
    viewport: {width: 400, height: 800},
    signal: controller.signal,
    onLocation() {}, onSelection() {},
  });
  // Allow background adjacent preload to settle.
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(loads.includes(0) && loads.includes(1), `expected page 0 and adjacent preload page 1, got ${loads}`);
  assert.ok(requestedWidths.every(w => w <= 400), `expected viewport-aware width <= 400 at 1x DPR, got ${requestedWidths}`);
  // Navigating to page 1 should hit the preloaded LRU cache (no second load of page 1).
  const loadsBefore = loads.filter(p => p === 1).length;
  await view.navigate({kind: 'next'}, controller.signal);
  assert.equal(loads.filter(p => p === 1).length, loadsBefore);
  assert.equal(disposed.length, 0, 'page 0 must stay retained in the 7-page LRU cache');

  // Navigating across 10 pages must evict oldest entries to stay bounded at <= 7 cached surfaces.
  for (let p = 2; p <= 9; p++) {
    await view.navigate({kind: 'location', location: {format: 'cbz', page: p, progression: p / 11}}, controller.signal);
  }
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(disposed.length >= 2, `expected LRU eviction past 7 pages, got disposed=${disposed}`);
  await view.dispose();
});
