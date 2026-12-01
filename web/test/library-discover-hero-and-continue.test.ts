import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {defaultI18n} from '@i18n';
import type {ContentEntry, ContentSection, LibraryContentService, LibraryContentSnapshot} from '@core/library-content.ts';
import {transformTsx} from './transform-tsx.mjs';

(globalThis as {devicePixelRatio?: number}).devicePixelRatio = 1;
registerHooks({load(url, context, next) {
  if (url.endsWith('.module.css')) return {format: 'module', source: 'export default new Proxy({}, {get: (_, key) => String(key)});', shortCircuit: true};
  if (url.endsWith('.tsx')) return {format: 'module', source: transformTsx(url), shortCircuit: true};
  return next(url, context);
}});

const {isWideDiscoverSection, selectDiscoverHero} = await import('../src/screens/browse/discover-hero.ts');
const {BrowseEntryCard} = await import('../src/screens/browse/EntryCard.tsx');
const {LibraryDiscoveryScreen} = await import('../src/screens/browse/Discovery.tsx');
const {LibraryScreen} = await import('../src/screens/browse/Library.tsx');

const env = {t: defaultI18n.t, locale: 'en-US'};

const episode: ContentEntry = {
  id: 'ep-dark-matter-s1e2',
  libraryId: 'lib-tv',
  kind: 'episode',
  title: 'Trip of a Lifetime',
  show: {id: 'show-dark-matter', name: 'Dark Matter'},
  seasonNumber: 1,
  episodeNumber: 2,
  year: 2024,
  contentRating: 'TV-MA',
  genres: ['Sci-Fi', 'Thriller'],
  overview: 'Jason wakes up in a version of Chicago that feels eerily unfamiliar.',
  duration: 3600,
  progressSeconds: 1800,
  stillUrl: '/art/ep-s1e2-still.jpg',
  posterUrl: '/art/ep-s1e2-still.jpg',
  playback: {itemId: 'ep-dark-matter-s1e2', startSeconds: 1800},
};

const showWithBackdrop: ContentEntry = {
  id: 'show-severance',
  libraryId: 'lib-tv',
  kind: 'show',
  title: 'Severance',
  year: 2022,
  contentRating: 'TV-MA',
  seasonCount: 2,
  genres: ['Drama', 'Sci-Fi'],
  overview: 'Mark leads a team of office workers whose memories have been surgically divided.',
  posterUrl: '/art/severance-poster.jpg',
  backdropUrl: '/art/severance-backdrop.jpg',
};

const showPosterOnly: ContentEntry = {
  id: 'show-silo',
  libraryId: 'lib-tv',
  kind: 'show',
  title: 'Silo',
  year: 2023,
  seasonCount: 2,
  posterUrl: '/art/silo-poster.jpg',
};

const movieInProgress: ContentEntry = {
  id: 'movie-dune',
  libraryId: 'lib-movies',
  kind: 'movie',
  title: 'Dune',
  year: 2021,
  contentRating: 'PG-13',
  genres: ['Sci-Fi', 'Adventure'],
  overview: 'Paul Atreides travels to the most dangerous planet in the universe.',
  duration: 9300,
  progressSeconds: 4650,
  posterUrl: '/art/dune-poster.jpg',
  backdropUrl: '/art/dune-backdrop.jpg',
  playback: {itemId: 'movie-dune', startSeconds: 4650},
};

const albumEntry: ContentEntry = {
  id: 'album-ram',
  libraryId: 'lib-music',
  kind: 'album',
  title: 'Random Access Memories',
  artist: {id: 'artist-daft', name: 'Daft Punk'},
  year: 2013,
  posterUrl: '/art/ram-cover.jpg',
};

function makeSection(overrides: Partial<ContentSection> & Pick<ContentSection, 'id' | 'entries'>): ContentSection {
  return {
    type: 'rail',
    heading: {key: `library.landing.${overrides.id}`, fallback: overrides.id === 'continue' ? 'Continue Watching' : overrides.id === 'recently_released' ? 'Recently Released' : 'Recently Added'},
    totalCount: overrides.entries.length,
    nextCursor: '',
    ...overrides,
  };
}

