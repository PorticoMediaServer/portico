import assert from 'node:assert/strict';
import test from 'node:test';
import {bindOfflineDownloadsLifecycle, classifyDownloadMedia, desktopDownloads, downloadArtwork, OfflineAudioController, offlineDownloads, partAt, type AudioElementLike} from '../src/downloads.ts';

const item = {downloadId: 'dl_1', itemId: 'itm_1', versionId: 'ver_1', quality: 'original',
  item: {id: 'itm_1', kind: 'movie', title: 'A film', images: {poster: '/v1/images/p', backdrop: '/v1/images/b'}, state: {watched: false, positionMs: 600_000.4, playCount: 0, favorite: false, inList: false, notInterested: false}, durationMs: 60_000, versions: [{id: 'ver_1', durationMs: 60_000, parts: [{durationMs: 60_000}]}]},
  files: [{url: '/v1/media/g/file/1', sizeBytes: 1000, container: 'mkv', sha256: 'a'.repeat(64)}],
  subtitles: [{id: 's0', source: 'embedded', format: 'subrip', language: 'en', forced: false, sdh: false, default: false, deliveries: []},
    {id: 'f1', source: 'sidecar', format: 'srt', language: 'fr', forced: false, sdh: false, default: false, deliveries: [], url: '/v1/media/g/subtitles/f1'}], chapters: [], markers: [], audio: []};

function fakeAudio(): AudioElementLike & {trigger(event: string): void; played: boolean} {
  const listeners = new Map<string, Set<() => void>>();
  const el = {
    src: '',
    currentTime: 0,
    played: false,
    play() { el.played = true; el.trigger('playing'); },
    pause() { el.trigger('pause'); },
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) { listeners.get(type)?.delete(listener); },
    trigger(type: string) { for (const fn of [...(listeners.get(type) ?? [])]) fn(); },
  };
  return el;
}

