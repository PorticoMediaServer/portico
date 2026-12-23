import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {artworkDpr, heroBackdropPixels} from '../src/shell/artwork.ts';
import {subscribeOverlayPortalTarget} from '../src/kit/overlays/portal-target.ts';
import {playbackStructuralEqual, watchRouteSnapshotEqual} from '../src/screens/watch/playback-snapshot-selector.ts';
import type {WebPlaybackRuntimeSnapshot} from '../src/platform/playback/types.ts';
import {componentModule} from './helpers/component-harness.mjs';
import {createRenderer} from './helpers/interaction-harness.mjs';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(webRoot, 'src');

function readWeb(relPath: string): string {
  return readFileSync(join(webRoot, relPath), 'utf8');
}

function walkFiles(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, suffix));
    else if (entry.name.endsWith(suffix)) out.push(full);
  }
  return out;
}

function mockSnapshot(overrides: Partial<WebPlaybackRuntimeSnapshot> = {}): WebPlaybackRuntimeSnapshot {
  const scope = {serverId: 'srv-1', viewerId: 'viewer-1', authorityKey: 'auth-1'};
  const fence = {
    kind: 'queue',
    playback: {scope, run: 1},
    sessionId: 'sess-1',
    generation: 1,
    sourceId: 'src-1',
    itemId: 'item-1',
    entryId: 'entry-1',
  } as unknown as NonNullable<WebPlaybackRuntimeSnapshot['fence']>;
  const presentation = {
    kind: 'video',
    fence,
    subject: {kind: 'video', item: {id: 'item-1', title: 'Movie'}},
    posterUrl: '/v1/images/p',
    backdropUrl: '/v1/images/b',
    positionSeconds: 10,
    durationSeconds: 3600,
    bufferedSeconds: 60,
    bufferedRanges: [{startSeconds: 0, endSeconds: 60}],
    playing: true,
    expanded: true,
    finished: false,
    volume: 1,
    muted: false,
    rate: 1,
    controls: ['play-pause', 'seek', 'next'] as const,
  } as unknown as NonNullable<WebPlaybackRuntimeSnapshot['presentation']>;
  return {
    sequence: 1,
    disposed: false,
    authority: 'auth-1' as unknown as WebPlaybackRuntimeSnapshot['authority'],
    nativeVideoSurfaceActive: false,
    fence,
    playback: {phase: 'playing', intent: 'playing', intentId: 1, playbackRun: 1} as unknown as WebPlaybackRuntimeSnapshot['playback'],
    presentation,
    presentations: [presentation],
    dock: {
      local: {kind: 'video', fence, playing: true, expanded: true, queue: true, positionSeconds: 10} as unknown as NonNullable<WebPlaybackRuntimeSnapshot['dock']['local']>,
      parkedAudio: null,
      resumeVideo: null,
      remote: null,
    },
    ...overrides,
  } as WebPlaybackRuntimeSnapshot;
}