function recordingArtwork() {
  const foregroundCalls: Array<{path?: string; width: number; aspect: number; group?: string}> = [];
  const ambientCalls: Array<{path?: string; group?: string}> = [];
  const artwork = {
    foreground(path: string | undefined, width: number, aspect: number, options?: {group?: string}) {
      foregroundCalls.push({path, width, aspect, group: options?.group});
      if (!path) return undefined;
      return {key: `${path}@${aspect.toFixed(2)}`, url: path};
    },
    ambient(path: string | undefined, options?: {group?: string}) {
      ambientCalls.push({path, group: options?.group});
      if (!path) return undefined;
      return {key: `ambient:${path}`, url: path};
    },
  };
  return {artwork: artwork as never, foregroundCalls, ambientCalls};
}

function makeContentService(sections: readonly ContentSection[], libraryKind = 'tv', libraryId = 'lib-tv'): LibraryContentService {
  const snapshot: LibraryContentSnapshot = {
    generation: 1,
    scope: {viewerId: 'viewer-1', serverId: 'server-1'},
    route: {libraryId, view: 'discover'},
    phase: 'ready',
    projection: {
      heading: {key: 'library.tab.discover', fallback: 'TV Shows'},
      scope: {serverId: 'server-1', libraryId, libraryKind, view: 'discover', entityId: ''},
      navigation: [],
      query: {sort: '', direction: '', category: '', q: '', limit: 24, searchMode: 'none'},
      sorts: [],
      filters: [],
      sections,
    },
    sections,
    pagination: {cursor: null, canPrevious: false, next: []},
    error: null,
    appended: sections,
  };
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    select: async () => {},
    next: async () => {},
    retry: async () => {},
    dispose: () => {},
  } as unknown as LibraryContentService;
}

test('selectDiscoverHero prioritizes Continue Watching episode with show title, episode kicker, progress, and resume label', () => {
  const sections = [
    makeSection({id: 'continue', shape: 'landscape', entries: [episode]}),
    makeSection({id: 'recently_added', shape: 'poster', entries: [showWithBackdrop]}),
  ];
  const hero = selectDiscoverHero(sections, 'tv', env);
  assert.ok(hero);
  assert.equal(hero.id, episode.id);
  assert.equal(hero.title, 'Dark Matter');
  assert.equal(hero.reason, 'Continue Watching · S1 E2 · Trip of a Lifetime');
  assert.equal(hero.artwork.backdropUrl, '/art/ep-s1e2-still.jpg');
  assert.equal(hero.progress, 0.5);
  assert.equal(hero.remaining, '30 min left');
  assert.equal(hero.resume, true);
  assert.equal(hero.playLabel, 'Resume S1 E2');
  assert.equal(hero.overview, episode.overview);
  assert.ok(hero.facts?.some(part => part.id === 'content-rating' && part.text === 'TV-MA'));
});

test('selectDiscoverHero falls back to recently released / recently added preferring backdrop artwork and skipping ineligible kinds', () => {
  const category: ContentEntry = {id: 'cat-1', kind: 'category', title: 'Sci-Fi'};
  const radio: ContentEntry = {id: 'radio:1', kind: 'radio', title: 'Mix', radioSeed: {id: '1', kind: 'artist'}};
  const sections = [
    makeSection({id: 'genres', entries: [category, radio]}),
    makeSection({id: 'recently_added', shape: 'poster', entries: [showPosterOnly]}),
    makeSection({id: 'recently_released', shape: 'poster', entries: [showPosterOnly, showWithBackdrop]}),
  ];
  const hero = selectDiscoverHero(sections, 'tv', env);
  assert.ok(hero);
  assert.equal(hero.id, showWithBackdrop.id);
  assert.equal(hero.title, 'Severance');
  assert.equal(hero.reason, 'Recently released');
  assert.equal(hero.artwork.backdropUrl, '/art/severance-backdrop.jpg');
  assert.equal(hero.coverShape, 'poster');
  assert.ok(hero.facts?.some(part => part.id === 'season-count' && part.text === '2 seasons'));

  // Music library uses square cover treatment when only a cover exists.
  const musicHero = selectDiscoverHero([makeSection({id: 'recently_added', entries: [albumEntry]})], 'music', env);
  assert.ok(musicHero);
  assert.equal(musicHero.title, 'Random Access Memories');
  assert.equal(musicHero.coverShape, 'square');

  // Empty sections yield no hero.
  assert.equal(selectDiscoverHero([], 'tv', env), undefined);
  assert.equal(selectDiscoverHero([makeSection({id: 'genres', entries: [category]})], 'music', env), undefined);
});

