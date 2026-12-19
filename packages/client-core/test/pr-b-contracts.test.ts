import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpLocalApi, type LocalSession} from '../src/http.ts';
import {WeakETagCache} from '../src/etag-cache.ts';
import {ShowWorkspaceService} from '../src/show-workspace.ts';
import {entryFromItem} from '../src/items.ts';
import {validateContentEntry} from '../src/library-content.ts';
import {detailProjection} from '../src/detail.ts';
import {homeDocument} from '../src/home.ts';
import {homeSpotlightModels} from '../src/presentation/home-spotlight.ts';
import {FreshnessHub} from '../src/freshness-hub.ts';
import {createViewerQueries} from '../src/query/viewer-queries.ts';
import {createFocusDwellPrefetch} from '../src/focus-dwell-prefetch.ts';
import {artworkSizeUrl} from '../src/artwork/renditions.ts';

function makeSession(profileId: string, token: string): LocalSession {
  return {
    accessToken: token,
    expiresAt: '2030-01-01T00:00:00Z',
    viewer: {accountId: 'acc1', profileId, serverId: 'srv1', authority: 'local', role: 'member'},
    sessionFamilyId: `fam-${profileId}`,
    tokenGeneration: '1',
    authorizationHorizon: '2030-01-01T00:00:00Z',
  };
}

test('ShowWorkspaceService hydrates show, seasons, active episodes, state, and imageMeta in 1 RTT via ?include=seasons,episodes', async () => {
  const requests: string[] = [];
  const api = {
    request: async <T,>(path: string): Promise<T> => {
      requests.push(path);
      const url = new URL(path, 'http://server.test');
      assert.equal(url.pathname, '/v1/items/show_abbott');
      assert.equal(url.searchParams.get('include'), 'seasons,episodes');
      return {
        id: 'show_abbott',
        kind: 'show',
        title: 'Abbott Elementary',
        libraryId: 'lib_tv',
        addedAt: '2026-01-01T00:00:00Z',
        images: {poster: '/v1/images/p1', backdrop: '/v1/images/b1', logo: '/v1/images/l1'},
        imageMeta: {
          poster: {width: 1000, height: 1500},
          backdrop: {width: 1920, height: 1080},
          logo: {width: 1737, height: 768},
        },
        counts: {children: 2, leaves: 4, unwatchedLeaves: 2},
        state: {watched: false, playCount: 0, favorite: true, inList: true, notInterested: false},
        nextEpisode: {
          id: 'ep_s2e1', kind: 'episode', title: 'Development Day', libraryId: 'lib_tv',
          parentId: 'sea_2', rootId: 'show_abbott', index: 1, parentIndex: 2, addedAt: '',
          images: {thumb: '/v1/images/st1'}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
        },
        seasons: [
          {id: 'sea_1', kind: 'season', title: 'Season 1', libraryId: 'lib_tv', parentId: 'show_abbott', index: 1, addedAt: '', images: {}, counts: {children: 2, leaves: 2, unwatchedLeaves: 0}, state: {watched: true, playCount: 0, favorite: false, inList: false, notInterested: false}},
          {id: 'sea_2', kind: 'season', title: 'Season 2', libraryId: 'lib_tv', parentId: 'show_abbott', index: 2, addedAt: '', images: {}, counts: {children: 2, leaves: 2, unwatchedLeaves: 2}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}},
        ],
        episodes: {
          items: [
            {id: 'ep_s2e1', kind: 'episode', title: 'Development Day', libraryId: 'lib_tv', parentId: 'sea_2', rootId: 'show_abbott', index: 1, parentIndex: 2, addedAt: '', images: {thumb: '/v1/images/st1'}, imageMeta: {thumb: {width: 1280, height: 720}}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}},
            {id: 'ep_s2e2', kind: 'episode', title: 'Wrong Delivery', libraryId: 'lib_tv', parentId: 'sea_2', rootId: 'show_abbott', index: 2, parentIndex: 2, addedAt: '', images: {thumb: '/v1/images/st2'}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}},
          ],
          total: 2,
        },
      } as T;
    },
  };
  const scope = {serverId: 'srv1', viewerId: 'viewer1'};
  const hub = new FreshnessHub({settleMs: 0});
  const queries = createViewerQueries({scope, hub, api: api as never, gcTimeMs: Infinity});
  const service = new ShowWorkspaceService({queries, scope});
  try {
    await service.select({libraryId: 'lib_tv', showId: 'show_abbott'});
    const data = service.getSnapshot().data!;
    assert.equal(requests.length, 1, 'exactly 1 HTTP request for show + seasons + active season episodes');
    assert.equal(data.selected.seasonId, 'sea_2');
    assert.equal(data.seasons.length, 2);
    assert.equal(data.episodes.sections[0]?.entries.length, 2);
    assert.equal(data.nextUp?.id, 'ep_s2e1');
    assert.deepEqual(data.show.imageMeta?.logo, {width: 1737, height: 768});
    assert.deepEqual(data.show.state, {watched: false, inList: true, favorite: true, watchedCount: 2, unwatchedCount: 2});
    assert.deepEqual(data.episodes.sections[0]?.entries[0]?.imageMeta?.still, {width: 1280, height: 720});
  } finally {
    service.dispose();
    queries.dispose();
    hub.dispose();
  }
});

