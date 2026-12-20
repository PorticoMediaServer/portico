import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fittedWebLogoSize, HERO_LOGO_FALLBACK_TIMEOUT_MS} from '../src/kit/layout/Lockup.tsx';
import {homeFocusCandidate} from '../src/screens/home/focus-candidate.ts';
import {heroArtworkTreatment} from '../src/screens/home/model.ts';
import {selectDiscoverHero} from '../src/screens/browse/discover-hero.ts';
import {createShowBindings} from '../src/screens/detail/show-bindings.ts';
import {createViewerQueries} from '../../packages/client-core/src/query/viewer-queries.ts';
import {FreshnessHub} from '../../packages/client-core/src/freshness-hub.ts';
import {defaultI18n} from '../../packages/i18n/src/index.ts';

test('fittedWebLogoSize computes deterministic Frame 0 dimensions for left and center alignments', () => {
  assert.equal(HERO_LOGO_FALLBACK_TIMEOUT_MS, 2500);
  assert.deepEqual(fittedWebLogoSize({width: 800, height: 200}, 'left'), {width: 440, height: 110});
  assert.deepEqual(fittedWebLogoSize({width: 800, height: 400}, 'left'), {width: 228, height: 114});
  assert.deepEqual(fittedWebLogoSize({width: 800, height: 200}, 'center'), {width: 296, height: 74});
  assert.equal(fittedWebLogoSize(undefined, 'left'), undefined);
  assert.equal(fittedWebLogoSize({width: 0, height: 100}, 'left'), undefined);
});

test('HeroTitleLogo eliminates text-Lockup-to-clearlogo flash while keeping 2500ms timeout and srOnly title', () => {
  const lockupSource = readFileSync(new URL('../src/kit/layout/Lockup.tsx', import.meta.url), 'utf8');
  assert.equal(lockupSource.includes('titleLogoFallback'), false, 'HeroTitleLogo must not render visible text fallback behind loading clearlogo');
  assert.match(lockupSource, /shimmer=\{false\}/);
  assert.match(lockupSource, /HERO_LOGO_FALLBACK_TIMEOUT_MS/);
  assert.match(lockupSource, /srOnly/);
});

test('homeFocusCandidate and selectDiscoverHero propagate imageMeta.logo onto logoDimensions', () => {
  const hash = 'e'.repeat(64);
  const env = {t: defaultI18n.t, locale: 'en-US'} as any;
  const entry: any = {
    id: 'ep-1',
    kind: 'episode',
    libraryId: 'lib-tv',
    title: 'Pilot',
    show: {id: 'show-1', name: 'Severance'},
    logoUrl: `/v1/images/${hash}`,
    imageMeta: {logo: {width: 800, height: 220}},
  };

  const homeCandidate = homeFocusCandidate(entry, env);
  assert.deepEqual(homeCandidate.logoDimensions, {width: 800, height: 220});

  const discoverCandidate = selectDiscoverHero(
    [{id: 'continue', heading: {key: 'home.row.continueWatching', fallback: 'Continue Watching'}, entries: [entry]} as any],
    'tv',
    env,
    defaultI18n.t,
  );
  assert.deepEqual(discoverCandidate?.logoDimensions, {width: 800, height: 220});
});

