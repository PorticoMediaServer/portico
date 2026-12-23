import test from 'node:test';
import assert from 'node:assert/strict';
import {offlineFixture, viewer, owner, digest, title, settle, deferred, preparation} from './helpers/offline-fixture.mjs';

type Fixture = Awaited<ReturnType<typeof offlineFixture>>;
const film = (f: Fixture, id: string, itemId: string, extra = {}) => f.seed(id, itemId, {sha256: digest, ...extra, meta: {downloadId: 'dl_' + id, owner, title, kind: 'movie', bundle: 4}});
const at = (positionMs: number) => () => ({id: 'item', kind: 'movie', title: 'Title', state: {positionMs}});
const entry = (f: Fixture, id: string) => f.offline.getSnapshot().entries.find((value: any) => value.id === id)!;
const kept = (resume: Record<string, number>, plays = {}) => JSON.stringify({version: 3, resume: {[owner]: resume}, plays: {[owner]: plays}});
/** The place kept on this device for a title, as it would be read after a restart. */
const place = (f: Fixture, itemId = 'itm_film') => JSON.parse(f.disk.state || '{}').resume?.[owner]?.[itemId];
const reads = (f: Fixture, itemId: string) => f.calls.filter(call => call.path === '/v1/items/' + itemId).length;

test('a downloaded film follows the place it was left at on another device', async t => {
  const f = await offlineFixture({state: kept({itm_film: 60})}); t.after(() => f.offline.dispose());
  film(f, 'film', 'itm_film'); f.handlers.set('/v1/items/itm_film', at(1_200_000));
  await f.offline.open(); f.offline.adopt(viewer);
  assert.equal(place(f), 60);
  f.offline.connect(f.api, f.service, viewer); await settle();
  assert.equal(place(f), 1200);
  f.offline.disconnect();
  assert.equal((await f.offline.localMedia(entry(f, 'film'))).startSeconds, 1200, 'and it starts there with no server');
  f.offline.connect(f.api, f.service, viewer); await settle();
  const before = reads(f, 'itm_film');
  await f.offline.collect(); await settle();
  assert.equal(reads(f, 'itm_film'), before, 'the next pass does not read it again at once');
});

test('a place this device has not sent yet is never replaced by the older one on the server', async t => {
  const f = await offlineFixture(); t.after(() => f.offline.dispose());
  film(f, 'film', 'itm_film'); f.handlers.set('/v1/items/itm_film', at(30_000));
  f.handlers.set('/v1/items/state:batch', () => {throw Object.assign(new Error('busy'), {status: 503});});
  await f.offline.open(); f.offline.adopt(viewer);
  f.offline.recordProgress({entryId: 'film', itemId: 'itm_film', playId: 'play', positionSeconds: 900, durationSeconds: 6000, state: 'paused', ended: false}); await settle();
  f.offline.connect(f.api, f.service, viewer); await settle();
  assert.equal(place(f), 900);
  assert.equal(reads(f, 'itm_film'), 0);
});

test('opening a film asks for a newer place, and a server that does not answer holds it up only briefly', async t => {
  const f = await offlineFixture({state: kept({itm_film: 60})}); t.after(() => f.offline.dispose());
  film(f, 'film', 'itm_film'); f.handlers.set('/v1/items/itm_film', at(60_000));
  await f.offline.open(); f.offline.connect(f.api, f.service, viewer); await settle();
  f.handlers.set('/v1/items/itm_film', at(2_000_000));
  assert.equal((await f.offline.localMedia(entry(f, 'film'))).startSeconds, 2000);
  const held = deferred(); f.handlers.set('/v1/items/itm_film', () => held.promise);
  const from = Date.now(), media = await f.offline.localMedia(entry(f, 'film'));
  assert.equal(media.startSeconds, 2000); assert.ok(Date.now() - from < 5000, 'the film opens without the answer');
  held.resolve(at(5_000_000)()); await settle();
  assert.equal(place(f), 2000, 'an answer that came too late does not move a film already open');
});