/** The server (sync, the item's files, received, remove) and the app's store, both recorded. */
function fakes() {
  const server: string[] = [], app: [string, Record<string, unknown> | undefined][] = [];
  let entries: Record<string, unknown>[] = [];
  let rules = {removeWatched: false, unmeteredOnly: false, limitBytes: 0};
  let rulesRevision = 1;
  let folder = '/tmp/portico-downloads';
  let plays = [{itemId: 'itm_1', playId: 'play_1', positionMs: 30_000, playedMs: 31_000, madeAtMs: Date.now() - 5000}];
  const api = {
    mediaUrl: (path: string) => 'http://server.test' + path,
    async request(path: string, method = 'GET', body?: unknown) {
      server.push(`${method} ${path}`);
      if (path === '/v1/items/state:batch') server.push(JSON.stringify(body));
      if (path === '/v1/downloads/sync') return {remove: [], fetch: [{downloadId: 'dl_1', itemId: 'itm_1'}], playableForMs: 30 * 86_400_000, playableUntil: '2099-01-01T00:00:00Z'};
      if (path === '/v1/downloads/dl_1/items/itm_1') return item;
      return undefined;
    },
  };
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    app.push([command, args]);
    if (command === 'downloads_list') return {entries, playableUntilMs: Date.now() + 60_000, rules, rulesRevision, folder} as T;
    if (command === 'downloads_plays') return plays as T;
    if (command === 'downloads_sent') plays = plays.filter(p => !(args as {playIds: string[]}).playIds.includes(p.playId));
    if (command === 'downloads_fetch') entries = [{serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_1', itemId: 'itm_1', quality: 'original',
      title: {kind: 'movie', title: 'A film', onServer: true}, files: [{name: '1.mkv', bytes: 1000, done: 1000}], state: 'ready', received: false, addedMs: 1}];
    if (command === 'downloads_change' && (args as {action: string}).action === 'remove') entries = [];
    if (command === 'downloads_change' && (args as {action: string}).action === 'pause') {
      entries = entries.map(e => ({...e, state: 'paused'}));
    }
    if (command === 'downloads_artwork') return new Uint8Array([137, 80, 78, 71]).buffer as T;
    if (command === 'downloads_file') return new Uint8Array([1, 2, 3, 4]).buffer as T;
    if (command === 'downloads_storage') return {totalBytes: 1000_000, freeBytes: 400_000, usedBytes: 3000, otherDownloadsBytes: 2000} as T;
    if (command === 'downloads_others') return {snapshotToken: 'tok_1', bytes: 2000} as T;
    if (command === 'downloads_set_rules') {
      const a = args as {expectedRevision: number; rules: typeof rules};
      if (a.expectedRevision !== rulesRevision) throw new Error('conflict');
      rules = a.rules;
      rulesRevision += 1;
      return rulesRevision as T;
    }
    if (command === 'downloads_choose_folder') {
      folder = '/tmp/portico-custom';
      return true as T;
    }
    return undefined as T;
  };
  return {server, app, api, invoke, setEntries: (next: Record<string, unknown>[]) => { entries = next; }};
}
const scope = {authority: 'local' as const, serverId: 'srv_1', accountId: 'acc_1', profileId: 'prf_1', sessionFamilyId: 'fam_1'};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('what the server says to fetch is fetched into the app, and the server is told once it is all here', async () => {
  const f = fakes(), life = new AbortController();
  const binding = await desktopDownloads(f.invoke)({runtime: {scope} as never, api: f.api as never, isCurrent: () => true, signal: life.signal});
  await settle();
  const fetch = f.app.find(([command]) => command === 'downloads_fetch')![1] as {ask: {files: {url: string; bytes: number; container: string; sha256: string}[]; positionMs: number; artwork?: string}};
  assert.deepEqual((fetch.ask as unknown as {subtitles: unknown}).subtitles, [{url: 'http://server.test/v1/media/g/subtitles/f1', format: 'srt', language: 'fr'}],
    'the subtitle beside the file comes along; the one inside it is in the file already');
  assert.equal(fetch.ask.artwork, 'http://server.test/v1/images/p?w=480&h=480', "a film's poster, at the server's small size");
  assert.deepEqual(fetch.ask.files, [{url: 'http://server.test/v1/media/g/file/1', bytes: 1000, container: 'mkv', sha256: 'a'.repeat(64)}], 'the store gets the whole address and sha256');
  assert.equal(fetch.ask.positionMs, 600_000, 'Play starts where the person was when it was downloaded');
  assert.ok(f.server.includes('POST /v1/downloads/dl_1/items/itm_1/received'));
  assert.ok(f.app.some(([command, args]) => command === 'downloads_change' && (args as {action: string}).action === 'received'));
  const batch = JSON.parse(f.server[f.server.indexOf('POST /v1/items/state:batch') + 1]!) as {plays: {playId: string; positionMs: number; madeAgoMs: number}[]};
  assert.equal(batch.plays[0]!.playId, 'play_1', 'a play made with or without the server is sent at the next sync');
  assert.ok(batch.plays[0]!.madeAgoMs >= 5000);
  assert.ok(f.app.some(([command, args]) => command === 'downloads_sent' && (args as {playIds: string[]}).playIds[0] === 'play_1'));
  assert.ok(f.app.some(([command, args]) => command === 'downloads_permission' && (args as {untilMs: number}).untilMs > Date.now() + 29 * 86_400_000));
  const row = binding.localDownloads.getSnapshot().items[0]!;
  assert.equal(row.state, 'ready'); assert.equal(row.offlineAccess, 'valid'); assert.equal(row.percent, 100);
  assert.equal((await binding.localDownloads.getArtwork(row.id, life.signal))?.size, 4, "the kept picture's bytes");
  assert.equal(binding.localDownloads.getSnapshot().storage?.otherDownloadsBytes, 2000, "other profiles' space is shown");
  const fetchAsk = f.app.find(([command]) => command === 'downloads_fetch')![1] as {ask: {accountId: string}};
  assert.equal(fetchAsk.ask.accountId, 'acc_1', 'each download records its account, so only its other profiles count');
  const others = await binding.localDownloads.previewOtherProfiles(life.signal);
  assert.deepEqual([others.snapshotToken, others.bytes, others.scope], ['tok_1', 2000, scope]);
  await binding.localDownloads.removeOtherProfiles(others, life.signal);
  assert.deepEqual(f.app.find(([command]) => command === 'downloads_remove_others')![1], {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prf_1', snapshotToken: 'tok_1'}, 'only what was shown');
  await binding.localDownloads.action(row.id, 0, 'remove', life.signal);
  assert.ok(f.server.includes('DELETE /v1/downloads/dl_1/items/itm_1'), 'taken out on the server too, so its sync does not bring it back');
  assert.equal(binding.localDownloads.getSnapshot().items.length, 0);
  binding.dispose(); life.abort();
});

test('paused downloads are not marked held so they remain resumable, and openFolder/chooseFolder/setRules/actionGroup work', async () => {
  const f = fakes(), life = new AbortController();
  f.setEntries([
    {serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_s1', itemId: 'song_1', quality: 'original',
      title: {kind: 'song', title: 'Track 1', parentId: 'alb_1', parentTitle: 'Album A', groupId: '', artist: 'Artist', onServer: true},
      files: [{name: '1.flac', bytes: 1000, done: 500}], state: 'paused', received: false, addedMs: 1},
    {serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_s2', itemId: 'song_2', quality: 'original',
      title: {kind: 'song', title: 'Track 2', parentId: 'alb_1', parentTitle: 'Album A', groupId: '', artist: 'Artist', onServer: true},
      files: [{name: '1.flac', bytes: 1000, done: 500}], state: 'paused', received: false, addedMs: 2},
  ]);
  const api = {
    mediaUrl: (path: string) => 'http://server.test' + path,
    async request(path: string, method = 'GET') {
      f.server.push(`${method} ${path}`);
      if (path === '/v1/downloads/sync') return {remove: [], fetch: [], playableForMs: 86_400_000, playableUntil: '2099-01-01T00:00:00Z'};
      return undefined;
    },
  };
  const binding = await desktopDownloads(f.invoke)({runtime: {scope} as never, api: api as never, isCurrent: () => true, signal: life.signal});
  await settle();
  const snap = binding.localDownloads.getSnapshot();
  assert.equal(snap.items[0]!.state, 'paused');
  assert.equal(snap.items[0]!.held, false, 'paused downloads must not set held=true or Resume disappears');
  assert.equal(snap.groups?.length, 1);
  assert.equal(snap.groups![0]!.held, false);
  assert.equal(snap.rules?.revision, 1);
  assert.equal(snap.folder?.displayPath, '/tmp/portico-downloads');

  await binding.localDownloads.openFolder(life.signal);
  assert.ok(f.app.some(([c]) => c === 'downloads_open_folder'));

  const updated = await binding.localDownloads.setRules(1, {removeWatched: true, unmeteredOnly: false, limitBytes: 5_000_000_000}, life.signal);
  assert.equal(updated.revision, 2);
  assert.equal(binding.localDownloads.getSnapshot().rules?.value.removeWatched, true);

  await binding.localDownloads.chooseFolder(life.signal);
  assert.equal(binding.localDownloads.getSnapshot().folder?.displayPath, '/tmp/portico-custom');

  await assert.rejects(() => binding.localDownloads.actionGroup({kind: 'songs', parentId: 'alb_1'}, 'stale-rev', 'pause', life.signal));
  await binding.localDownloads.actionGroup({kind: 'songs', parentId: 'alb_1'}, snap.groups![0]!.revision, 'pause', life.signal);
  assert.equal(f.app.filter(([c, a]) => c === 'downloads_change' && (a as {action: string}).action === 'pause').length, 2);
  binding.dispose(); life.abort();
});

test('non-video downloads never route to mpv: audio plays via web audio and books open via reader/opener', async () => {
  assert.equal(classifyDownloadMedia({title: {kind: 'movie'} as never, files: [{name: '1.mkv', bytes: 1, done: 1}]}), 'video');
  assert.equal(classifyDownloadMedia({title: {kind: 'book'} as never, files: [{name: '1.epub', bytes: 1, done: 1}]}), 'book');
  assert.equal(classifyDownloadMedia({title: {kind: 'audiobook'} as never, files: [{name: '1.m4b', bytes: 1, done: 1}]}), 'audio');
  assert.equal(classifyDownloadMedia({title: {kind: 'song'} as never, files: [{name: '1.flac', bytes: 1, done: 1}]}), 'audio');

  const calls: [string, Record<string, unknown> | undefined][] = [];
  const audioEl = fakeAudio();
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    if (command === 'downloads_list') {
      return {
        playableUntilMs: Date.now() + 60_000,
        entries: [
          {serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_v', itemId: 'vid_1', quality: 'original', title: {kind: 'movie', title: 'Film', onServer: true}, files: [{name: '1.mkv', bytes: 10, done: 10}], state: 'ready', received: true, addedMs: 1},
          {serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_a', itemId: 'aud_1', quality: 'original', title: {kind: 'audiobook', title: 'Book Audio', onServer: true}, files: [{name: '1.m4b', bytes: 10, done: 10}], state: 'ready', received: true, addedMs: 2, positionMs: 12_000},
          {serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_b', itemId: 'bk_1', quality: 'original', title: {kind: 'book', title: 'Novel', onServer: true}, files: [{name: '1.epub', bytes: 10, done: 10}], state: 'ready', received: true, addedMs: 3},
        ],
      } as T;
    }
    if (command === 'downloads_file') return new Uint8Array([0, 1, 2, 3]).buffer as T;
    return undefined as T;
  };
  const port = offlineDownloads(invoke, 'srv_1', 'prf_1', {createAudio: () => audioEl});
  await settle();
  const items = port.snapshot().items;
  assert.equal(items.length, 3);

  await port.play!(items[0]!.id);
  assert.equal(calls.filter(([c]) => c === 'downloads_play').length, 1, 'video routes to mpv');

  await port.play!(items[1]!.id);
  assert.equal(calls.filter(([c]) => c === 'downloads_play').length, 1, 'audio does NOT route to mpv');
  assert.ok(calls.some(([c]) => c === 'downloads_file'), 'audio loads bytes for web audio playback');
  assert.equal(audioEl.played, true);
  assert.equal(audioEl.currentTime, 12);
  audioEl.currentTime = 45;
  audioEl.trigger('ended');
  await settle();
  assert.ok(calls.some(([c, a]) => c === 'downloads_record_play' && (a as {ended: boolean}).ended === true));

  await port.play!(items[2]!.id);
  assert.equal(calls.filter(([c]) => c === 'downloads_play').length, 1, 'book does NOT route to mpv');
  assert.ok(calls.some(([c]) => c === 'downloads_open_file'), 'offline book opens via opener');

  port.retire?.();
});

test('offline downloads lifecycle re-binds on sign-in, profile switch, external clear, and sign-out', async () => {
  let viewer: {serverId: string; profileId: string} | null = null;
  let changeListener: (() => void) | undefined;
  let installedPort: ReturnType<typeof offlineDownloads> | undefined;
  const getInstalled = () => installedPort;
  const invoke = async <T,>(command: string) => {
    if (command === 'downloads_list') return {entries: [], playableUntilMs: Date.now() + 60_000} as T;
    return undefined as T;
  };
  const lifecycle = bindOfflineDownloadsLifecycle({
    invoke,
    readViewer: async () => viewer,
    observeChanges: cb => { changeListener = cb; return () => { changeListener = undefined; }; },
    install: port => { installedPort = port as ReturnType<typeof offlineDownloads> | undefined; return () => { if (installedPort === port) installedPort = undefined; }; },
    clear: () => { const p = installedPort; installedPort = undefined; p?.retire?.(); },
  });

  // Boot signed out -> nothing installed.
  await lifecycle.sync();
  assert.equal(getInstalled(), undefined);

  // User signs in -> installs offline downloads for profile 1.
  viewer = {serverId: 'srv_1', profileId: 'prf_1'};
  changeListener?.();
  await settle();
  const firstPort = getInstalled();
  assert.ok(firstPort, 'installed on sign-in');

  // External clearOfflineDownloads (as viewer-selection-storage does on profile switch) -> re-binds cleanly!
  firstPort.retire?.();
  installedPort = undefined;
  viewer = {serverId: 'srv_1', profileId: 'prf_2'};
  changeListener?.();
  await settle();
  assert.ok(getInstalled() && getInstalled() !== firstPort, 're-installed after profile switch');

  // User signs out -> clears port.
  viewer = null;
  changeListener?.();
  await settle();
  assert.equal(getInstalled(), undefined, 'cleared on sign-out');
  lifecycle.dispose();
});

test("each tile's picture fits its shape, and a title with none has none", () => {
  const images = {poster: '/p', backdrop: '/b', thumb: '/t', cover: '/c'};
  const title = (kind: string) => ({kind, title: 'x', onServer: true}) as never;
  assert.equal(downloadArtwork(title('episode'), images), '/t?w=480&h=480');
  assert.equal(downloadArtwork(title('episode'), {backdrop: '/b'}), '/b?w=480&h=480');
  assert.equal(downloadArtwork(title('album'), images), '/c?w=480&h=480');
  assert.equal(downloadArtwork(title('movie'), images), '/p?w=480&h=480');
  assert.equal(downloadArtwork(title('movie'), {}), undefined);
});


test('desktop drains offline plays before sync, clamps madeAgoMs, syncs removeWatched, persists metadata, and auto-retries failed entries', async () => {
  const f = fakes(), life = new AbortController();
  const patchCalls: unknown[] = [];
  const baseRequest = f.api.request;
  (f.api as {request: (path: string, method?: string, body?: unknown) => Promise<unknown>}).request = async (path: string, method = 'GET', body?: unknown) => {
    if (path === '/v1/preferences' && method === 'PATCH') {
      patchCalls.push(body);
      return {};
    }
    if (path === '/v1/downloads/dl_1/items/itm_1') {
      return {
        ...item,
        chapters: [{title: 'Ch 1', startMs: 0}],
        markers: [{id: 'intro-0', type: 'intro', startMs: 0, endMs: 5000, confidence: 'detected', automaticSafe: true}],
        audio: [{id: '1', codec: 'aac', language: 'en', title: 'English', channels: 2, default: true}],
        lyrics: [{synced: true, lines: [{startMs: 0, text: 'La'}]}],
      };
    }
    return baseRequest(path, method, body);
  };
  const oldPlay = {itemId: 'itm_1', playId: 'play_old', positionMs: 1000, playedMs: 1000, madeAtMs: Date.now() - 50 * 86_400_000};
  const baseInvoke = f.invoke;
  let plays = [oldPlay];
  const invoke: typeof f.invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === 'downloads_plays') return plays as T;
    if (command === 'downloads_sent') {
      plays = plays.filter(p => !(args as {playIds: string[]}).playIds.includes(p.playId));
      return undefined as T;
    }
    return baseInvoke<T>(command, args);
  };
  f.setEntries([{
    serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_1', itemId: 'itm_1', quality: 'original',
    title: {kind: 'movie', title: 'A film', onServer: true},
    files: [{name: '1.mkv', bytes: 1000, done: 500}],
    state: 'failed', retryAfterMs: Date.now() - 1000, received: false, addedMs: 1,
  }]);

  const binding = await desktopDownloads(invoke)({runtime: {scope} as never, api: f.api as never, isCurrent: () => true, signal: life.signal});
  await settle();

  const batchIdx = f.server.indexOf('POST /v1/items/state:batch');
  const syncIdx = f.server.indexOf('POST /v1/downloads/sync');
  assert.ok(batchIdx >= 0 && syncIdx > batchIdx, `expected state:batch before sync, got ${JSON.stringify(f.server)}`);

  const batch = JSON.parse(f.server[batchIdx + 1]!) as {plays: {madeAgoMs: number}[]};
  assert.equal(batch.plays[0]!.madeAgoMs, 35 * 24 * 60 * 60 * 1000);

  const fetchCall = f.app.find(([cmd]) => cmd === 'downloads_fetch')![1] as {ask: {chapters: unknown[]; markers: unknown[]; audio: unknown[]; lyrics: unknown[]}};
  assert.equal(fetchCall.ask.chapters.length, 1);
  assert.equal(fetchCall.ask.markers.length, 1);
  assert.equal(fetchCall.ask.audio.length, 1);
  assert.equal(fetchCall.ask.lyrics.length, 1);

  await binding.localDownloads.setRules(1, {removeWatched: true, unmeteredOnly: false, limitBytes: 0}, life.signal);
  await settle();
  assert.deepEqual(patchCalls[0], {scope: 'profile-device', deviceClass: 'web', values: {'downloads.deleteWatched': true}});

  binding.dispose();
  life.abort();
});

test('desktop offline audio streams via loopback media URL across multi-part audiobooks and offline books read via byte ranges', async () => {
  const audio = fakeAudio();
  const invoked: [string, Record<string, unknown> | undefined][] = [];
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    invoked.push([command, args]);
    if (command === 'downloads_list') {
      return {
        playableUntilMs: Date.now() + 60_000,
        clockFloorMs: Date.now(),
        entries: [
          {
            serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_ab', itemId: 'ab_1', quality: 'original',
            title: {kind: 'audiobook_file', title: 'Dune', artist: 'Frank Herbert', onServer: true},
            files: [
              {name: '1.m4b', bytes: 1000, done: 1000},
              {name: '2.m4b', bytes: 1000, done: 1000},
            ],
            state: 'ready', received: true, addedMs: 1, artwork: true,
          },
          {
            serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_bk', itemId: 'bk_1', quality: 'original',
            title: {kind: 'ebook', title: 'Foundation', artist: 'Isaac Asimov', onServer: true},
            files: [{name: '1.epub', bytes: 500, done: 500, sha256: 'a'.repeat(64)}],
            state: 'ready', received: true, addedMs: 2, artwork: true,
          },
        ],
      } as T;
    }
    if (command === 'downloads_media_url') {
      const idx = (args as {index: number}).index;
      return `http://127.0.0.1:45678/stream/tok_${idx}` as T;
    }
    if (command === 'downloads_file_range') {
      return new Uint8Array([80, 75, 3, 4]).buffer as T;
    }
    if (command === 'downloads_artwork') {
      return new Uint8Array([137, 80, 78, 71]).buffer as T;
    }
    return undefined as T;
  };
  const port = offlineDownloads(invoke, 'srv_1', 'prf_1', {createAudio: () => audio});
  await settle();

  const items = port.snapshot().items;
  assert.equal(items.length, 2);
  assert.equal(items[0]!.revision, 1, 'artwork revision exposed for offline rows');
  const art = await port.getArtwork?.(items[0]!.id);
  assert.equal(art?.size, 4);

  await port.play?.(items[0]!.id);
  assert.equal(audio.src, 'http://127.0.0.1:45678/stream/tok_0');
  assert.ok(!invoked.some(([cmd]) => cmd === 'downloads_file'), 'must not load whole audio file into RAM');
  assert.equal(port.playback().partIndex, 0);
  assert.equal(port.playback().partCount, 2);

  port.controls?.setRate(1.5);
  assert.equal(port.playback().playbackRate, 1.5);

  audio.trigger('ended');
  await settle();
  assert.equal(audio.src, 'http://127.0.0.1:45678/stream/tok_1', 'multi-part audiobook advances to part 2');
  assert.equal(port.playback().partIndex, 1);

  const book = await port.openBook?.(items[1]!.id);
  assert.ok(book);
  assert.equal(book.format, 'epub');
  const header = await book.readRange(0, 4);
  assert.deepEqual([...header], [80, 75, 3, 4]);
  port.retire?.();
});

test('OfflineAudioController ignores stale async play resolution after stop and revokes stale blob URLs', async () => {
  const audio = fakeAudio();
  let resolveFile: ((buf: ArrayBuffer) => void) | undefined;
  const invoke = async <T,>(command: string) => {
    if (command === 'downloads_media_url') throw new Error('fallback');
    if (command === 'downloads_file') {
      return await new Promise<T>(resolve => {
        resolveFile = resolve as unknown as typeof resolveFile;
      });
    }
    return undefined as T;
  };
  const revoked: string[] = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
    origRevoke.call(URL, url);
  };
  try {
    const ctrl = new OfflineAudioController(invoke, () => audio);
    const entry = {
      serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_a', itemId: 'aud_1', quality: 'original',
      title: {kind: 'song', title: 'Track', onServer: true} as never,
      files: [{name: '1.mp3', bytes: 10, done: 10}],
      state: 'ready' as const, received: true, addedMs: 1,
    };
    const playPromise = ctrl.play(entry, 0, 5);
    await settle();
    ctrl.stop();
    resolveFile!(new Uint8Array([1, 2, 3, 4]).buffer);
    await playPromise;
    assert.equal(audio.src, '', 'stale play must not overwrite stopped audio element src');
    assert.equal(ctrl.snapshot().phase, 'idle');
    assert.equal(revoked.length, 1, 'stale blob URL is revoked immediately');
    ctrl.dispose();
  } finally {
    URL.revokeObjectURL = origRevoke;
  }
});