test('isWideDiscoverSection enables 16:9 landscape cards for video Continue Watching while keeping audio and reading non-wide', () => {
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'tv'), true);
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'movie'), true);
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'anime'), true);
  assert.equal(isWideDiscoverSection({id: 'continue'}, 'tv'), true);
  assert.equal(isWideDiscoverSection({id: 'recently_added', shape: 'poster'}, 'tv'), false);
  assert.equal(isWideDiscoverSection({id: 'continue_listening', shape: 'poster'}, 'audiobook'), false);
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'music'), false);
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'book'), false);
  assert.equal(isWideDiscoverSection({id: 'continue', shape: 'landscape'}, 'comic'), false);
});

test('BrowseEntryCard renders 16:9 WideCard with continuation metadata and progress for wide Continue Watching episodes and movies', () => {
  const epArt = recordingArtwork();
  const epHtml = renderToStaticMarkup(createElement(BrowseEntryCard, {
    entry: episode,
    actions: {onOpen() {}, onPlay() {}},
    artwork: epArt.artwork,
    env,
    width: 316,
    family: 'tv',
    order: 0,
    group: 'continue',
    visible: true,
    backdrops: true,
    wide: true,
  }));
  assert.match(epHtml, /data-card-kind="wide"/);
  assert.doesNotMatch(epHtml, /data-card-kind="poster"/);
  assert.match(epHtml, /Dark Matter/);
  assert.match(epHtml, /S1 E2/);
  assert.match(epHtml, /Trip of a Lifetime/);
  assert.match(epHtml, /30 min left/);
  assert.match(epHtml, /width:50%/);
  assert.ok(epArt.foregroundCalls.some(call => call.path === '/art/ep-s1e2-still.jpg' && Math.abs(call.aspect - 16 / 9) < 0.01));

  const movieArt = recordingArtwork();
  const movieHtml = renderToStaticMarkup(createElement(BrowseEntryCard, {
    entry: movieInProgress,
    actions: {onOpen() {}, onPlay() {}},
    artwork: movieArt.artwork,
    env,
    width: 316,
    family: 'movie',
    order: 0,
    group: 'continue',
    visible: true,
    backdrops: true,
    wide: true,
  }));
  assert.match(movieHtml, /data-card-kind="wide"/);
  assert.match(movieHtml, /Dune/);
  assert.match(movieHtml, /width:50%/);
  assert.ok(movieArt.foregroundCalls.some(call => call.path === '/art/dune-backdrop.jpg' && Math.abs(call.aspect - 16 / 9) < 0.01));

  // Regular poster card (non-wide) still renders 2:3 PosterCard.
  const posterArt = recordingArtwork();
  const posterHtml = renderToStaticMarkup(createElement(BrowseEntryCard, {
    entry: showWithBackdrop,
    actions: {onOpen() {}},
    artwork: posterArt.artwork,
    env,
    width: 190,
    family: 'tv',
    order: 0,
    group: 'recently_added',
    visible: true,
    backdrops: true,
  }));
  assert.match(posterHtml, /data-card-kind="poster"/);
  assert.ok(posterArt.foregroundCalls.some(call => call.path === '/art/severance-poster.jpg' && Math.abs(call.aspect - 2 / 3) < 0.01));
});