test('removing one copy keeps the place while another copy of the film is still here', async t => {
  const f = await offlineFixture({state: kept({itm_film: 300})}); t.after(() => f.offline.dispose());
  film(f, 'large', 'itm_film'); film(f, 'small', 'itm_film', {quality: 'small'});
  await f.offline.open(); f.offline.adopt(viewer);
  await f.offline.remove(entry(f, 'large'));
  assert.equal(place(f), 300);
  await f.offline.remove(entry(f, 'small'));
  assert.equal(place(f), undefined);
});

test('arriving bytes move the numbers without reading the metadata again', async t => {
  const f = await offlineFixture(); t.after(() => f.offline.dispose());
  const raw = f.seed('film', 'itm_film', {state: 'downloading', bytes: 1000, bytesDone: 0, meta: {downloadId: 'dl_film', owner, title, kind: 'movie', bundle: 4}});
  await f.offline.open(); f.offline.adopt(viewer); await settle();
  const other = f.offline.getSnapshot().entries[0]!;
  const parse = JSON.parse; let parsed = 0;
  JSON.parse = ((text: string, ...rest: []) => {if (text === raw.meta) parsed++; return parse(text, ...rest);}) as typeof JSON.parse;
  try {
    for (const bytesDone of [100, 200, 300]) {f.emit({...raw, bytesDone}); await settle();}
    const now = f.offline.getSnapshot().entries[0]!;
    assert.equal(now.bytesDone, 300); assert.equal(parsed, 0); assert.deepEqual({...now, bytesDone: 0}, {...other, bytesDone: 0});
    f.emit({...raw, state: 'ready', bytesDone: 1000, sha256: digest}); await settle();
    assert.ok(parsed > 0, 'any other change is read whole');
  } finally {JSON.parse = parse;}
  assert.equal(f.offline.getSnapshot().entries[0]!.state, 'ready', 'the end of the transfer is taken in full');
});

test('a pass with several titles checks in with the server once', async t => {
  const f = await offlineFixture(); t.after(() => f.offline.dispose());
  await f.offline.open(); f.offline.connect(f.api, f.service, viewer); await settle();
  const copies = ['one', 'two', 'three'].map(id => preparation(id, 'itm_' + id));
  f.snapshot.items = copies;
  const before = f.calls.filter(call => call.path === '/v1/downloads/sync').length;
  await f.offline.want(copies); await f.offline.collect(); await settle();
  assert.equal(f.started.length, 3);
  assert.ok(f.calls.filter(call => call.path === '/v1/downloads/sync').length - before <= 2, 'one per pass, not one per title');
});

test('one play the server cannot take now does not hold back the plays after it', async t => {
  const f = await offlineFixture(); t.after(() => f.offline.dispose());
  for (const id of ['one', 'two', 'three']) film(f, id, 'itm_' + id);
  await f.offline.open(); f.offline.adopt(viewer);
  for (const id of ['one', 'two', 'three']) f.offline.recordProgress({entryId: id, itemId: 'itm_' + id, playId: 'play_' + id, positionSeconds: 100, durationSeconds: 6000, state: 'paused', ended: false});
  await settle();
  const sent: string[] = [];
  f.handlers.set('/v1/items/state:batch', body => {
    const play = JSON.stringify(body).match(/play_(one|two|three)/)![1]!; sent.push(play);
    if (play === 'one') throw Object.assign(new Error('database busy'), {status: 500});
    return {items: [], plays: [{itemId: 'itm_' + play, playId: 'play_' + play, finished: false}]};
  });
  f.offline.connect(f.api, f.service, viewer); await settle();
  assert.deepEqual([...new Set(sent)].sort(), ['one', 'three', 'two']);
  const left = Object.values(JSON.parse(f.disk.state).plays[owner] as Record<string, {itemId: string}>);
  assert.deepEqual(left.map(play => play.itemId), ['itm_one'], 'what was taken is not sent again after a restart');
});
