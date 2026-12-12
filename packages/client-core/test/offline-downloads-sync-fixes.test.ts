import assert from 'node:assert/strict';
import test from 'node:test';
import {downloadedBundle, DownloadsService} from '../src/downloads-service.ts';
import {Outbox, OutboxWaiting, type OutboxEntry, type OutboxScope, type OutboxStore} from '../src/outbox.ts';
import {maxEditAgeMs, outboxBody} from '../src/outbox-routes.ts';
import {initialLifecycle, nextLifecycle, type HeldSignIn} from '../src/session-lifecycle.ts';
import type {DownloadedItem} from '../../contracts/src/next/api.ts';

test('downloadedBundle preserves episode season/episode numbers, show/season grouping, and song artist', () => {
  const episodeDownloaded: DownloadedItem = {
    item: {
      id: 'ep_1',
      kind: 'episode',
      title: 'Pilot',
      year: 2024,
      durationMs: 2700_000,
      parentId: 'season_1',
      rootId: 'show_1',
      rootTitle: 'Andor',
      parentIndex: 2,
      index: 4,
      addedAt: '2026-01-01T00:00:00Z',
      images: {},
      state: {watched: false, favorite: false, inList: false},
      libraryId: 'lib_tv',
      parent: {id: 'season_1', kind: 'season', title: 'Season 2'},
      root: {id: 'show_1', kind: 'show', title: 'Andor'},
    },
    versionId: 'ver_1',
    quality: 'original',
    files: [{url: '/v1/media/dl.1/file/1', sizeBytes: 1000, container: 'mkv'}],
    audio: [],
    subtitles: [],
    chapters: [],
    markers: [],
  };
  const epBundle = downloadedBundle('4_dl_1ep_1', episodeDownloaded);
  assert.equal(epBundle.title.parentId, 'show_1');
  assert.equal(epBundle.title.parentTitle, 'Andor');
  assert.equal(epBundle.title.groupId, 'season_1');
  assert.equal(epBundle.title.groupTitle, 'Season 2');
  assert.equal(epBundle.title.groupNumber, 2);
  assert.equal(epBundle.title.number, 4);

  const trackDownloaded: DownloadedItem = {
    item: {
      id: 'trk_1',
      kind: 'track',
      title: 'Midnight',
      durationMs: 210_000,
      parentId: 'alb_1',
      rootId: 'art_1',
      rootTitle: 'The Midnight',
      parentIndex: 1,
      index: 3,
      addedAt: '2026-01-01T00:00:00Z',
      images: {},
      state: {watched: false, favorite: false, inList: false},
      libraryId: 'lib_music',
      parent: {id: 'alb_1', kind: 'album', title: 'Endless Summer'},
      root: {id: 'art_1', kind: 'artist', title: 'The Midnight'},
    },
    versionId: 'ver_2',
    quality: 'original',
    files: [{url: '/v1/media/dl.2/file/1', sizeBytes: 500, container: 'flac'}],
    audio: [],
    subtitles: [],
    chapters: [],
    markers: [],
  };
  const trackBundle = downloadedBundle('4_dl_2trk_1', trackDownloaded);
  assert.equal(trackBundle.title.kind, 'song');
  assert.equal(trackBundle.title.artist, 'The Midnight');
  assert.equal(trackBundle.title.parentId, 'alb_1');
  assert.equal(trackBundle.title.parentTitle, 'Endless Summer');
  assert.equal(trackBundle.title.groupId, 'art_1');
  assert.equal(trackBundle.title.number, 3);
});

test('DownloadsService exposes keepNext rules and updates them via PATCH /v1/downloads/{id}', async () => {
  const calls: {path: string; method?: string; body?: unknown}[] = [];
  let keepNext = 3;
  const api = {
    async request<T>(path: string, method?: string, body?: unknown): Promise<T> {
      calls.push({path, method, body});
      if (path.startsWith('/v1/downloads') && method === 'PATCH') {
        keepNext = (body as {keepNext: number}).keepNext;
        return {} as T;
      }
      if (path.startsWith('/v1/downloads/usage')) return {copiesBytes: 0} as T;
      return {
        items: [{
          id: 'dl_show',
          deviceId: 'dev_1',
          target: {kind: 'show', id: 'show_1', title: 'Andor'},
          quality: 'original',
          selection: 'next',
          keepNext,
          paused: false,
          counts: {titles: 1, ready: 1, waiting: 0, failed: 0},
          createdAt: '2026-01-01T00:00:00Z',
          items: [{itemId: 'ep_1', kind: 'episode', title: 'Pilot', state: 'ready'}],
        }],
      } as T;
    },
  };
  const service = new DownloadsService(api);
  service.followDevice('dev_1');
  await service.refresh();
  assert.equal(service.getSnapshot().requests.length, 1);
  assert.equal(service.getSnapshot().requests[0]?.keepNext, 3);
  assert.equal(service.getSnapshot().requests[0]?.downloadId, 'dl_show');

  await service.updateKeepNext('dl_show', 5);
  assert.deepEqual(calls.find(c => c.method === 'PATCH'), {path: '/v1/downloads/dl_show', method: 'PATCH', body: {keepNext: 5}});
  assert.equal(service.getSnapshot().requests[0]?.keepNext, 5);
  service.dispose();
});

