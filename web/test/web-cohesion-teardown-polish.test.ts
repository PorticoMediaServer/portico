import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {libraryAddressKey} from '../src/screens/browse/address-query.ts';
import {TITLE_ART_WAIT_MS} from '../src/platform/card-title-motion.ts';
import {isReadItemKind} from '../src/screens/detail/read-resolution.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer} from './helpers/interaction-harness.mjs';

const read = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

test('libraryAddressKey keeps the same opening across tab switches and filters while separating entity sub-pages and other libraries', () => {
  const discover = libraryAddressKey({pathname: '/library/movies', search: {}});
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {view: 'discover'}}), discover);
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {view: 'browse', pivot: 'movies'}}), discover);
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {view: 'browse', pivot: 'collections'}}), discover);
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {view: 'browse', pivot: 'shows', tab: 'recent'}}), discover);
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {unmatched: true}}), discover);
  assert.equal(libraryAddressKey({pathname: '/library/movies', search: {view: 'browse', pivot: 'movies', query: {field: 'year'}, sort: [{field: 'title', direction: 'asc'}]}}), discover);

  const show = libraryAddressKey({pathname: '/library/movies', search: {view: 'show', entityId: 'show-1'}});
  const collection = libraryAddressKey({pathname: '/library/movies', search: {view: 'collection', entityId: 'col-1'}});
  const mixes = libraryAddressKey({pathname: '/library/movies', search: {view: 'discover', section: 'mixes'}});
  const otherLibrary = libraryAddressKey({pathname: '/library/tv', search: {}});
  assert.notEqual(show, discover);
  assert.notEqual(collection, show);
  assert.notEqual(mixes, discover);
  assert.notEqual(otherLibrary, discover);
});

test('card-to-detail motion wait budget stays within 120ms and router enables scrollRestoration', () => {
  assert.equal(TITLE_ART_WAIT_MS, 120);
  assert.equal(isReadItemKind('ebook'), true);
  assert.equal(isReadItemKind('comic'), true);
  assert.equal(isReadItemKind('movie'), false);
  assert.equal(isReadItemKind('episode'), false);
  assert.equal(isReadItemKind('book'), false);
  const routerSource = read('../src/router.tsx');
  assert.match(routerSource, /scrollRestoration:\s*true,\s*scrollRestorationBehavior:\s*'instant'/);
});

test('useReducedMotion shares a single document-root MutationObserver without subtree: true and disconnects on last unmount', async () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {window: g.window, document: g.document, MutationObserver: g.MutationObserver};
  let constructed = 0, disconnects = 0;
  const observed: Array<{target: unknown; options: MutationObserverInit | undefined}> = [];
  let onMutation: (() => void) | undefined;
  let mediaMatches = false;
  const mediaListeners = new Set<() => void>();
  const docElement = {dataset: {} as Record<string, string>};
  const body = {dataset: {} as Record<string, string>};
  g.document = {documentElement: docElement, body};
  g.window = {
    matchMedia: () => ({
      get matches() { return mediaMatches; },
      addEventListener: (_type: string, fn: () => void) => { mediaListeners.add(fn); },
      removeEventListener: (_type: string, fn: () => void) => { mediaListeners.delete(fn); },
    }),
  };
  g.MutationObserver = class FakeMutationObserver {
    constructor(cb: () => void) { constructed++; onMutation = cb; }
    observe(target: unknown, options?: MutationObserverInit) { observed.push({target, options}); }
    disconnect() { disconnects++; }
  };
  const h = createRenderer();
  const cleanups: Array<() => void> = [];
  const react = {
    ...h.react,
    useSyncExternalStore: (subscribe: (cb: () => void) => () => void, getSnapshot: () => boolean) => {
      const sub = h.react.useRef<(() => void) | undefined>(undefined);
      if (!sub.current) {
        sub.current = subscribe(() => {});
        cleanups.push(sub.current);
      }
      return getSnapshot();
    },
  };
  try {
    const shared = await componentModule(new URL('../src/kit/overlays/shared.ts', import.meta.url), {
      react,
      '@design': {easings: {out: 'ease-out', in: 'ease-in'}, motion: {standard: 180, quick: 120}, reducedMotion: {durationMs: 160, easing: 'linear'}},
      '../layout/removal-focus-owner': {captureListFocusReturn: () => undefined},
    });
    const readBoth = () => h.render(() => [shared.useReducedMotion(), shared.useReducedMotion()]);
    assert.deepEqual(readBoth(), [false, false]);
    assert.equal(constructed, 1, 'multiple callers share a single MutationObserver');
    assert.ok(observed.every(entry => !entry.options?.subtree), 'observer must not use subtree: true');
    docElement.dataset.reduceMotion = 'true';
    onMutation?.();
    assert.deepEqual(readBoth(), [true, true]);
    docElement.dataset.reduceMotion = 'false';
    mediaMatches = true;
    for (const listener of mediaListeners) listener();
    assert.deepEqual(readBoth(), [true, true]);
    for (const off of cleanups) off();
    assert.equal(disconnects, 1, 'singleton observer disconnects when last subscriber leaves');
    assert.equal(mediaListeners.size, 0, 'matchMedia listener removed when last subscriber leaves');
  } finally {
    h.dispose();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
  }
});