test('P2 bundle splitting: heavy dependencies and non-boot surfaces remain lazy-loaded', () => {
  const viteConfig = readWeb('vite.config.ts');
  assert.match(viteConfig, /moduleSideEffects/, 'vite.config.ts keeps pure re-export barrel treeshaking');

  const registry = readWeb('src/route-registry-view.tsx');
  assert.match(registry, /import\.meta\.glob<WebScreenModule>\('\.\/screens\/\*\*\/\*\.route\.tsx'\)/, 'screen routes use lazy import.meta.glob');
  assert.doesNotMatch(registry, /import\.meta\.glob<WebScreenModule>\('\.\/screens\/\*\*\/\*\.route\.tsx',\s*\{eager:\s*true\}\)/, 'screen routes are never eagerly globbed');

  const settingsPlatform = readWeb('src/platform/web-settings-platform.ts');
  assert.doesNotMatch(settingsPlatform, /^\s*import\s+(?!type\b).*settings-spec/m, 'settings-spec is not eagerly imported at boot');

  const polyfills = readWeb('src/platform/polyfills.ts');
  assert.doesNotMatch(polyfills, /^\s*import\s+.*@noble\//m, '@noble crypto polyfills are not statically bundled into entry');
  assert.match(polyfills, /import\('@noble\/curves/, '@noble polyfills load only when browser WebCrypto lacks Ed25519/X25519');

  const runtime = readWeb('src/platform/playback/runtime.ts');
  assert.match(runtime, /import\('hls\.js'\)/, 'hls.js remains lazily imported on playback');
  assert.match(runtime, /createLazyDecodeAudioRender/, 'WebAudio DecodeAudioRender is lazily imported on audio playback');
  assert.doesNotMatch(runtime, /^\s*import\s+\{[^}]*\bDecodeAudioRender\b[^}]*\}\s+from\s+'\.\/DecodeAudioRender'/m, 'DecodeAudioRender is not statically imported in runtime');

  const watchPlayback = readWeb('src/screens/watch/WatchPlayback.tsx');
  assert.match(watchPlayback, /lazy\(\(\)\s*=>\s*import\('\.\/WatchVideoHost'\)/, 'video player and prompt overlays stay out of idle Home boot');
  assert.match(watchPlayback, /lazy\(\(\)\s*=>\s*import\('\.\/WatchStartStates'\)/, 'playback start/failure overlays load lazily');
  assert.match(watchPlayback, /lazy\(\(\)\s*=>\s*import\('\.\.\/\.\.\/kit\/player\/CastPlayback'\)/, 'Cast/PlayOn UI loads lazily only when remote/panel is active');

  const libraryRoute = readWeb('src/screens/browse/Library.route.tsx');
  assert.match(libraryRoute, /lazy\(\(\)\s*=>\s*import\('\.\.\/read\/ReadLibraryEntry'\)/, 'books library subview is lazy-loaded');

  const mediaOps = readWeb('src/screens/settings/route-sections/server-media-ops.tsx');
  assert.match(mediaOps, /lazy\(\(\)\s*=>\s*import\('\.\.\/\.\.\/live\/owner\/OwnerSourcesPage'\)/, 'admin Live TV sources page loads lazily');
  assert.match(mediaOps, /lazy\(\(\)\s*=>\s*import\('\.\.\/server\/channels\/LibraryChannelsPage'\)/, 'admin library channels page loads lazily');

  const remoteMeta = readWeb('src/screens/settings/route-sections/server-remote-metadata.tsx');
  assert.match(remoteMeta, /lazy\(\(\)\s*=>\s*import\('\.\.\/remote-sources\/RemoteSourcesPage'\)/, 'admin remote sources page loads lazily');
  assert.match(remoteMeta, /lazy\(\(\)\s*=>\s*import\('\.\.\/metadata\/MetadataSettingsPage'\)/, 'admin metadata settings page loads lazily');

  const signinPeople = readWeb('src/screens/settings/route-sections/server-signin-people.tsx');
  assert.match(signinPeople, /lazy\(\(\)\s*=>\s*import\('\.\.\/People'\)/, 'admin people management screen loads lazily');

  const frameParts = readWeb('src/kit/frames/parts.tsx');
  assert.doesNotMatch(frameParts, /SettingsGroups/, 'generic frame parts do not pull SettingsGroups CSS into non-settings routes');
});

test('P2 CSS compositor & VRAM discipline: no animated box-shadow, no giant blurs, no permanent card layer promotion', () => {
  const cssFiles = walkFiles(srcRoot, '.css');
  assert.ok(cssFiles.length > 20, 'expected CSS modules under web/src');

  const boxShadowTransitions: string[] = [];
  const giantBlurs: string[] = [];
  const unexpectedWillChange: string[] = [];

  for (const file of cssFiles) {
    const rel = relative(webRoot, file);
    const content = readFileSync(file, 'utf8');
    const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '');

    if (/transition\s*:[^;]*\bbox-shadow\b/i.test(stripped)) {
      boxShadowTransitions.push(rel);
    }

    for (const match of stripped.matchAll(/(?<!backdrop-)filter\s*:[^;]*\bblur\(\s*(\d+(?:\.\d+)?)px\s*\)/gi)) {
      const radius = Number(match[1]);
      if (radius >= 60) giantBlurs.push(`${rel}: blur(${radius}px)`);
    }

    if (/\bwill-change\s*:/i.test(stripped) && rel !== 'src/bootstrap.css') {
      unexpectedWillChange.push(rel);
    }
  }

  assert.deepEqual(boxShadowTransitions, [], 'no CSS file transitions box-shadow (triggers per-frame repaint)');
  assert.deepEqual(giantBlurs, [], 'no un-downscaled giant filter: blur(>=60px) (must use downscaled transform scale(4))');
  assert.deepEqual(unexpectedWillChange, [], 'will-change is restricted to transient title artwork transitions in bootstrap.css');

  const cardsCss = readWeb('src/kit/cards/cards.module.css');
  assert.match(cardsCss, /@media\s*\(hover:\s*hover\)\s*\{[\s\S]*?\.card:hover\s+\.more[\s\S]*?backdrop-filter:\s*blur\(12px\)/, 'card hover controls gate backdrop-filter behind active hover/focus');
  assert.doesNotMatch(cardsCss, /\.more,\s*\.notInterested\s*\{[^}]*backdrop-filter:/, 'resting card controls do not carry permanent backdrop-filter layers');

  const titleCss = readWeb('src/kit/frames/title.module.css');
  assert.match(titleCss, /\.title\[data-collapsed\]\s+\.bar,\s*\.title\[data-held\]\s+\.bar\s*\{[^}]*backdrop-filter:/, 'TitleFrame bar enables backdrop-filter only when collapsed or held');

  const readerCss = readWeb('src/kit/reader/reader.module.css');
  assert.match(readerCss, /\.zoomPill\[data-shown\]\s*\{[^}]*backdrop-filter:/, 'reader zoomPill enables backdrop-filter only when shown');

  const upNextCss = readWeb('src/kit/player/up-next.module.css');
  assert.doesNotMatch(upNextCss, /\.actions\s+\.secondary\{[^}]*backdrop-filter:/, 'UpNext button avoids nested backdrop-filter inside blurred card');

  const fixedPageCss = readWeb('src/screens/read/fixed-page.module.css');
  assert.doesNotMatch(fixedPageCss, /\.counter\s*\{[^}]*backdrop-filter:/, 'fixed-page counter avoids nested backdrop-filter inside blurred toolbar');

  const liveCss = readWeb('src/screens/live/live.module.css');
  assert.match(liveCss, /\.guideRow\s*\{[^}]*contain:/, 'EPG guide rows declare CSS containment');
  assert.match(liveCss, /\.guideCell\s*\{[^}]*contain:/, 'EPG guide cells declare CSS containment');
});

test('P2 image sizing, decoding & lazy loading: bounded DPR/hero widths and async decoding everywhere', () => {
  const prevDpr = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  try {
    Object.defineProperty(globalThis, 'devicePixelRatio', {value: 3, configurable: true});
    assert.equal(artworkDpr(), 2, 'artworkDpr caps 3x mobile displays at 2');
    assert.equal(heroBackdropPixels(390, 'phone-web'), 780, 'phone hero stays bounded below 960px');
    assert.equal(heroBackdropPixels(600, 'phone-web'), 960, 'phone hero caps at 960px');
    assert.equal(heroBackdropPixels(900, 'tablet', 'medium'), 1280, 'medium hero caps at 1280px');
    assert.equal(heroBackdropPixels(2560, 'desktop'), 1920, '4K desktop hero caps at 1920px');

    Object.defineProperty(globalThis, 'devicePixelRatio', {value: 1, configurable: true});
    assert.equal(artworkDpr(), 1);
    assert.equal(heroBackdropPixels(1280, 'desktop'), 1280);
  } finally {
    if (prevDpr) Object.defineProperty(globalThis, 'devicePixelRatio', prevDpr);
    else delete (globalThis as {devicePixelRatio?: number}).devicePixelRatio;
  }

  const tsxFiles = walkFiles(srcRoot, '.tsx').filter(file => !file.includes('/src/dev/'));
  const missingAsync: string[] = [];
  for (const file of tsxFiles) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(/<img\b[^>]*>/g)) {
      if (!/\bdecoding=["']async["']/.test(match[0])) {
        missingAsync.push(`${file.slice(webRoot.length + 1)}: ${match[0].slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(missingAsync, [], 'every production <img> tag sets decoding="async"');

  const artworkTsx = readWeb('src/kit/artwork/Artwork.tsx');
  assert.match(artworkTsx, /decoding="async"\s+loading=\{loading\}\s+fetchPriority=\{fetchPriority\}/, 'Artwork passes decoding, loading, and fetchPriority to <img>');

  const ambientTsx = readWeb('src/kit/artwork/AmbientArt.tsx');
  assert.match(ambientTsx, /fetchPriority="low"/, 'AmbientArt sets low fetchPriority on blurred wash images');

  const heroArtTsx = readWeb('src/screens/home/HeroArtwork.tsx');
  assert.match(heroArtTsx, /heroPosterWash[^>]*>.*artwork\.foreground\(poster,\s*160,/, 'hero poster wash requests 160px thumbnail instead of full hero width');

  const pagedShelf = readWeb('src/screens/browse/PagedShelf.tsx');
  assert.match(pagedShelf, /observeHomeIntersection/, 'PagedShelf uses pooled IntersectionObserver');
  assert.doesNotMatch(pagedShelf, /new IntersectionObserver/, 'PagedShelf does not allocate per-shelf IntersectionObserver');
});

test('P2 playback-tick isolation: 2-4 Hz clock ticks do not trigger structural equality changes', () => {
  const base = mockSnapshot();
  const nextTick = mockSnapshot({
    sequence: 42,
    presentation: {
      ...base.presentation!,
      positionSeconds: 10.5,
      bufferedSeconds: 95,
      bufferedRanges: [{startSeconds: 0, endSeconds: 95}],
    },
    presentations: [{
      ...base.presentation!,
      positionSeconds: 10.5,
      bufferedSeconds: 95,
      bufferedRanges: [{startSeconds: 0, endSeconds: 95}],
    }],
    dock: {
      ...base.dock,
      local: {...base.dock.local!, positionSeconds: 10.5} as unknown as NonNullable<WebPlaybackRuntimeSnapshot['dock']['local']>,
    },
  });

  assert.equal(playbackStructuralEqual(base, nextTick), true, 'WatchPlayback ignores pure position/buffer ticks');
  assert.equal(watchRouteSnapshotEqual(base, nextTick), true, 'RegisteredWatchPlayback ignores VOD position/buffer ticks');

  const paused = mockSnapshot({
    presentation: {...base.presentation!, playing: false},
    dock: {...base.dock, local: {...base.dock.local!, playing: false}},
  });
  assert.equal(playbackStructuralEqual(base, paused), false, 'play/pause transition triggers structural update');

  const collapsed = mockSnapshot({
    presentation: {...base.presentation!, expanded: false},
    dock: {...base.dock, local: {...base.dock.local!, expanded: false}},
  });
  assert.equal(playbackStructuralEqual(base, collapsed), false, 'expand/collapse transition triggers structural update');

  const liveFence = {
    kind: 'channel',
    playback: {scope: {serverId: 'srv-1', viewerId: 'viewer-1', authorityKey: 'auth-1'}, run: 1},
    channelKind: 'live-source',
    channelId: 'ch-1',
    channelGeneration: 'gen-1',
    sessionId: 's1',
    generation: 1,
    sourceId: 'src-1',
  } as unknown as NonNullable<WebPlaybackRuntimeSnapshot['fence']>;
  const liveBase = mockSnapshot({
    fence: liveFence,
    presentation: {...base.presentation!, fence: liveFence, positionSeconds: 100.1},
    presentations: [{...base.presentation!, fence: liveFence, positionSeconds: 100.1}],
    dock: {...base.dock, local: {...base.dock.local!, fence: liveFence, expanded: true}},
  });
  const liveSameSecond = mockSnapshot({
    fence: liveFence,
    presentation: {...liveBase.presentation!, positionSeconds: 100.8},
    presentations: [{...liveBase.presentation!, positionSeconds: 100.8}],
    dock: liveBase.dock,
  });
  const liveNextSecond = mockSnapshot({
    fence: liveFence,
    presentation: {...liveBase.presentation!, positionSeconds: 101.0},
    presentations: [{...liveBase.presentation!, positionSeconds: 101.0}],
    dock: liveBase.dock,
  });
  assert.equal(watchRouteSnapshotEqual(liveBase, liveSameSecond), true, 'expanded live channel skips sub-second ticks');
  assert.equal(watchRouteSnapshotEqual(liveBase, liveNextSecond), false, 'expanded live channel updates on whole-second changes');
});

test('P2 global listener pooling: fullscreen, card hold, resize, and scroll share single document/window listeners', async () => {
  // 1. Portal target fullscreen pooling: 15 subscribers attach only 1 fullscreenchange listener.
  let fsAdds = 0, fsRemoves = 0;
  const fakeDoc = new EventTarget();
  const origAdd = fakeDoc.addEventListener.bind(fakeDoc);
  const origRemove = fakeDoc.removeEventListener.bind(fakeDoc);
  fakeDoc.addEventListener = (type, listener, options) => { if (type === 'fullscreenchange') fsAdds++; return origAdd(type, listener, options); };
  fakeDoc.removeEventListener = (type, listener, options) => { if (type === 'fullscreenchange') fsRemoves++; return origRemove(type, listener, options); };

  let notifications = 0;
  const unsubs = Array.from({length: 15}, () => subscribeOverlayPortalTarget(() => { notifications++; }, fakeDoc));
  assert.equal(fsAdds, 1, '15 overlay portal subscribers attach only 1 fullscreenchange listener');
  fakeDoc.dispatchEvent(new Event('fullscreenchange'));
  assert.equal(notifications, 15, 'all 15 subscribers receive the pooled fullscreenchange event');
  for (const off of unsubs) off();
  assert.equal(fsRemoves, 1, 'removing all subscribers detaches the single shared fullscreenchange listener');

  // 2. Idle useCardHold mounts attach ZERO window blur/scroll or document visibilitychange listeners.
  const winCounts = new Map<string, number>();
  const docCounts = new Map<string, number>();
  const track = (map: Map<string, number>, type: string, delta: number) => map.set(type, (map.get(type) ?? 0) + delta);
  const oldWin = globalThis.window, oldDoc = globalThis.document;
  globalThis.window = {
    addEventListener(type: string) { track(winCounts, type, 1); },
    removeEventListener(type: string) { track(winCounts, type, -1); },
  } as unknown as Window & typeof globalThis;
  globalThis.document = {
    addEventListener(type: string) { track(docCounts, type, 1); },
    removeEventListener(type: string) { track(docCounts, type, -1); },
  } as unknown as Document;

  const h = createRenderer();
  try {
    const holdMod = await componentModule(new URL('../src/kit/cards/useCardHold.ts', import.meta.url), {
      react: h.react,
      '../layout/retained-paint': {useRetainedLayoutPaint: () => false},
    });
    h.render(() => {
      holdMod.useCardHold({row: {id: 'a'}});
      return null;
    });
    assert.equal(winCounts.get('blur') ?? 0, 0, 'idle card attaches 0 window.blur listeners');
    assert.equal(winCounts.get('scroll') ?? 0, 0, 'idle card attaches 0 window.scroll capture listeners');
    assert.equal(docCounts.get('visibilitychange') ?? 0, 0, 'idle card attaches 0 document.visibilitychange listeners');
  } finally {
    h.dispose();
    globalThis.window = oldWin;
    globalThis.document = oldDoc;
  }

  // 3. WindowedGrid & GuideScreen virtualization + formatter caching checks.
  const windowedGrid = readWeb('src/kit/layout/WindowedGrid.tsx');
  assert.match(windowedGrid, /nextRange\.first\s*===\s*range\.first\s*&&\s*nextRange\.last\s*===\s*range\.last/, 'WindowedGrid skips intra-row scroll re-renders when quantized window is unchanged');

  const guideScreen = readWeb('src/screens/live/GuideScreen.tsx');
  assert.match(guideScreen, /memo\(function GuideGridRow/, 'GuideScreen memoizes GuideGridRow');
  assert.match(guideScreen, /memo\(function GuideListRow/, 'GuideScreen memoizes GuideListRow');
  assert.match(guideScreen, /Intl\.DateTimeFormat/, 'GuideScreen caches Intl.DateTimeFormat instances');
  assert.match(guideScreen, /defensiveRowWindow|rows\.length\s*>\s*48/, 'GuideScreen defensively virtualizes large channel lists even without onVisibleWindow');
});

test('a panel fact the snapshot does not carry still redraws the player when it changes', () => {
  const base = mockSnapshot({panelRevision: 3});
  assert.equal(playbackStructuralEqual(base, {...base, sequence: base.sequence + 1}), true);
  assert.equal(playbackStructuralEqual(base, {...base, panelRevision: 4}), false, 'the sleep timer or a subtitle search answered');
});
