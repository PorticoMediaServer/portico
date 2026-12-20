import test from 'node:test';
import assert from 'node:assert/strict';
import {formatMessage} from '../../i18n/src/messageformat.ts';
import {shared} from '../../i18n/src/catalog/en-US/next/shared.ts';
import {searchMessages} from '../../i18n/src/catalog/en-US/next/search.ts';
import type {Item} from '../../contracts/src/next/api.ts';
import {
  contentEntrySubject,
  refineSubject,
  subjectFromDetail,
  subjectFromEntry,
  subjectFromItem,
  subjectFromQueueEntry,
} from '../src/index.ts';
import {detailProjection} from '../src/detail.ts';
import {entryFromItem} from '../src/items.ts';
import type {ContentEntry} from '../src/library-content.ts';
import {playbackItem} from '../src/playback-v1/item.ts';
import {parseEntry} from '../src/playback-v1/types.ts';
import {playbackIdentity, type KitTranslate, type PlaybackSubject} from '../src/presentation/kit-model/index.ts';

const messages = {...shared, ...searchMessages};
const t: KitTranslate = (id, ...args) => formatMessage(messages[id], args[0]);
const env = {t, locale: 'en-US'};
const scope = {serverId: 'srv_1', viewerId: 'prof_1'};
const baseState = {watched: false, playCount: 0, favorite: false, inList: false, notInterested: false};

function assertMonotonicHydration(
  label: string,
  stages: readonly Readonly<{name: string; subject: PlaybackSubject}>[],
  expectedTitle: string,
  expectedSubtitle?: Readonly<{full?: readonly string[]; dock?: readonly string[]}>,
) {
  let current: PlaybackSubject | undefined;
  for (const stage of stages) {
    current = refineSubject(current, stage.subject);
    for (const context of ['full', 'dock'] as const) {
      const identity = playbackIdentity(current, context, env);
      assert.equal(identity.title, expectedTitle, `${label} [${stage.name}/${context}]: heading flipped from ${expectedTitle} to ${identity.title}`);
    }
  }
  assert.ok(current);
  if (expectedSubtitle?.full) {
    assert.deepEqual(
      playbackIdentity(current, 'full', env).subtitle.map(p => p.text),
      expectedSubtitle.full,
      `${label}: final full subtitle mismatch`,
    );
  }
  if (expectedSubtitle?.dock) {
    assert.deepEqual(
      playbackIdentity(current, 'dock', env).subtitle.map(p => p.text),
      expectedSubtitle.dock,
      `${label}: final dock subtitle mismatch`,
    );
  }
}