test('outboxBody clamps state:batch items and plays madeAgoMs to maxEditAgeMs (35 days)', () => {
  const createdAt = 1_000_000;
  const fiftyDaysLater = createdAt + 50 * 24 * 60 * 60 * 1000;
  const body = outboxBody({
    path: '/v1/items/state:batch',
    method: 'POST',
    createdAt,
    body: {
      items: [{itemId: 'itm_1', watched: true, madeAgoMs: 1000}],
      plays: [{itemId: 'itm_2', playId: 'p_1', positionMs: 5000, playedMs: 5000, madeAgoMs: 2000}],
    },
  }, fiftyDaysLater) as {items: {madeAgoMs: number}[]; plays: {madeAgoMs: number}[]};
  assert.equal(body.items[0]?.madeAgoMs, maxEditAgeMs);
  assert.equal(body.plays[0]?.madeAgoMs, maxEditAgeMs);
});

test('Outbox coalesces superseded duplicate offline state toggles without losing orthogonal edits', async () => {
  const map = new Map<string, OutboxEntry>();
  const store: OutboxStore = {
    list: async () => [...map.values()],
    put: async entry => { map.set(entry.id, entry); },
    delete: async id => { map.delete(id); },
  };
  const scope: OutboxScope = {serverId: 'srv_1', authority: 'local', accountId: 'acc_1', profileId: 'prf_1'};
  let online = false;
  const sent: OutboxEntry[] = [];
  const outbox = new Outbox({
    store,
    scope: () => scope,
    send: async entry => {
      if (!online) throw new Error('offline');
      sent.push(entry);
      return {status: 200};
    },
    onDropped: () => {},
  });

  // Repeated offline toggles on the same field coalesce down to 1 entry.
  for (let i = 0; i < 6; i++) {
    await assert.rejects(
      outbox.add({id: `toggle_${i}`, method: 'PUT', path: '/v1/items/itm_1/state', body: {watched: i % 2 === 0}}),
      OutboxWaiting,
    );
  }
  // Orthogonal field edit on the same item is preserved alongside watched.
  await assert.rejects(
    outbox.add({id: 'fav_1', method: 'PUT', path: '/v1/items/itm_1/state', body: {favorite: true}}),
    OutboxWaiting,
  );
  assert.equal(map.size, 2);
  assert.deepEqual([...map.values()].map(e => e.body), [{watched: false}, {favorite: true}]);

  online = true;
  outbox.wake();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(sent.length, 2);
  assert.equal(map.size, 0);
  outbox.dispose();
});

test('session-lifecycle recomputes offline downloads permission when envelopeChanged switches to a PIN-locked profile', () => {
  const server = {serverId: 'srv_1', name: 'Home', signIn: 'local' as const};
  const rememberedHeld: HeldSignIn = {
    server,
    viewer: {accountId: 'acc_1', profileId: 'prf_remembered', role: 'owner', familyId: 'fam_1'},
    remembered: true,
    profilePinRequired: true,
  };
  const lockedHeld: HeldSignIn = {
    server,
    viewer: {accountId: 'acc_1', profileId: 'prf_locked', role: 'member', familyId: 'fam_2'},
    remembered: false,
    profilePinRequired: true,
  };
  const connecting = nextLifecycle(initialLifecycle, {type: 'recordsRead', outcome: 'ok', servers: 1, held: rememberedHeld})!;
  const offline = nextLifecycle(connecting.snapshot, {type: 'connectFailed', failure: {reason: 'offline'}})!;
  assert.equal(offline.snapshot.state.kind, 'offline');
  assert.equal(offline.snapshot.state.downloads, true);

  const switched = nextLifecycle(offline.snapshot, {type: 'envelopeChanged', servers: 1, held: lockedHeld})!;
  assert.equal(switched.snapshot.state.kind, 'offline');
  assert.equal(switched.snapshot.state.downloads, false);
});
