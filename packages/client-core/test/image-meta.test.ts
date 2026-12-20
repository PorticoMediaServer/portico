import assert from 'node:assert/strict';
import test from 'node:test';
import {
  imageMetaFromItem,
  isGeneratedArtwork,
  parseImageMeta,
  realArtworkUrl,
  realBackdropArt,
} from '../src/image-meta.ts';
import {entryFromItem} from '../src/items.ts';
import {validateContentEntry} from '../src/library-content.ts';
import {playbackItem} from '../src/playback-v1/item.ts';

test('parseImageMeta preserves generated: true and omits it for real artwork', () => {
  const parsed = parseImageMeta({
    poster: {width: 800, height: 1200, generated: true},
    backdrop: {width: 1920, height: 1080},
    logo: {width: 800, height: 220, generated: false},
  });
  assert.deepEqual(parsed, {
    poster: {width: 800, height: 1200, generated: true},
    backdrop: {width: 1920, height: 1080},
    logo: {width: 800, height: 220},
  });
});

test('imageMetaFromItem aliases generated thumb/cover/portrait onto still/poster and realBackdropArt skips placeholders', () => {
  // Movie with only server-generated poster placeholder: card shows posterUrl, backdrop stays undefined.
  const movie = entryFromItem({
    id: 'm-1',
    kind: 'movie',
    title: 'Timecode H264 1080p',
    libraryId: 'lib-movies',
    addedAt: '2026-01-01T00:00:00Z',
    images: {poster: '/v1/images/fb-movie'},
    imageMeta: {poster: {width: 800, height: 1200, generated: true}},
    state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
  });
  assert.ok(movie);
  assert.equal(movie.posterUrl, '/v1/images/fb-movie');
  assert.equal(isGeneratedArtwork(movie, 'poster'), true);
  assert.equal(realArtworkUrl(movie, 'poster'), undefined);
  assert.equal(realBackdropArt(movie), undefined);

  // Validated copy retains generated flag.
  const validated = validateContentEntry(movie);
  assert.equal(isGeneratedArtwork(validated, 'poster'), true);
  assert.equal(realBackdropArt(validated), undefined);

  // Episode with only server-generated thumb placeholder: stillUrl & posterUrl are both flagged generated.
  const episode = entryFromItem({
    id: 'ep-1',
    kind: 'episode',
    title: 'Pilot',
    libraryId: 'lib-tv',
    addedAt: '2026-01-01T00:00:00Z',
    images: {thumb: '/v1/images/fb-ep'},
    imageMeta: {thumb: {width: 1280, height: 720, generated: true}},
    state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
  });
  assert.ok(episode);
  assert.equal(episode.stillUrl, '/v1/images/fb-ep');
  assert.equal(episode.posterUrl, '/v1/images/fb-ep');
  assert.equal(isGeneratedArtwork(episode, 'still'), true);
  assert.equal(isGeneratedArtwork(episode, 'poster'), true);
  assert.equal(realBackdropArt(episode), undefined);

  // Audiobook with generated cover placeholder.
  const book = entryFromItem({
    id: 'bk-1',
    kind: 'audiobook',
    title: 'Morning Tide',
    libraryId: 'lib-books',
    addedAt: '2026-01-01T00:00:00Z',
    images: {cover: '/v1/images/fb-book'},
    imageMeta: {cover: {width: 960, height: 960, generated: true}},
    state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
  });
  assert.ok(book);
  assert.equal(book.posterUrl, '/v1/images/fb-book');
  assert.equal(isGeneratedArtwork(book, 'poster'), true);
  assert.equal(realBackdropArt(book), undefined);

  // Real backdrop wins even if poster is generated; real poster works when not generated or when imageMeta is absent.
  const hybrid = {
    backdropUrl: '/v1/images/real-bd',
    posterUrl: '/v1/images/fb-movie',
    imageMeta: imageMetaFromItem(
      {backdrop: {width: 1920, height: 1080}, poster: {width: 800, height: 1200, generated: true}},
      'movie',
      {backdrop: '/v1/images/real-bd', poster: '/v1/images/fb-movie'},
    ),
  };
  assert.equal(realBackdropArt(hybrid), '/v1/images/real-bd');

  const realPosterOnly = {
    posterUrl: '/v1/images/real-poster',
    imageMeta: {poster: {width: 1000, height: 1500}},
  };
  assert.equal(realBackdropArt(realPosterOnly), '/v1/images/real-poster');
  assert.equal(realBackdropArt({posterUrl: '/v1/images/legacy-poster'}), '/v1/images/legacy-poster');
});

test('playbackItem threads imageMeta.generated so starting player skips generated placeholder backdrops', () => {
  const item = playbackItem({
    id: 'm-2',
    kind: 'movie',
    title: 'No Art Film',
    libraryId: 'lib-movies',
    addedAt: '2026-01-01T00:00:00Z',
    images: {poster: '/v1/images/fb-movie'},
    imageMeta: {poster: {width: 800, height: 1200, generated: true}},
    state: {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false},
  });
  assert.equal(item.posterUrl, '/v1/images/fb-movie');
  assert.equal(isGeneratedArtwork(item, 'poster'), true);
  assert.equal(realBackdropArt(item, {includeStill: false}), undefined);
});
