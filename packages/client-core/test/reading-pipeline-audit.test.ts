import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createReadingHost, connectReadingHost, type ReadingHostSession} from '../src/reading-host.ts';
import {parsePreferenceSnapshot} from '../src/preferences.ts';
import {readingPlacePosition, readingResumeChapter, readingResumePage, type ReadingManifest} from '../src/reading.ts';

const preferences = parsePreferenceSnapshot(JSON.parse(readFileSync(new URL('fixtures/preferences.json', import.meta.url), 'utf8')).response.data);

test('reading-host fast base64 handles edge lengths, AVIF pages, and page indices up to 19999', async () => {
  const life = new AbortController();
  const payload = Uint8Array.from({length: 100_001}, (_, i) => (i * 37) & 255);
  const pageNames = Array.from({length: 5000}, (_, i) => `page-${i}.avif`);
  const manifest: ReadingManifest = Object.freeze({
    sessionId: 'session', sourceId: 'asset', itemId: 'item', revision: 'a'.repeat(64),
    size: payload.length, format: 'cbz', metadata: {title: 'Long Manga'}, pageNames,
  });
  let input: ((message: string) => void) | undefined;
  const facade: ReadingHostSession = {
    manifest, signal: life.signal,
    async headPDF() {},
    async readRange() {return new Uint8Array();},
    async readAsset() {return new Uint8Array();},
    async page(index) {return {index, name: `page-${index}.avif`, mime: 'image/avif', bytes: payload.slice()};},
    async progress() {return {progress: null};},
    async saveProgress() {return {progress: null, saved: false};},
  };
  const host = createReadingHost({
    session: facade, channel: 'captured_unique_channel', preferences: () => preferences,
    initialProgress: {progress: null}, current: () => true,
    send(message) {input?.(message);}, onBack() {}, onSettings() {},
  });
  const connection = connectReadingHost({
    send: host.receive,
    subscribe(listener) {input = listener; return () => {input = undefined;};},
  });
  const guest = await connection.ready;
  // Index 4500 exceeds the old 4095 cap and is now admitted up to 19999.
  const page = await guest.session.page(4500, {width: 800});
  assert.equal(page.index, 4500);
  assert.equal(page.mime, 'image/avif');
  assert.deepEqual(page.bytes, payload);
  // Out-of-bounds >= 20000 is still refused.
  await assert.rejects(guest.session.page(20000, {width: 800}), /invalid_page/);
  guest.dispose();
  host.dispose();
});

test('readingPlacePosition stores human EPUB chapter title and readingResumeChapter reads it cleanly', () => {
  const manifest = {
    sessionId: 's', itemId: 'i', sourceId: 'src', revision: 'f'.repeat(64), format: 'epub', size: 1000,
    metadata: {},
    contents: [{title: 'Chapter 3: The Lighthouse', section: 'OEBPS/ch3.xhtml', depth: 0}],
  } as unknown as ReadingManifest;

  const raw = readingPlacePosition({format: 'epub', cfi: 'epubcfi(/6/6!/4/2)', section: 'OEBPS/ch3.xhtml', progression: 0.35}, manifest);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.chapter, 'Chapter 3: The Lighthouse');

  assert.equal(readingResumeChapter({stale: false, location: {format: 'epub', chapter: 'Chapter 3: The Lighthouse'}}), 'Chapter 3: The Lighthouse');
  assert.equal(readingResumeChapter({stale: true, location: {format: 'epub', chapter: 'Chapter 3: The Lighthouse'}}), undefined);
  assert.equal(readingResumeChapter({stale: false, location: {format: 'pdf', chapter: 'Ignored'}}), undefined);
  assert.equal(readingResumePage({stale: false, location: {format: 'pdf', pageIndex: 11}}), 12);
});

test('a place marks its book read when the reader says it is the end, whatever its percentage', () => {
  const book = (format: string, pages = 0) => ({itemId: 'i1', sourceId: 'v1', revision: '0123456789abcdef', format, size: 1000, sessionId: 's1',
    metadata: {title: 'Test'}, contents: [], ...(pages ? {pageNames: Array.from({length: pages}, (_, i) => `${i}.jpg`)} : {})} as unknown as ReadingManifest);
  const epub = {format: 'epub', cfi: 'epubcfi(/6/2!/4)'}, ends = (location: Parameters<typeof readingPlacePosition>[0], manifest: ReadingManifest) => (JSON.parse(readingPlacePosition(location, manifest)) as {atEnd?: boolean}).atEnd;
  assert.equal(ends({...epub, progression: 299 / 300, atEnd: true}, book('epub')), true, 'the last of 300 screens');
  assert.equal(ends({...epub, progression: 0.9995, atEnd: false}, book('epub')), undefined, 'one more screen follows');
  assert.equal(ends({format: 'cbz', pageIndex: 198, progression: 198 / 199, atEnd: true}, book('cbz', 200)), true, 'the last spread starts one page early');
  assert.equal(ends({format: 'cbz', pageIndex: 0, progression: 0, atEnd: true}, book('cbz', 2)), true, 'two pages, one spread');
  assert.equal(ends({format: 'pdf', pageIndex: 0, progression: 0, atEnd: true}, book('pdf')), true, 'a single page');
  // A place from something that does not say is judged as before.
  assert.equal(ends({format: 'cbz', pageIndex: 199, progression: 1}, book('cbz', 200)), true);
  assert.equal(ends({format: 'pdf', pageIndex: 0, progression: 0}, book('pdf')), undefined);
});