test('zero-pop-in monotonicity invariant across ContentEntry -> QueueEntry -> MediaItem -> Detail for every media family', () => {
  // 1. Movie
  const movieWire: Item = {
    id: 'itm_movie', kind: 'movie', title: 'Dune: Part Two', year: 2024, libraryId: 'lib_movies',
    durationMs: 9960_000, addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const movieEntry = entryFromItem(movieWire)!;
  const movieQueue = parseEntry({
    entryId: 'qe_m', position: 0, itemId: 'itm_movie', kind: 'movie', title: 'Dune: Part Two',
    available: true, durationMs: 9960_000, year: 2024, images: {},
  });
  assertMonotonicHydration('movie', [
    {name: 'ContentEntry', subject: subjectFromEntry(movieEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(movieQueue)},
    {name: 'MediaItem', subject: playbackItem(movieWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(movieWire, scope))},
  ], 'Dune: Part Two', {full: [], dock: []});

  // 2. Standard TV Episode
  const stdEpWire: Item = {
    id: 'itm_ep_std', kind: 'episode', title: 'Infected', libraryId: 'lib_tv',
    index: 2, parentIndex: 1, parentId: 'itm_s1', rootId: 'itm_show1', rootTitle: 'The Last of Us',
    parent: {id: 'itm_s1', title: 'Season 1', kind: 'season'}, root: {id: 'itm_show1', title: 'The Last of Us', kind: 'show'},
    durationMs: 3180_000, addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const stdEpEntry = entryFromItem(stdEpWire)!;
  const stdEpQueue = parseEntry({
    entryId: 'qe_ep1', position: 0, itemId: 'itm_ep_std', kind: 'episode', title: 'Infected',
    available: true, index: 2, parentIndex: 1, parentId: 'itm_s1', rootId: 'itm_show1', rootTitle: 'The Last of Us', images: {},
  });
  assert.equal(stdEpQueue.showTitle, 'The Last of Us');
  assertMonotonicHydration('standard episode', [
    {name: 'ContentEntry', subject: subjectFromEntry(stdEpEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(stdEpQueue)},
    {name: 'MediaItem', subject: playbackItem(stdEpWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(stdEpWire, scope))},
  ], 'The Last of Us', {full: ['S1 E2', 'Infected'], dock: ['S1 E2', 'Infected']});

  // 3. Anime absolute-numbered episode (show workspace seed has absoluteNumber; later queue/detail may carry seasonal indices)
  const animeSeed: ContentEntry = {
    id: 'itm_anime', kind: 'episode', title: 'Slash the Nightmare', libraryId: 'lib_anime',
    show: {id: 'itm_op', name: 'One Piece'}, seasonNumber: 20, episodeNumber: 152, absoluteNumber: 1043,
  };
  const animeQueue = parseEntry({
    entryId: 'qe_an', position: 0, itemId: 'itm_anime', kind: 'episode', title: 'Slash the Nightmare',
    available: true, index: 152, parentIndex: 20, parentId: 'itm_s20', rootId: 'itm_op', rootTitle: 'One Piece', images: {},
  });
  const animeWire: Item = {
    id: 'itm_anime', kind: 'episode', title: 'Slash the Nightmare', libraryId: 'lib_anime',
    index: 152, parentIndex: 20, rootId: 'itm_op', rootTitle: 'One Piece',
    root: {id: 'itm_op', title: 'One Piece', kind: 'show'},
    addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  assertMonotonicHydration('anime absolute episode', [
    {name: 'ContentEntry', subject: subjectFromEntry(animeSeed)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(animeQueue)},
    {name: 'MediaItem', subject: playbackItem(animeWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(animeWire, scope))},
  ], 'One Piece', {full: ['Episode 1043', 'Slash the Nightmare'], dock: ['Episode 1043', 'Slash the Nightmare']});

  // Direct detailProjection with absolute numbering on wire Item also preserves absolute mode
  const absoluteWire: Item = {
    id: 'itm_abs_direct', kind: 'episode', title: 'Arrival', libraryId: 'lib_anime',
    index: 37, rootId: 'itm_op', rootTitle: 'One Piece',
    root: {id: 'itm_op', title: 'One Piece', kind: 'show'},
    episodeDisplay: {grouping: 'ranges', numbering: 'absolute', order: 'oldest'},
    addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const absDetail = detailProjection(absoluteWire, scope);
  assert.equal(absDetail.item.episode?.numbering, 'absolute');
  assert.deepEqual(
    playbackIdentity(subjectFromDetail(absDetail), 'full', env).subtitle.map(p => p.text),
    ['Episode 37', 'Arrival'],
  );

  // 4. Date-based episode
  const datedWire: Item = {
    id: 'itm_dated', kind: 'episode', title: 'November Broadcast', libraryId: 'lib_tv',
    dateBased: true, releaseDate: '2026-11-22', index: 326, parentIndex: 2026,
    rootId: 'itm_daily', rootTitle: 'The Daily Hour', root: {id: 'itm_daily', title: 'The Daily Hour', kind: 'show'},
    addedAt: '2026-11-22T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const datedEntry = entryFromItem(datedWire)!;
  const datedQueue = parseEntry({
    entryId: 'qe_dated', position: 0, itemId: 'itm_dated', kind: 'episode', title: 'November Broadcast',
    available: true, index: 326, parentIndex: 2026, rootId: 'itm_daily', rootTitle: 'The Daily Hour',
    dateBased: true, releaseDate: '2026-11-22', images: {},
  });
  assert.equal(datedQueue.dateBased, true);
  assert.equal(datedQueue.releaseDate, '2026-11-22');
  assertMonotonicHydration('date-based episode', [
    {name: 'ContentEntry', subject: subjectFromEntry(datedEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(datedQueue)},
    {name: 'MediaItem', subject: playbackItem(datedWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(datedWire, scope))},
  ], 'The Daily Hour', {full: ['Nov 22, 2026', 'November Broadcast'], dock: ['Nov 22, 2026', 'November Broadcast']});

  // 5. Special episode (season 0)
  const specialWire: Item = {
    id: 'itm_spec', kind: 'episode', title: 'Christmas Special', libraryId: 'lib_tv',
    index: 1, parentIndex: 0, rootId: 'itm_dr', rootTitle: 'Doctor Who',
    root: {id: 'itm_dr', title: 'Doctor Who', kind: 'show'},
    addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const specialEntry = entryFromItem(specialWire)!;
  const specialQueue = parseEntry({
    entryId: 'qe_sp', position: 0, itemId: 'itm_spec', kind: 'episode', title: 'Christmas Special',
    available: true, index: 1, parentIndex: 0, rootId: 'itm_dr', rootTitle: 'Doctor Who', images: {},
  });
  assertMonotonicHydration('special episode', [
    {name: 'ContentEntry', subject: subjectFromEntry(specialEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(specialQueue)},
    {name: 'MediaItem', subject: playbackItem(specialWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(specialWire, scope))},
  ], 'Doctor Who', {full: ['Special', 'Christmas Special'], dock: ['Special', 'Christmas Special']});

  // 6. Album track / song
  const trackWire: Item = {
    id: 'itm_track', kind: 'track', title: 'DNA.', libraryId: 'lib_music',
    index: 2, parentIndex: 1, parent: {id: 'itm_alb', title: 'DAMN.', kind: 'album'},
    root: {id: 'itm_art', title: 'Kendrick Lamar', kind: 'artist'},
    durationMs: 185_000, addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState, available: true,
  };
  const trackEntry: ContentEntry = {
    ...entryFromItem(trackWire)!,
    artist: {id: 'itm_art', name: 'Kendrick Lamar'},
    album: {id: 'itm_alb', name: 'DAMN.'},
  };
  const trackQueue = parseEntry({
    entryId: 'qe_tr', position: 0, itemId: 'itm_track', kind: 'track', title: 'DNA.',
    available: true, index: 2, parentIndex: 1, parentId: 'itm_alb', parentTitle: 'DAMN.',
    rootId: 'itm_art', rootTitle: 'Kendrick Lamar', images: {},
  });
  assertMonotonicHydration('album track', [
    {name: 'ContentEntry', subject: subjectFromEntry(trackEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(trackQueue)},
    {name: 'MediaItem', subject: playbackItem(trackWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(trackWire, scope))},
  ], 'DNA.', {full: ['Kendrick Lamar', 'DAMN.'], dock: ['Kendrick Lamar']});

  // 7. Audiobook / chapter
  const bookWire: Item = {
    id: 'itm_book', kind: 'audiobook', title: 'The Martian', libraryId: 'lib_books',
    author: 'Andy Weir',
    chapter: {number: 6, title: 'Chapter 6', startMs: 0, endMs: 1200_000},
    credits: [
      {personId: 'p1', name: 'Andy Weir', role: 'author'},
      {personId: 'p2', name: 'R.C. Bray', role: 'narrator'},
    ],
    durationMs: 36_000_000, addedAt: '2026-01-01T00:00:00Z', images: {},
    state: {...baseState, positionMs: 600_000}, available: true,
  };
  const bookEntry = entryFromItem(bookWire)!;
  const bookQueue = parseEntry({
    entryId: 'qe_bk', position: 0, itemId: 'itm_book', kind: 'audiobook', title: 'The Martian',
    available: true, author: 'Andy Weir', durationMs: 36_000_000, images: {},
  });
  assert.equal(bookQueue.author, 'Andy Weir');
  assertMonotonicHydration('audiobook', [
    {name: 'ContentEntry', subject: subjectFromEntry(bookEntry)},
    {name: 'QueueEntry', subject: subjectFromQueueEntry(bookQueue)},
    {name: 'MediaItem', subject: playbackItem(bookWire).subject},
    {name: 'Detail', subject: subjectFromDetail(detailProjection(bookWire, scope))},
  ], 'The Martian', {full: ['Andy Weir', 'Read by R.C. Bray'], dock: ['Chapter 6', 'Andy Weir']});
});

test('entryFromItem maps show for seasons as well as episodes', () => {
  const listSeason = entryFromItem({
    id: 'itm_s1', kind: 'season', title: 'Season 1', libraryId: 'lib_tv', index: 1,
    rootId: 'itm_show', rootTitle: 'Severance',
    addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState,
  });
  assert.deepEqual(listSeason?.show, {id: 'itm_show', name: 'Severance'});
  assert.equal(contentEntrySubject(listSeason!).show?.title, 'Severance');

  const detailSeason = entryFromItem({
    id: 'itm_s2', kind: 'season', title: 'Season 2', libraryId: 'lib_tv', index: 2,
    parent: {id: 'itm_show', title: 'Severance', kind: 'show'},
    addedAt: '2026-01-01T00:00:00Z', images: {}, state: baseState,
  });
  assert.deepEqual(detailSeason?.show, {id: 'itm_show', name: 'Severance'});
});

test('refineSubject never bleeds identity across different items and preserves seed show when legacy queue lacks rootTitle', () => {
  const ep1 = subjectFromQueueEntry(parseEntry({
    entryId: 'qe1', position: 0, itemId: 'ep_1', kind: 'episode', title: 'Pilot',
    available: true, index: 1, parentIndex: 1, rootId: 'sh_1', rootTitle: 'Show A', images: {},
  }));
  const ep2 = subjectFromQueueEntry(parseEntry({
    entryId: 'qe2', position: 1, itemId: 'ep_2', kind: 'episode', title: 'Second',
    available: true, index: 2, parentIndex: 1, rootId: 'sh_2', rootTitle: 'Show B', images: {},
  }));
  const switched = refineSubject(ep1, ep2);
  assert.equal(switched.kind === 'video' ? switched.item.id : '', 'ep_2');
  assert.equal(playbackIdentity(switched, 'full', env).title, 'Show B');

  const legacyQueueNoRootTitle = subjectFromQueueEntry(parseEntry({
    entryId: 'qe1', position: 0, itemId: 'ep_1', kind: 'episode', title: 'Pilot',
    available: true, index: 1, parentIndex: 1, rootId: 'sh_1', images: {},
  }));
  const preserved = refineSubject(ep1, legacyQueueNoRootTitle);
  assert.equal(playbackIdentity(preserved, 'full', env).title, 'Show A');
});

test('subjectFromItem handles legacy ItemResponse shapes with episode, song, and bookFile metadata', () => {
  const legacyEp = subjectFromItem({
    id: 'ep_legacy', kind: 'episode', title: 'Legacy Episode',
    episode: {showId: 'sh_1', showTitle: 'Legacy Show', numbering: 'date', airDate: '2026-05-01'},
  });
  assert.equal(playbackIdentity(legacyEp, 'full', env).title, 'Legacy Show');
  assert.deepEqual(playbackIdentity(legacyEp, 'full', env).subtitle.map(p => p.text), ['May 1, 2026', 'Legacy Episode']);
});