test('imageMeta flows through Home Continue Watching episodes, spotlight, validateContentEntry, and detailProjection', () => {
  const episodeItem = {
    id: 'ep1',
    kind: 'episode',
    title: 'Pilot',
    libraryId: 'lib_tv',
    rootId: 'show1',
    rootTitle: 'Abbott Elementary',
    parentId: 'sea1',
    index: 1,
    parentIndex: 1,
    addedAt: '2026-01-01T00:00:00Z',
    images: {thumb: '/v1/images/still1', backdrop: '/v1/images/bd1', logo: '/v1/images/logo1'},
    imageMeta: {
      thumb: {width: 1280, height: 720},
      backdrop: {width: 1920, height: 1080},
      logo: {width: 800, height: 353},
    },
    state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false, positionMs: 120000},
  };
  const entry = entryFromItem(episodeItem)!;
  assert.equal(entry.logoUrl, '/v1/images/logo1');
  assert.deepEqual(entry.imageMeta?.logo, {width: 800, height: 353});
  assert.deepEqual(entry.imageMeta?.still, {width: 1280, height: 720});
  assert.deepEqual(entry.imageMeta?.backdrop, {width: 1920, height: 1080});

  const validated = validateContentEntry(entry);
  assert.deepEqual(validated.imageMeta?.logo, {width: 800, height: 353});

  const detail = detailProjection(episodeItem, {serverId: 'srv1', viewerId: 'v1'});
  assert.deepEqual(detail.item.imageMeta?.logo, {width: 800, height: 353});

  const doc = homeDocument({
    rows: [{id: 'continue', title: 'Continue Watching', shape: 'landscape', items: [episodeItem]}],
    spotlight: [{
      entry: {
        id: 'mov1', kind: 'movie', title: 'Dune', libraryId: 'lib_m', addedAt: '',
        images: {backdrop: '/v1/images/db', logo: '/v1/images/dl'},
        imageMeta: {backdrop: {width: 1920, height: 1080}, logo: {width: 1000, height: 250}},
        state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
      },
      reason: {kind: 'featured', text: {code: 'featured', fallback: 'Featured'}},
      play: true,
      myList: true,
    }],
  });
  assert.deepEqual(doc.rows[0]?.entries[0]?.imageMeta?.logo, {width: 800, height: 353});
  const spotlights = homeSpotlightModels(doc);
  assert.deepEqual(spotlights[0]?.artwork.logoDimensions, {width: 1000, height: 250});
  assert.deepEqual(spotlights[0]?.artwork.imageMeta?.backdrop, {width: 1920, height: 1080});
});

test('HttpLocalApi WeakETag LRU cache sends If-None-Match, serves cached JSON on 304, invalidates on writes and profile switches', async () => {
  const seenHeaders: Array<string | null> = [];
  let rev = 1;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const hdrs = new Headers(init?.headers);
    if (method === 'PUT') {
      rev++;
      return Response.json({watched: true, playCount: 1, favorite: false, inList: true, notInterested: false});
    }
    const inm = hdrs.get('If-None-Match');
    seenHeaders.push(inm);
    const etag = `W/"rev-${rev}-${url.pathname}"`;
    if (inm === etag) {
      return new Response(null, {status: 304, headers: {ETag: etag}});
    }
    return new Response(JSON.stringify({id: url.pathname, rev}), {
      status: 200,
      headers: {'Content-Type': 'application/json', ETag: etag},
    });
  };

  const api = new HttpLocalApi('https://server.test', 'tok-p1', fetcher);
  api.setOutboxSession(makeSession('prof-1', 'tok-p1'));

  // 1. Cold GET stores ETag + parsed JSON
  const first = await api.request<{id: string; rev: number}>('/v1/items/m1');
  assert.deepEqual(first, {id: '/v1/items/m1', rev: 1});
  assert.equal(seenHeaders[0], null);

  // 2. Warm GET sends If-None-Match and returns cached parsed object identity on 304
  const second = await api.request<{id: string; rev: number}>('/v1/items/m1');
  assert.strictEqual(second, first, '304 transparently serves cached parsed JSON without re-parse');
  assert.equal(seenHeaders[1], 'W/"rev-1-/v1/items/m1"');

  // 3. Confirmed write invalidates cached ETags
  await api.request('/v1/items/m1/state', 'PUT', {inList: true});
  const third = await api.request<{id: string; rev: number}>('/v1/items/m1');
  assert.deepEqual(third, {id: '/v1/items/m1', rev: 2});
  assert.equal(seenHeaders[2], null, 'cache cleared after write mutation');

  // 4. Profile switch clears cache so profile 2 never sends profile 1 ETag or receives profile 1 body
  api.setOutboxSession(makeSession('prof-2', 'tok-p2'));
  const fourth = await api.request<{id: string; rev: number}>('/v1/items/m1');
  assert.deepEqual(fourth, {id: '/v1/items/m1', rev: 2});
  assert.equal(seenHeaders[3], null, 'profile switch clears ETag cache');

  // 5. Direct LRU eviction check
  const lru = new WeakETagCache(2);
  lru.set('a', 'W/"1"', {v: 1});
  lru.set('b', 'W/"2"', {v: 2});
  assert.ok(lru.get('a'), 'touching a keeps it hot');
  lru.set('c', 'W/"3"', {v: 3});
  assert.equal(lru.size, 2);
  assert.equal(lru.get('b'), undefined, 'least recently used entry evicted');
  assert.deepEqual(lru.get('a')?.value, {v: 1});
});