test('desktopDownloads step does not re-fetch a failed or queued title just removed by server sync', async () => {
  const f = fakes(), life = new AbortController();
  f.setEntries([{
    serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_1', itemId: 'itm_1', quality: 'original',
    title: {kind: 'movie', title: 'Removed film', onServer: true},
    files: [{name: '1.mkv', bytes: 1000, done: 200}],
    state: 'failed', retryAfterMs: Date.now() - 1000, received: false, addedMs: 1,
  }]);
  const api = {
    mediaUrl: (path: string) => 'http://server.test' + path,
    async request(path: string, method = 'GET') {
      f.server.push(`${method} ${path}`);
      if (path === '/v1/downloads/sync') {
        return {remove: [{downloadId: 'dl_1', itemId: 'itm_1'}], fetch: [], playableForMs: 86_400_000, playableUntil: '2099-01-01T00:00:00Z'};
      }
      return undefined;
    },
  };
  const binding = await desktopDownloads(f.invoke)({runtime: {scope} as never, api: api as never, isCurrent: () => true, signal: life.signal});
  await settle();
  assert.ok(
    f.app.some(([c, a]) => c === 'downloads_change' && (a as {action: string}).action === 'remove'),
    'sync removed the download locally',
  );
  assert.equal(
    f.app.filter(([c]) => c === 'downloads_fetch').length,
    0,
    'removed failed entry must not be immediately re-fetched from stale listing',
  );
  binding.dispose();
  life.abort();
});