test('LibraryDiscoveryScreen renders Hero Banner on Discover with 16:9 Continue Watching cards and omits Hero when empty or on grid tabs', () => {
  const {artwork, foregroundCalls} = recordingArtwork();
  const sections = [
    makeSection({id: 'continue', shape: 'landscape', entries: [episode]}),
    makeSection({id: 'recently_added', shape: 'poster', entries: [showWithBackdrop]}),
  ];
  const service = makeContentService(sections, 'tv', 'lib-tv');
  const html = renderToStaticMarkup(createElement(LibraryDiscoveryScreen, {
    menuContext: {} as never,
    service,
    route: {libraryId: 'lib-tv', view: 'discover'},
    artwork,
    env,
    appearance: {view: 'grid', cardWidth: 170, cardSize: 'medium', backdrops: true},
    reducedMotion: false,
    reportError() {},
    header: createElement('div', {'data-test-library-header': ''}, 'TV Shows Header'),
    empty: createElement('div', null, 'Empty'),
    actions: (_section, entry) => ({onOpen() {}, ...(entry.playback ? {onPlay() {}} : {})}),
    onSeeAll() {},
  }));

  // Hero renders between header and rows.
  const headerIdx = html.indexOf('data-test-library-header');
  const heroIdx = html.indexOf('data-discover-hero');
  const rowsIdx = html.indexOf('data-has-hero');
  assert.ok(headerIdx >= 0 && heroIdx > headerIdx && rowsIdx > heroIdx, 'Hero sits below library header and above Discover rows');
  assert.match(html, /Continue Watching · S1 E2 · Trip of a Lifetime/);
  assert.match(html, /Resume S1 E2/);
  assert.match(html, /Details/);
  assert.match(html, /role="progressbar"/);

  // Continue Watching row renders 16:9 WideCard while Recently Added renders 2:3 PosterCard.
  assert.match(html, /data-card-kind="wide"/);
  assert.match(html, /data-card-kind="poster"/);
  assert.ok(foregroundCalls.some(call => call.group === 'continue' && Math.abs(call.aspect - 16 / 9) < 0.01));
  assert.ok(foregroundCalls.some(call => call.group === 'recently_added' && Math.abs(call.aspect - 2 / 3) < 0.01));

  // Empty Discover tab renders no hero.
  const emptyService = makeContentService([], 'tv', 'lib-tv');
  const emptyHtml = renderToStaticMarkup(createElement(LibraryDiscoveryScreen, {
    menuContext: {} as never,
    service: emptyService,
    route: {libraryId: 'lib-tv', view: 'discover'},
    artwork,
    env,
    appearance: {view: 'grid', cardWidth: 170, cardSize: 'medium', backdrops: true},
    reducedMotion: false,
    reportError() {},
    header: createElement('div', {'data-test-library-header': ''}, 'TV Shows Header'),
    empty: createElement('div', null, 'Empty'),
    actions: () => ({onOpen() {}}),
    onSeeAll() {},
  }));
  assert.doesNotMatch(emptyHtml, /data-discover-hero/);

  // Dense grid tabs (Shows/Movies/Collections) render LibraryScreen with NO Discover hero.
  const gridHtml = renderToStaticMarkup(createElement(LibraryScreen, {
    menuContext: {} as never,
    libraries: [{id: 'lib-tv', name: 'TV Shows'}],
    library: {id: 'lib-tv', name: 'TV Shows', kind: 'tv'},
    pivot: 'shows',
    tabs: [{value: 'discover', label: 'Discover'}, {value: 'shows', label: 'Shows'}],
    appearance: {view: 'grid', cardWidth: 170, cardSize: 'medium', backdrops: true},
    onAppearanceChange() {},
    onLibrary() {},
    onLibraries() {},
    onPivot() {},
    libraryMenu: null,
    selection: {actions: () => ({onOpen() {}})},
    canSaveView: false,
    artwork,
    env,
    reducedMotion: false,
    owner: false,
    reportError() {},
    empty: createElement('div', null, 'Empty'),
  }));
  assert.doesNotMatch(gridHtml, /data-discover-hero/);

  // Non-discover views routed via Library.route.tsx never mount the Discover hero.
  const routeSource = readFileSync(new URL('../src/screens/browse/Library.route.tsx', import.meta.url), 'utf8');
  assert.match(routeSource, /browse \? <LibraryScreen \{\.\.\.bindings\}\/> : <LibraryDiscoveryScreen /);
});
