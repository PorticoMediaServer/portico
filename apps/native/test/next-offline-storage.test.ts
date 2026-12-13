import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeModules,device} from './react-native-stub.mjs';
import {OfflineDownloads, offlineOwnerKey} from '../src-next/platform/offline-downloads';
import {HttpLocalApi, type LocalSession} from '../../../packages/client-core/src/http';
import type {OutboxEntry} from '../../../packages/client-core/src/outbox';

test('volume capacity is the native metric and is never synthesized from free space plus downloads', async () => {
  const native=NativeModules.PorticoDownloads, original=native.storage;
  device.reset();
  try {
    for (const total of [123456,undefined,NaN,-1,0,1.5,Number.MAX_SAFE_INTEGER+1]) {
      native.storage=async()=>({freeBytes:1000,usedBytes:50,storedBytes:400,allocatedBytes:512,...(total===undefined?{}:{totalBytes:total})});
      const store=new OfflineDownloads();
      try {
        assert.equal(store.getSnapshot().totalBytes,undefined);
        await store.open();await new Promise(done=>setImmediate(done));
        assert.equal(store.getSnapshot().freeBytes,1000);assert.equal(store.getSnapshot().usedBytes,50);
        assert.equal(store.getSnapshot().totalBytes,total===123456?123456:undefined);
        assert.equal(store.getSnapshot().storedBytes,400);assert.equal(store.getSnapshot().allocatedBytes,512);
      } finally {store.dispose();}
    }
  } finally {native.storage=original;device.reset();}
});

test('A3 P1-8: OfflineDownloads.syncProgress() offline uses deterministic Idempotency-Key and never duplicates Outbox entries', async () => {
  const native = NativeModules.PorticoDownloads;
  const originalStorage = native.storage;
  device.reset();
  const viewer = {authority: 'local', accountId: 'acc1', profileId: 'prof1', serverId: 'srv1'};
  const owner = offlineOwnerKey(viewer);
  const observedAt = '2026-10-01T12:00:00.000Z';
  device.state = JSON.stringify({
    version: 3,
    settings: {wifiOnly: false, deleteWatched: false, limitBytes: 0},
    plays: {
      [owner]: {
        play_offline_1: {
          playId: 'play_offline_1',
          itemId: 'itm_movie',
          downloadId: 'dl_1',
          positionSeconds: 120,
          playedMs: 60_000,
          observedAt,
        },
      },
    },
    resume: {}, wanted: {}, wantedPublications: {}, enrolledMembers: {}, removed: {}, places: {}, notes: {}, permissions: {}, clockFloor: 0,
  });
  const stored = new Map<string, OutboxEntry>();
  const api = new HttpLocalApi('https://server.test', 'tok', async () => { throw new TypeError('offline'); });
  api.setOutboxSession({
    accessToken: 'tok', expiresAt: '2099-01-01T00:00:00Z', authorizationHorizon: '2099-01-02T00:00:00Z',
    tokenGeneration: '1', sessionFamilyId: 'fam',
    viewer: {...viewer, role: 'member'},
  } as LocalSession);
  const outbox = api.configureOutbox({
    list: async () => [...stored.values()],
    put: async entry => { stored.set(entry.id, structuredClone(entry)); },
    delete: async id => { stored.delete(id); },
  });
  const fakeService = {
    subscribe: () => () => {},
    getSnapshot: () => ({items: [], requests: []}),
  };
  const store = new OfflineDownloads();
  try {
    native.storage = async () => ({freeBytes: 10_000_000_000, usedBytes: 0});
    await store.open();
    store.connect(api as never, fakeService as never, viewer);
    for (let i = 0; i < 25; i++) {
      await store.syncProgress();
    }
    const entries = [...stored.values()];
    assert.equal(entries.length, 1, '25 offline syncProgress() calls produce exactly 1 coalesced outbox entry');
    assert.equal(entries[0]!.path, '/v1/items/state:batch');
    assert.equal(entries[0]!.id, `offline-play-play_offline_1-${Date.parse(observedAt)}`);
  } finally {
    store.dispose();
    outbox.dispose();
    native.storage = originalStorage;
    device.reset();
  }
});

test('A3 P1-9: OfflineDownloads.fetch() does not double-count the starting file against limitBytes or freeBytes', async () => {
  const native = NativeModules.PorticoDownloads;
  const originalStorage = native.storage;
  device.reset();
  const viewer = {authority: 'local', accountId: 'acc1', profileId: 'prof1', serverId: 'srv1'};
  const owner = offlineOwnerKey(viewer);
  const limitBytes = 2_000_000_000; // 2 GB limit
  const fileBytes = 1_200_000_000;  // 1.2 GB (60% of limit — previously failed 1.2 + 1.2 > 2.0!)
  device.state = JSON.stringify({
    version: 3,
    settings: {wifiOnly: false, deleteWatched: false, limitBytes},
    plays: {}, resume: {}, wanted: {}, wantedPublications: {}, enrolledMembers: {}, removed: {}, places: {}, notes: {},
    permissions: {[owner]: Date.now() + 86_400_000},
    clockFloor: 0,
  });
  const api = {
    baseUrl: 'https://server.test',
    mediaUrl: (p: string) => `https://server.test${p}`,
    request: async (path: string) => {
      if (path === '/v1/downloads/sync') {
        return {
          permission: {playableUntil: new Date(Date.now() + 86_400_000).toISOString(), playableForMs: 86_400_000},
          downloads: [],
        };
      }
      return {};
    },
  };
  const prep = {
    id: 'copy_big',
    downloadId: 'dl_big',
    itemId: 'itm_big',
    quality: 'original',
    state: 'ready' as const,
    title: {kind: 'movie', title: 'Big Film', onServer: true},
    artifact: {bytes: fileBytes, sha256: 'a'.repeat(64), ref: 'ref_1', fileName: 'big.mp4', contentType: 'video/mp4'},
  };
  const fakeService = {
    subscribe: () => () => {},
    getSnapshot: () => ({items: [prep], requests: []}),
    downloaded: async () => ({
      id: 'copy_big',
      versionId: 'ver_1',
      revision: '0123456789abcdef',
      item: {id: 'itm_big', kind: 'movie', title: 'Big Film', libraryId: 'lib1', images: {}, state: {positionMs: 0}},
      files: [{container: 'mp4', bytes: fileBytes}],
      chapters: [],
      markers: [],
      audio: [],
      subtitles: [],
    }),
    grant: async () => ({
      url: '/v1/downloads/copy_big/file',
      artifact: {bytes: fileBytes, sha256: 'a'.repeat(64), ref: 'ref_1', fileName: 'big.mp4', contentType: 'video/mp4'},
    }),
  };
  const store = new OfflineDownloads();
  try {
    native.storage = async () => ({freeBytes: 10_000_000_000, usedBytes: 0});
    await store.open();
    store.connect(api as never, fakeService as never, viewer);
    await new Promise(resolve => setImmediate(resolve));
    await store.fetch(prep as never);
    assert.equal(device.started.length, 1, '1.2 GB download within 2 GB limit is admitted and starts natively');
    assert.equal(device.started[0]!.id, 'copy_big');
  } finally {
    store.dispose();
    native.storage = originalStorage;
    device.reset();
  }
});