test('createShowBindings hydrates show personal state from 1-RTT ?include=seasons,episodes without duplicate GET /v1/items/{showId}', async () => {
  const paths: string[] = [];
  const api = {
    request: async (path: string) => {
      paths.push(path);
      if (path.startsWith('/v1/items/show-1?')) {
        return {
          id: 'show-1',
          kind: 'show',
          libraryId: 'lib-tv',
          title: 'Severance',
          images: {logo: '/v1/images/' + 'a'.repeat(64)},
          imageMeta: {logo: {width: 800, height: 200}},
          state: {watched: false, inList: true, favorite: true},
          counts: {children: 1, leaves: 9, unwatchedLeaves: 7},
          seasons: [{id: 's1', kind: 'season', libraryId: 'lib-tv', parentId: 'show-1', index: 1, title: 'Season 1', counts: {children: 9}}],
          episodes: {
            items: [{id: 'ep-1', kind: 'episode', libraryId: 'lib-tv', parentId: 's1', index: 1, title: 'Good News About Hell'}],
            total: 9,
          },
        };
      }
      if (path === '/v1/items/ep-1') {
        return {id: 'ep-1', kind: 'episode', libraryId: 'lib-tv', parentId: 's1', index: 1, title: 'Good News About Hell'};
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  };
  const queries = createViewerQueries({scope: {serverId: 'srv-1', viewerId: 'v-1'}, hub: new FreshnessHub(), api});
  const context: any = {
    api,
    queries,
    scope: {serverId: 'srv-1', viewerId: 'v-1', libraryId: 'lib-tv'},
    preferences: {getSnapshot: () => ({}), subscribe: () => () => {}},
    effects: {reportError: () => {}},
    isCurrent: () => true,
    subscribeCurrent: () => () => {},
  };

  const binding = createShowBindings(context);
  try {
    await binding.select({libraryId: 'lib-tv', showId: 'show-1'});
    assert.deepEqual(
      paths.filter(path => !path.startsWith('/v1/items/ep-1')),
      ['/v1/items/show-1?include=seasons%2Cepisodes'],
      'single 1-RTT show detail fetch with zero duplicate GET /v1/items/show-1 or separate seasons/episodes fetches',
    );
    const personal = binding.personal.getSnapshot();
    assert.equal(personal?.watchlisted, true);
    assert.equal(personal?.favorite, true);
    assert.equal(personal?.watched, false);
    assert.equal(personal?.watchedCount, 2);
    assert.equal(personal?.unwatchedCount, 7);
    assert.deepEqual(binding.service.getSnapshot().data?.show.imageMeta?.logo, {width: 800, height: 200});
  } finally {
    binding.dispose();
    queries.dispose();
  }
});

test('Web Home and Discover heroes skip server-generated placeholder cards so Portico default backdrop renders', () => {
  const env = {t: defaultI18n.t, locale: 'en-US'} as any;
  const generatedMovie: any = {
    id: 'm-1',
    kind: 'movie',
    libraryId: 'lib-movies',
    title: 'Timecode H264 1080p',
    posterUrl: '/v1/images/fb-movie',
    imageMeta: {poster: {width: 800, height: 1200, generated: true}},
  };
  const generatedEpisode: any = {
    id: 'ep-1',
    kind: 'episode',
    libraryId: 'lib-tv',
    title: 'Pilot',
    show: {id: 'show-1', name: 'Morning Tide'},
    stillUrl: '/v1/images/fb-ep',
    posterUrl: '/v1/images/fb-ep',
    imageMeta: {
      thumb: {width: 1280, height: 720, generated: true},
      still: {width: 1280, height: 720, generated: true},
      poster: {width: 1280, height: 720, generated: true},
    },
  };
  const realMovie: any = {
    id: 'm-2',
    kind: 'movie',
    libraryId: 'lib-movies',
    title: 'Dune',
    posterUrl: '/v1/images/real-poster',
    imageMeta: {poster: {width: 1000, height: 1500}},
  };

  const movieHero = homeFocusCandidate(generatedMovie, env);
  assert.equal(movieHero.artwork.backdropUrl, undefined);
  assert.equal(movieHero.artwork.posterUrl, undefined);
  assert.equal(heroArtworkTreatment(movieHero.artwork, true), 'colour');

  const epHero = homeFocusCandidate(generatedEpisode, env);
  assert.equal(epHero.artwork.backdropUrl, undefined);
  assert.equal(epHero.artwork.posterUrl, undefined);
  assert.equal(heroArtworkTreatment(epHero.artwork, true), 'colour');

  // Discover hero skips generated placeholders and prefers entries with real artwork.
  const discover = selectDiscoverHero(
    [{id: 'recently_added', heading: {key: 'library.landing.recently_added', fallback: 'Recently Added'}, entries: [generatedMovie, realMovie]} as any],
    'movies',
    env,
    defaultI18n.t,
  );
  assert.equal(discover?.id, 'm-2');
  assert.equal(discover?.artwork.posterUrl, '/v1/images/real-poster');

  // When every entry only has generated placeholder art, Discover hero falls back to default Portico backdrop ('colour').
  const discoverGeneratedOnly = selectDiscoverHero(
    [{id: 'recently_added', heading: {key: 'library.landing.recently_added', fallback: 'Recently Added'}, entries: [generatedMovie]} as any],
    'movies',
    env,
    defaultI18n.t,
  );
  assert.equal(discoverGeneratedOnly?.artwork.backdropUrl, undefined);
  assert.equal(discoverGeneratedOnly?.artwork.posterUrl, undefined);
  assert.equal(heroArtworkTreatment(discoverGeneratedOnly!.artwork, true), 'colour');
});
