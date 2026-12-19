import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SubtitleSurface} from '../src/platform/playback/subtitle-surface.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer, one, tree} from './helpers/interaction-harness.mjs';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const readWeb = (relPath: string) => readFileSync(join(webRoot, relPath), 'utf8');

function fakeElement(rect = {left: 0, top: 0, width: 0, height: 0}) {
  let currentRect = rect;
  const listeners = new Map<string, Set<() => void>>();
  return {
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    parentElement: null as unknown,
    isConnected: true,
    offsetWidth: rect.width,
    setRect(next: {left: number; top: number; width: number; height: number}) {
      currentRect = next;
      this.offsetWidth = next.width;
    },
    getBoundingClientRect() {
      return {...currentRect};
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    matches() { return false; },
    contains() { return false; },
    toggleAttribute() {},
    animate() { return {cancel() {}, finished: Promise.resolve()}; },
  };
}

test('BUG-048: MediaSurface becomes visible when expandedSlot mounts after initial expanded render (lazy Live TV)', async t => {
  const observedNodes: unknown[] = [];
  let mutationCallbacks: Array<() => void> = [];
  let mutationDisconnected = 0;

  const origResizeObserver = globalThis.ResizeObserver;
  const origMutationObserver = globalThis.MutationObserver;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  class FakeResizeObserver {
    observe(node: unknown) { observedNodes.push(node); }
    disconnect() {}
  }
  class FakeMutationObserver {
    cb: () => void;
    constructor(cb: () => void) { this.cb = cb; mutationCallbacks.push(cb); }
    observe() {}
    disconnect() { mutationDisconnected++; }
  }

  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;
  globalThis.window = {addEventListener() {}, removeEventListener() {}} as unknown as Window & typeof globalThis;
  globalThis.document = {addEventListener() {}, removeEventListener() {}, activeElement: null} as unknown as Document;

  const surfaceEl = fakeElement({left: 0, top: 0, width: 0, height: 0});
  surfaceEl.parentElement = fakeElement({left: 0, top: 0, width: 1440, height: 900});

  const h = createRenderer({element: surfaceEl});
  t.after(() => {
    h.dispose();
    globalThis.ResizeObserver = origResizeObserver;
    globalThis.MutationObserver = origMutationObserver;
    globalThis.window = origWindow;
    globalThis.document = origDocument;
  });

  const mod = await componentModule(new URL('../src/kit/dock/MediaSurface.tsx', import.meta.url), {
    react: h.react,
    '@design': {springTiming: () => ({durationMs: 200}), springs: {player: {}}},
    '../Icon': {Icon: 'Icon'},
    './motion': {PlayerMorph: class { sample() { return {position: 0, velocity: 0}; } track() {} retarget() {} }},
    './geometry-event': {dockMotionEvent: 'dock-motion'},
    './use-motion': {useDockReducedMotion: () => false},
    './dock.module.css': {default: {mediaSurface: 'mediaSurface', surfacePicture: 'surfacePicture', surfaceExpand: 'surfaceExpand'}},
  });

  const dockSlot = {current: null as HTMLElement | null};
  const expandedSlot = {current: null as HTMLElement | null};
  let expandedSlotElement: HTMLElement | null = null;

  // 1. Live TV expands before LazyWatchVideoHost has mounted expandedSlot.
  h.render(() => mod.MediaSurface({children: 'video', expanded: true, hidden: false, dockSlot, expandedSlot, expandedSlotElement}));
  assert.equal(surfaceEl.style.visibility, 'hidden', 'stays hidden while expandedSlot is not mounted');
  assert.equal(mutationCallbacks.length, 1, 'attaches a one-shot MutationObserver fallback while waiting for lazy slot');

  // 2. LazyWatchVideoHost mounts the expanded slot and reports it via expandedSlotElement.
  const slot = fakeElement({left: 0, top: 0, width: 1440, height: 900});
  expandedSlot.current = slot as unknown as HTMLElement;
  expandedSlotElement = slot as unknown as HTMLElement;
  h.render(() => mod.MediaSurface({children: 'video', expanded: true, hidden: false, dockSlot, expandedSlot, expandedSlotElement}));

  assert.equal(surfaceEl.style.visibility, 'visible', 'becomes visible synchronously once expandedSlot mounts');
  assert.equal(surfaceEl.style.width, '1440px');
  assert.equal(surfaceEl.style.height, '900px');
  assert.equal(surfaceEl.style.transform, 'translate(0px, 0px)');
  assert.ok(observedNodes.includes(slot), 'attaches ResizeObserver to the late-mounted expandedSlot');
  assert.ok(mutationDisconnected >= 1, 'disconnects pending MutationObserver once slot arrives');

  // 3. Fallback path: caller updates ref without prop change -> MutationObserver triggers measurement.
  surfaceEl.style.visibility = 'hidden';
  surfaceEl.setRect({left: 0, top: 0, width: 0, height: 0});
  expandedSlot.current = null;
  expandedSlotElement = null;
  mutationCallbacks = [];
  const beforeDisconnect = mutationDisconnected;
  h.render(() => mod.MediaSurface({children: 'video', expanded: true, hidden: false, dockSlot, expandedSlot}));
  assert.equal(surfaceEl.style.visibility, 'hidden');
  assert.equal(mutationCallbacks.length, 1);

  const lateSlot = fakeElement({left: 0, top: 0, width: 1280, height: 720});
  expandedSlot.current = lateSlot as unknown as HTMLElement;
  mutationCallbacks[0]!();
  assert.equal(surfaceEl.style.visibility, 'visible', 'MutationObserver fallback reveals video surface when ref-only slot mounts');
  assert.equal(surfaceEl.style.width, '1280px');
  assert.equal(surfaceEl.style.height, '720px');
  assert.equal(mutationDisconnected, beforeDisconnect + 1, 'disconnects fallback observer after slot is found');

  const watchPlayback = readWeb('src/screens/watch/WatchPlayback.tsx');
  assert.match(watchPlayback, /snapshot\?\.starting\?\.display\.subject\.kind === 'channel'/, 'WatchPlayback pre-warms LazyWatchVideoHost on Live TV channel start');
  assert.match(watchPlayback, /expandedSlotElement=\{expandedSlotNode\}/, 'WatchPlayback passes committed expandedSlotElement to MediaSurface');
  assert.match(watchPlayback, /surfaceSlotRef=\{attachExpandedSlot\}/, 'WatchPlayback uses callback ref to observe lazy slot attachment');
});

test('BUG-049: ReadItemEntry renders Comic and EPUB detail pages with Read CTA, and detail loading/error paths never stick blank', async t => {
  async function mountReadItem(itemId: string, eligibility: any, session: any) {
    const h = createRenderer();
    t.after(() => h.dispose());

    const location = {href: `/item/${itemId}`, pathname: `/item/${itemId}`, search: {}, hash: '', state: {__TSR_key: `k-${itemId}`}};
    const router = {state: {location}, history: {canGoBack: () => true, back: () => {}}, navigate: async () => {}, subscribe: () => () => {}};
    const context: any = {
      isCurrent: () => true,
      effects: {back: () => {}, openHome: () => {}, reportError: () => {}},
      artwork: {foreground: (path: string) => path, ambient: () => undefined},
      session: () => ({viewer: {authority: 'local', role: 'owner', serverId: 's', accountId: 'a', profileId: 'p'}}),
      preferences: {getSnapshot: () => ({}), subscribe: () => () => {}},
    };
    const captured: any = {context, binding: {home: {effects: {reportError: () => {}}}, scopeKey: 'scope'}};

    const app = await componentModule(new URL('../src/screens/read/ReadItemEntry.tsx', import.meta.url), {
      react: {...h.react, cloneElement: (element: any, props: any) => ({...element, props: {...element.props, ...props}})},
      '@tanstack/react-router': {useLocation: () => router.state.location},
      '@i18n': {defaultI18n: {t: (key: string) => key, bytes: (v: number) => `${v} B`, number: (v: number) => String(v), duration: (v: number) => `${v}s`, percent: (v: number) => `${v}%`}},
      '@design': {generatedCoverTint: () => ({first: '#111', second: '#222'})},
      '@core/index.ts': {ApiError: class ApiError extends Error {}},
      '@core/reading-manifest-facts.ts': {readingDuration: (s: number) => s},
      '@core/filter-value-names.ts': {rememberFilterNames: () => {}},
      '@core/presentation/library-tabs.ts': {authorPredicate: (id: string) => id},
      '@portico/reader-core': {
        createReadingPublication: async () => ({contentsTarget: (index: number) => ({index}), dispose() {}}),
        isReaderComicFormat: (format: string) => format === 'cbz' || format === 'cbr' || format === 'cb7',
      },
      './contents-handoff': {stageContentsTarget: () => {}, retireContentsTarget: () => {}},
      '../../kit/reader/ReaderPanel': {ReaderContents: 'ReaderContents'},
      './save-file': {saveReadingFile: async () => {}},
      './fonts': {loadReadFonts: async () => {}},
      '../../route-registry-view': {useProtectedWebScreenContext: () => captured},
      '../../router': {router},
      '../../kit/Icon': {Icon: 'Icon'},
      '../../kit/controls': {Button: 'Button'},
      '../../kit/overlays': {Dialog: () => null, Menu: () => null, MenuGroup: 'MenuGroup', MenuItem: 'MenuItem'},
      '../../kit/overlays/shared': {usePhone: () => false},
      '../detail/context': {runScreenCommand: (_c: any, fn: () => void) => fn()},
      '../../kit/states': {Skeleton: 'Skeleton', StateView: 'StateView'},
      '../../kit/reader/ReadBookHero': {ReadBookFacts: 'ReadBookFacts', ReadMarksStrip: 'ReadMarksStrip'},
      '../../kit/layout': {Shelf: 'Shelf'},
      '../../kit/cards': {CoverCard: 'CoverCard'},
      '../../kit/title/CoverHero': {CoverHeroLink: 'CoverHeroLink'},
      '../../kit/title/TitleParts': {TitleFactsLine: 'TitleFactsLine'},
      '../../kit/frames': {TitleFrame: 'TitleFrame', AboutTable: 'AboutTable', PanelBlock: 'PanelBlock', PanelHeading: 'PanelHeading'},
      '../../kit/artwork': {GeneratedCover: 'GeneratedCover', WholeArtwork: 'WholeArtwork'},
      '../../kit/theme': {useWindowWidth: () => 1440},
      '../../kit/shell': {ServerMark: 'ServerMark'},
      '../browse/screen-context': {useLibraryScreenContext: () => context},
      './ReadMetadata': {ReadMetadata: 'ReadMetadata'},
      './bindings': {createReadBindings: () => ({
        client: {},
        authority: {isCurrent: () => true, subscribe: () => () => {}},
        open: async () => session,
        close: async () => {},
        dispose: async () => {},
      })},
      './navigation': {readChosenDestination: (id: string) => `/read/${id}`, readDestination: (id: string) => `/read/${id}`},
      './read-item.module.css': {default: {}},
      './useReadingFavorite': {useReadingFavorite: () => undefined},
      './ReadSavedAction': {useReadSaved: () => null},
      './ReadMarkAction': {useReadMark: () => null},
    });
    const render = () => tree(h.render(() => app.ReadItemEntry({itemId, eligibility})));
    for (let i = 0; i < 8; i++) { await Promise.resolve(); render(); }
    return render();
  }

  // 1. Comic detail page renders title, page count, and Read CTA.
  const comicTree = await mountReadItem(
    'itm_qxte1t414bwssr3p',
    {itemId: 'itm_qxte1t414bwssr3p', chosenSourceId: 'src-comic-1', versions: [{sourceId: 'src-comic-1', format: 'cbz', size: 2048, inventoryAvailable: true}]},
    {
      manifest: {
        sourceId: 'src-comic-1', revision: 'r1', format: 'cbz', size: 2048,
        pageNames: ['001.jpg', '002.jpg', '003.jpg', '004.jpg'],
        metadata: {title: 'Portico Walk Comic 001', coverUrl: '/v1/images/c1', libraryId: 'lib-comics'},
      },
      progress: async () => ({progress: null}),
      annotations: async () => ({entries: [], nextCursor: ''}),
    },
  );
  const comicHero = one(comicTree, 'TitleFrame');
  assert.equal(comicHero.props.title, 'Portico Walk Comic 001');
  assert.equal(comicHero.props.primary?.label, 'next.reader.read', 'Comic detail renders Read CTA');
  assert.equal(comicHero.props.primary?.icon, 'i-book');
  assert.ok(comicHero.props.metadata?.props?.parts?.some((p: {id: string}) => p.id === 'pages'), 'Comic detail derives page count from manifest.pageNames');

  // 2. EPUB detail page renders title and Read CTA.
  const epubTree = await mountReadItem(
    'itm_3svnzq3xpytvy80h',
    {itemId: 'itm_3svnzq3xpytvy80h', chosenSourceId: 'src-epub-1', versions: [{sourceId: 'src-epub-1', format: 'epub', size: 8192, inventoryAvailable: true}]},
    {
      manifest: {
        sourceId: 'src-epub-1', revision: 'r1', format: 'epub', size: 8192,
        contents: [{title: 'Chapter 1', section: 'ch1.xhtml', depth: 0}],
        metadata: {title: 'Pride and Prejudice', author: 'Jane Austen', coverUrl: '/v1/images/b1', libraryId: 'lib-books'},
      },
      progress: async () => ({progress: null}),
      annotations: async () => ({entries: [], nextCursor: ''}),
    },
  );
  const epubHero = one(epubTree, 'TitleFrame');
  assert.equal(epubHero.props.title, 'Pride and Prejudice');
  assert.equal(epubHero.props.primary?.label, 'next.reader.read', 'EPUB detail renders Read CTA');

  // 3. Loading clock and Item.route refusal guard prevent blank screens.
  const loadingTsx = readWeb('src/screens/detail/Loading.tsx');
  assert.match(loadingTsx, /Math\.max\(at,\s*performance\.now\(\)\s*-\s*started\)/, 'useLoadingClock clamps elapsed >= threshold so early timers cannot leave DetailLoading blank for 8s');

  const itemRoute = readWeb('src/screens/detail/Item.route.tsx');
  assert.match(itemRoute, /presentError\(error,\s*'detail'\)\.silent\s*\?\s*new ReadingError\('request_failed'\)\s*:\s*error/, 'ResolveItem never surfaces a silent cancellation error as a blank ScreenProblem on a live route');
});

test('BUG-061: Solid subtitles lift above bottom controls and Playback options popover clamps & avoids clipping Extra large', () => {
  const attrs = new Map<string, string>();
  const appended: Array<{textContent: string; removed?: boolean; remove(): void}> = [];
  const host = {
    ownerDocument: {
      createElement() {
        const el = {textContent: '', removed: false, remove() { this.removed = true; }};
        return el;
      },
      querySelector() { return null; },
      head: {append(el: any) { appended.push(el); }},
    } as unknown as Document,
    setAttribute(name: string, value: string) { attrs.set(name, value); },
    removeAttribute(name: string) { attrs.delete(name); },
    addTextTrack() { return {mode: 'disabled', cues: null, addCue() {}, removeCue() {}}; },
    textTracks: {length: 0},
  };

  const surface = new SubtitleSurface(host, {lift: false});
  surface.applyPreferences({
    size: 'extra-large',
    color: 'white',
    background: 'opaque',
    font: 'default',
    position: 'bottom',
    keepStyling: true,
    useSystemCaptionStyle: false,
  });

  assert.equal(attrs.get('data-portico-caption-position'), 'bottom', 'sets caption position attribute for CSS cue lift');
  assert.ok(attrs.get('data-portico-caption-style'), 'sets caption style key attribute');
  assert.match(appended.at(-1)!.textContent, /color:#fff;background-color:#000;/, 'Solid background renders white text on solid #000 box');

  surface.applyPreferences({
    size: 'medium',
    color: 'yellow',
    background: 'opaque',
    font: 'default',
    position: 'top',
    keepStyling: true,
    useSystemCaptionStyle: false,
  });
  assert.equal(attrs.get('data-portico-caption-position'), 'top', 'updates caption position attribute to top');

  surface.dispose();
  assert.equal(attrs.has('data-portico-caption-position'), false, 'cleans up caption position attribute on dispose');
  assert.equal(attrs.has('data-portico-caption-style'), false, 'cleans up caption style attribute on dispose');

  const dockCss = readWeb('src/kit/dock/dock.module.css');
  assert.match(dockCss, /::-webkit-media-text-track-container/, 'dock.module.css lifts WebKit/Chromium native text-track container');
  assert.match(dockCss, /\[data-controls-visible='true'\]::-webkit-media-text-track-container\s*\{[^}]*translateY\(max\(-196px/, 'cues lift clear of the bottom transport bar and dark scrim when controls are visible');
  assert.match(dockCss, /\[data-portico-caption-position='top'\]::-webkit-media-text-track-container/, 'top-positioned captions shift down instead of off-screen');

  const watchPlayback = readWeb('src/screens/watch/WatchPlayback.tsx');
  assert.match(watchPlayback, /data-controls-visible=\{expanded && !remotePlaying && controlsVisible \? 'true' : undefined\}/, 'video element reflects visible expanded controls for cue lift');

  const optionsCss = readWeb('src/kit/player/options.module.css');
  assert.match(optionsCss, /\.options\s*\{[^}]*max-height:\s*calc\(100%\s*-\s*180px\)/, 'Playback options popover stays clamped inside the viewport');
  assert.match(optionsCss, /\.columns\s*>\s*div\s*\{[^}]*overflow-y:\s*auto/, 'Playback options columns scroll vertically when a title has 25+ tracks');
  assert.match(optionsCss, /\.styleSegments\.styleSegments\s*\{[^}]*display:\s*flex;\s*flex-wrap:\s*wrap/, 'Subtitle style segments use flexible sizing so Extra large never clips');
});