test('a place in a book of several files is the file it is in and the place in that file', () => {
  const files = (...offsets: (number | undefined)[]) => ({files: offsets.map((offsetMs, index) => ({name: `${index}.m4b`, bytes: 1, done: 1, ...(offsetMs === undefined ? {} : {offsetMs})}))});
  assert.deepEqual(partAt(files(0, 60_000, 90_000), 75_500), {part: 1, seconds: 15.5});
  assert.deepEqual(partAt(files(0, 60_000, 90_000), 60_000), {part: 1, seconds: 0});
  assert.deepEqual(partAt(files(0), 30_000), {part: 0, seconds: 30});
  assert.deepEqual(partAt(files(0, undefined), 75_500), {part: 0, seconds: 0}, 'an older download does not know where its files start');
});

test('a book left in its second file is resumed there and saved in the title\'s own time', async () => {
  const audio = fakeAudio(), plays: {play: {positionMs: number}; ended: boolean}[] = [], asked: number[] = [];
  const invoke = async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === 'downloads_media_url') {asked.push((args as {index: number}).index); return `http://127.0.0.1:1/${asked.at(-1)}` as T;}
    if (command === 'downloads_record_play') plays.push(args as never);
    return undefined as T;
  };
  const entry = (offsets: boolean) => ({serverId: 'srv_1', profileId: 'prf_1', downloadId: 'dl_a', itemId: 'ab_1', quality: 'original', title: {kind: 'audiobook_file', title: 'Dune', onServer: true} as never,
    files: [{name: '1.m4b', bytes: 1, done: 1, ...(offsets ? {offsetMs: 0} : {})}, {name: '2.m4b', bytes: 1, done: 1, ...(offsets ? {offsetMs: 60_000} : {})}], state: 'ready' as const, received: true, addedMs: 1, positionMs: 75_000});
  const ctrl = new OfflineAudioController(invoke, () => audio);
  await ctrl.play(entry(true)); audio.trigger('loadedmetadata');
  assert.deepEqual(asked, [1]); assert.equal(audio.currentTime, 15);
  audio.currentTime = 20; await ctrl.flush(false);
  assert.deepEqual(plays.map(({play, ended}) => [play.positionMs, ended]), [[80_000, false]]);
  // With no known places, a minute into the second file would be saved as a minute into the book.
  plays.length = 0; await ctrl.play(entry(false), 1); audio.trigger('loadedmetadata'); audio.currentTime = 20; await ctrl.flush(false);
  assert.deepEqual(plays, []);
  ctrl.dispose();
});