test('createFocusDwellPrefetch warms show/movie detail after dwell and cancels cleanly on rapid move or repeat', async () => {
  const fetched: string[] = [];
  const api = {
    request: async <T,>(path: string): Promise<T> => {
      fetched.push(path);
      const url = new URL(path, 'http://server.test');
      if (url.pathname === '/v1/items/show_1') {
        return {
          id: 'show_1', kind: 'show', title: 'Show 1', libraryId: 'lib_tv', addedAt: '',
          images: {}, counts: {children: 1, leaves: 1, unwatchedLeaves: 1},
          state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
          seasons: [{id: 's1', kind: 'season', title: 'Season 1', libraryId: 'lib_tv', index: 1, addedAt: '', images: {}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}}],
          episodes: {items: [{id: 'e1', kind: 'episode', title: 'Ep 1', libraryId: 'lib_tv', parentId: 's1', rootId: 'show_1', index: 1, parentIndex: 1, addedAt: '', images: {}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false}}], total: 1},
        } as T;
      }
      return {
        id: 'mov_1', kind: 'movie', title: 'Movie 1', libraryId: 'lib_m', addedAt: '',
        images: {}, state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
      } as T;
    },
  };
  const scope = {serverId: 'srv1', viewerId: 'v1'};
  const hub = new FreshnessHub({settleMs: 0});
  const queries = createViewerQueries({scope, hub, api: api as never, gcTimeMs: Infinity});
  const prefetch = createFocusDwellPrefetch({queries, dwellMs: 30});
  try {
    // Rapid focus moves + repeating must emit ZERO network requests
    prefetch.schedule({id: 'mov_1', kind: 'movie', libraryId: 'lib_m'}, {repeating: true});
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.equal(fetched.length, 0, 'repeating D-pad never triggers prefetch');

    // Quick focus move before dwell completes cancels prior timer
    prefetch.schedule({id: 'mov_1', kind: 'movie', libraryId: 'lib_m'});
    await new Promise(resolve => setTimeout(resolve, 10));
    prefetch.schedule({id: 'show_1', kind: 'show', libraryId: 'lib_tv'});
    await new Promise(resolve => setTimeout(resolve, 55));
    assert.deepEqual(fetched, ['/v1/items/show_1?include=seasons%2Cepisodes']);

    // Re-scheduling the already-warmed show does not refetch
    prefetch.schedule({id: 'show_1', kind: 'show', libraryId: 'lib_tv'});
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.equal(fetched.length, 1);

    // Dwelling on a movie warms GET /v1/items/mov_1
    prefetch.schedule({id: 'mov_1', kind: 'movie', libraryId: 'lib_m'});
    await new Promise(resolve => setTimeout(resolve, 55));
    assert.deepEqual(fetched, ['/v1/items/show_1?include=seasons%2Cepisodes', '/v1/items/mov_1']);
  } finally {
    prefetch.dispose();
    queries.dispose();
    hub.dispose();
  }
});

test('artworkSizeUrl canonicalizes strictly onto ?size=small or ?size=large', () => {
  assert.equal(artworkSizeUrl('/v1/images/abc', 'small'), '/v1/images/abc?size=small');
  assert.equal(artworkSizeUrl('/v1/images/abc?w=920&h=306', 'small'), '/v1/images/abc?size=small');
  assert.equal(artworkSizeUrl('/v1/images/abc?size=large', 'small'), '/v1/images/abc?size=small');
  assert.equal(artworkSizeUrl('https://host.test/v1/images/abc?w=1280&h=720', 'large'), 'https://host.test/v1/images/abc?size=large');
});
