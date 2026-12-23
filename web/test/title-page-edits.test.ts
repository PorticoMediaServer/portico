import assert from 'node:assert/strict';
import test from 'node:test';
import {OutboxWaiting} from '@core/outbox.ts';
import {FreshnessHub} from '@core/freshness-hub.ts';
import {createViewerQueries} from '@core/query/viewer-queries.ts';
import {createDetailBindings} from '../src/screens/detail/bindings.ts';
import {EditFailure} from '../src/screens/detail/Detail.tsx';
import {createShowBindings} from '../src/screens/detail/show-bindings.ts';

const state = {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false};
const episode = {id: 'ep-1', kind: 'episode', libraryId: 'lib', parentId: 's1', index: 1, parentIndex: 1, title: 'Pilot', addedAt: '', images: {}, state};
const show = {id: 'show-1', kind: 'show', libraryId: 'lib', title: 'Severance', addedAt: '', images: {}, state, counts: {children: 1, leaves: 9, unwatchedLeaves: 7}};
const film = {id: 'film-1', kind: 'movie', libraryId: 'lib', title: 'Arrival', addedAt: '', images: {}, state};

/** The server is out of reach once `offline`: a read fails, and a personal edit is kept on this device for later. */
function harness() {
  let offline = false;
  const said: string[] = [], errors: unknown[] = [], writes: unknown[] = [];
  const api = {request: async (path: string, method = 'GET', body?: unknown) => {
    if (method === 'PUT') { writes.push(body); if (offline) throw new OutboxWaiting(); return {...state, ...(body as object)}; }
    if (offline) throw Object.assign(new Error('Failed to fetch'), {code: 'network_error'});
    const url = new URL(path, 'http://server.test');
    if (url.pathname === '/v1/items/show-1') return url.searchParams.has('include') ? {...show, seasons: [{id: 's1', kind: 'season', libraryId: 'lib', parentId: 'show-1', index: 1, title: 'Season 1', counts: {children: 9}}], episodes: {items: [episode], total: 1}} : show;
    if (url.pathname === '/v1/items/ep-1') return episode;
    if (url.pathname === '/v1/items/film-1') return film;
    if (url.pathname.endsWith('/related')) return {groups: []};
    return {items: [], total: 0, rows: []};
  }};
  const scope = {serverId: 'srv', viewerId: 'viewer'}, hub = new FreshnessHub({settleMs: 0});
  const queries = createViewerQueries({scope, hub, api: api as never, gcTimeMs: Infinity});
  const context = {api, queries, scope, preferences: {getSnapshot: () => ({}), subscribe: () => () => {}}, isCurrent: () => true, subscribeCurrent: () => () => {},
    effects: {reportError: (error: unknown) => { errors.push(error); }, notify: (message: string) => { said.push(message); }}} as never;
  return {context, said, errors, writes, goOffline: () => { offline = true; }, dispose: () => { queries.dispose(); hub.dispose(); }};
}
const KEPT = 'Saved on this device. It will sync when your server can be reached.';

test('My List on a film out of reach of the server keeps the page, shows the tap and says it is saved for later', async () => {
  const h = harness(), binding = createDetailBindings(h.context);
  try {
    await binding.select({itemId: 'film-1', libraryId: 'lib', kind: 'movie'});
    h.goOffline();
    await binding.mutate(binding.service.getSnapshot().data!, {action: 'watchlist', value: true});
    const now = binding.service.getSnapshot();
    assert.deepEqual([now.phase, now.data?.personal.watchlisted, now.mutationError, now.pending.length], ['ready', true, null, 0]);
    assert.deepEqual([h.said, h.errors], [[KEPT], []]);
    await binding.mutate(now.data!, {action: 'watchlist', value: false});
    assert.equal(binding.service.getSnapshot().data?.personal.watchlisted, false, 'and it can be taken back while still out of reach');
  } finally { binding.dispose(); h.dispose(); }
});

