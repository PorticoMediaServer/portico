import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {defaultI18n} from '../../i18n/src/index.ts';
import {entryFromItem} from '../src/items.ts';
import {parseMediaItem} from '../src/media-item.ts';
import {detailProjection} from '../src/detail.ts';
import {homeSpotlightModels} from '../src/presentation/home-spotlight.ts';
import {curateCardModel, curateHeroFacts, formatInlineIsoDates, formatIsoDate} from '../src/presentation/curated-metadata.ts';
import type {Item} from '../../contracts/src/next/api.ts';

const env = {t: defaultI18n.t, locale: 'en-US'};

describe('curated metadata and clearlogo wiring', () => {
  it('formats valid ISO dates and leaves non-dates untouched', () => {
    assert.equal(formatIsoDate('1912-04-17', 'en-US'), 'Apr 17, 1912');
    assert.equal(formatIsoDate('1846-08-27', 'en-US'), 'Aug 27, 1846');
    assert.equal(formatIsoDate('1912-04', 'en-US'), 'Apr 1912');
    assert.equal(formatIsoDate('2026-02-30', 'en-US'), undefined);
    assert.equal(formatInlineIsoDates('2001: A Space Odyssey', 'en-US'), '2001: A Space Odyssey');
    assert.equal(formatInlineIsoDates('Issue 1912-04-17 special', 'en-US'), 'Issue Apr 17, 1912 special');
  });

  it('curates periodical card titles with trailing ISO dates into clean subtitles', () => {
    const model = curateCardModel(
      {id: 'paper-1', title: 'The New York Times 1912-04-17', caption: [], detail: []},
      {kind: 'ebook', publicationType: 'newspaper', releaseDate: '1912-04-17'},
      'en-US',
    );
    assert.equal(model.title, 'The New York Times');
    assert.deepEqual(model.caption.map(p => p.text), ['Apr 17, 1912']);
  });

  it('caps hero genres to 2 with a duration/season tail and 3 without', () => {
    const withTail = curateHeroFacts({
      id: 'show-1', kind: 'show', title: 'Naruto: Shippuden', year: 2007, seasonCount: 1,
      genres: ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Supernatural'],
    }, env);
    assert.deepEqual(withTail.map(p => p.text), ['2007', 'Action', 'Adventure', '1 season']);

    const withoutTail = curateHeroFacts({
      id: 'movie-1', kind: 'movie', title: 'Example', year: 2024,
      genres: ['Drama', 'Sci-Fi', 'Thriller', 'Mystery'],
    }, env);
    assert.deepEqual(withoutTail.map(p => p.text), ['2024', 'Drama', 'Sci-Fi', 'Thriller']);
  });

  it('threads images.logo through entryFromItem, parseMediaItem, detailProjection, and homeSpotlightModels', () => {
    const wire = {
      id: 'm1', kind: 'movie', title: 'Heat', libraryId: 'movies', addedAt: '2026-01-01T00:00:00Z', available: true,
      images: {poster: '/v1/images/p1', backdrop: '/v1/images/b1', logo: '/v1/images/l1'},
      state: {watched: false, positionMs: 0, playCount: 0, favorite: false, inList: false, notInterested: false, rating: null},
    } as unknown as Item;

    const entry = entryFromItem(wire);
    assert.equal(entry?.logoUrl, '/v1/images/l1');

    const media = parseMediaItem(wire);
    assert.equal(media.logoUrl, '/v1/images/l1');

    const detail = detailProjection(wire, {serverId: 's1', viewerId: 'v1'});
    assert.equal(detail.item.logoUrl, '/v1/images/l1');

    const spotlights = homeSpotlightModels({
      spotlight: [{entry: entry!, reason: {kind: 'recent', text: {code: 'home.row.recentlyAdded', fallback: 'Recently added'}}}],
    });
    assert.equal(spotlights[0]?.artwork.logoUrl, '/v1/images/l1');
  });
});