test('DesktopNavigation underline, topbar view-transition pinning, CardFrame CSS layout, and hover/control polish stay wired', () => {
  const nav = read('../src/shell/DesktopNavigation.tsx');
  assert.match(nav, /<DesktopNavigationUnderline\s+list=\{destinations\}\s*\/>/);
  const shellCss = read('../src/shell/shell.module.css');
  assert.doesNotMatch(shellCss, /\.navUnderline\s*\{\s*display:\s*none;/);
  assert.match(shellCss, /\.navUnderline\s*\{[^}]*background:\s*var\(--color-accent\)/);

  const bootstrapCss = read('../src/bootstrap.css');
  assert.match(bootstrapCss, /::view-transition-old\(nav\),\s*::view-transition-old\(nav-tabs\)\s*\{\s*display:\s*none;\s*\}/);
  assert.match(bootstrapCss, /::view-transition-new\(nav\),\s*::view-transition-new\(nav-tabs\)\s*\{\s*animation:\s*none;\s*\}/);

  const cardFrame = read('../src/kit/cards/CardFrame.tsx');
  assert.doesNotMatch(cardFrame, /ResizeObserver|offsetLeft|offsetTop|getComputedStyle/);

  const cardsCss = read('../src/kit/cards/cards.module.css');
  assert.match(cardsCss, /\.card:hover\s*\{\s*--cards-art-scale:1\.045;\s*\}/);
  assert.match(cardsCss, /\.card:hover \.selection\s*\{\s*opacity:1;\s*transition-delay:360ms;\s*\}/);
  assert.match(cardsCss, /\.selecting \.selection,[^}]*transition-delay:0ms;/);
  assert.doesNotMatch(cardsCss, /\.tooltip\s*\{\s*display:none;/);
  assert.doesNotMatch(cardsCss, /\.selectionHint\s*\{\s*display:none;/);

  const controlsCss = read('../src/kit/controls/controls.module.css');
  assert.doesNotMatch(controlsCss, /\.button\s*\{[^}]*box-shadow\s+180ms/);
  assert.match(controlsCss, /\.chip:active:not\(:disabled\)\s*\{\s*transform:\s*scale\(\.97\);\s*\}/);
  assert.match(controlsCss, /\.tab\s*\{[^}]*transition:\s*color\s+160ms\s+var\(--ease-out\)/);

  const titleCss = read('../src/kit/frames/title.module.css');
  assert.doesNotMatch(titleCss, /--motion-fast/);
});