test('a film keeps its page and its recommendation rows when they are read again out of reach of the server', async () => {
  const h = harness(), binding = createDetailBindings(h.context);
  try {
    await binding.select({itemId: 'film-1', libraryId: 'lib', kind: 'movie'});
    await binding.readRecommendations(binding.service.getSnapshot().data!);
    assert.equal(binding.recommendations.getSnapshot().phase, 'ready');
    const rows = binding.recommendations.getSnapshot().data;
    h.goOffline();
    await binding.mutate(binding.service.getSnapshot().data!, {action: 'watchlist', value: true});
    // The page reads the rows again for what it now shows, as the screen does after every change.
    await binding.readRecommendations(binding.service.getSnapshot().data!);
    const now = binding.service.getSnapshot();
    assert.deepEqual([now.phase, now.data?.item.id, now.data?.personal.watchlisted, now.error], ['ready', 'film-1', true, null]);
    assert.deepEqual([binding.recommendations.getSnapshot().phase, binding.recommendations.getSnapshot().data], ['ready', rows]);
  } finally { binding.dispose(); h.dispose(); }
});

test('rows that never arrived are the only thing missing from a film out of reach of the server', async () => {
  const h = harness(), binding = createDetailBindings(h.context);
  try {
    await binding.select({itemId: 'film-1', libraryId: 'lib', kind: 'movie'});
    h.goOffline();
    await binding.readRecommendations(binding.service.getSnapshot().data!);
    assert.equal(binding.recommendations.getSnapshot().phase, 'error');
    assert.deepEqual([binding.service.getSnapshot().phase, binding.service.getSnapshot().data?.item.id], ['ready', 'film-1']);
  } finally { binding.dispose(); h.dispose(); }
});

test('a refused tap is said over the page, and a kept one is never drawn as a failure', () => {
  const binding = {service: {retryMutation: async () => {}}} as never;
  assert.equal(EditFailure({binding, error: null}), null);
  assert.equal(EditFailure({binding, error: {code: 'sync_pending', message: '', retryable: true}}), null);
  assert.ok(EditFailure({binding, error: {code: 'internal_error', message: '', retryable: true}}));
});

test('My List and Watched on a show out of reach of the server are kept too, without reading the show first', async () => {
  const h = harness(), binding = createShowBindings(h.context);
  try {
    await binding.select({libraryId: 'lib', showId: 'show-1'});
    h.goOffline();
    await binding.setMyList(binding.service.getSnapshot().data!, true);
    await binding.setWatched(binding.service.getSnapshot().data!, true);
    const personal = binding.personal.getSnapshot();
    assert.deepEqual([personal?.watchlisted, personal?.watched, personal?.unwatchedCount, binding.personal.getBusy()], [true, true, 7, false]);
    assert.equal(binding.service.getSnapshot().phase, 'ready');
    assert.deepEqual(h.writes.map(body => Object.keys(body as object)[0]), ['inList', 'watched']);
    assert.deepEqual([h.said, h.errors], [[KEPT, KEPT], []]);
  } finally { binding.dispose(); h.dispose(); }
});

test('the episode a show page has open is loaded again when the page comes back from playing it', async () => {
  const h = harness(), binding = createShowBindings(h.context), route = {libraryId: 'lib', showId: 'show-1', episodeId: 'ep-1'};
  try {
    await binding.select(route);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(binding.service.getSnapshot().anchor.expandedEpisodeId, 'ep-1');
    assert.equal(binding.episode.service.getSnapshot().data?.item.id, 'ep-1', 'a route that names an episode loads its page');
    binding.cancel(); // The player opened over the page.
    assert.equal(binding.episode.service.getSnapshot().data, null);
    await binding.select(route);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(binding.episode.service.getSnapshot().data?.item.id, 'ep-1');
    binding.closeEpisode();
    assert.deepEqual([binding.service.getSnapshot().anchor.expandedEpisodeId, binding.episode.service.getSnapshot().target], [null, null], 'closing it stays closed');
  } finally { binding.dispose(); h.dispose(); }
});
