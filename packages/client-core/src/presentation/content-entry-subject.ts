import type {Credit, Item} from '../../../contracts/src/next/api.ts';
import type {DetailItem, DetailProjection} from '../detail.ts';
import type {ContentEntry} from '../library-content.ts';
import type {CardSubject, EpisodeNumbering, PlaybackSubject} from './kit-model/facts.ts';

/** Maps any wire or client item kind to its canonical playback family. */
export function playbackKindOf(kind: string | undefined): 'video' | 'music' | 'audiobook' {
  if (kind === 'song' || kind === 'track') return 'music';
  if (kind === 'audiobook_file' || kind === 'audiobook' || kind === 'book' || kind === 'chapter') return 'audiobook';
  return 'video';
}

function cardKindOf(kind: string): CardSubject['kind'] {
  switch (kind) {
    case 'track':
    case 'song':
      return 'song';
    case 'audiobook':
    case 'audiobook_file':
      return 'audiobook_file';
    case 'book':
    case 'chapter':
    case 'episode':
    case 'season':
    case 'show':
    case 'extra':
    case 'album':
    case 'artist':
    case 'disc':
    case 'radio':
    case 'ebook':
    case 'comic':
    case 'author':
    case 'book_series':
    case 'collection':
    case 'category':
    case 'playlist':
    case 'movie':
      return kind;
    default:
      return 'movie';
  }
}

/** Fields stay semantic. In particular, the old joined subtitle is never parsed. */
export function contentEntrySubject(entry: ContentEntry): CardSubject {
  if (entry.kind === 'radio') return {id: entry.id, kind: 'radio', title: entry.displayTitle ?? entry.title};
  const episode = entry.kind !== 'episode' ? undefined : entry.dateBased === true
    ? {mode: 'date' as const, day: entry.airDate}
    : entry.absoluteNumber !== undefined
    ? {mode: 'absolute' as const, number: entry.absoluteNumber}
    : entry.airDate && entry.episodeNumber === undefined ? {mode: 'date' as const, day: entry.airDate}
    : entry.special === true || entry.seasonNumber === 0 ? {mode: 'special' as const}
    : {mode: 'seasonal' as const, season: entry.seasonNumber, episode: entry.episodeNumber};
  return {id: entry.id, kind: entry.kind, title: entry.displayTitle ?? entry.title,
    seasonNumber: entry.seasonNumber, year: entry.year, contentRating: entry.contentRating, durationSeconds: entry.duration,
    positionSeconds: entry.progressSeconds, genres: entry.genres, seasonCount: entry.seasonCount, ...(entry.libraryKind ? {libraryKind: entry.libraryKind} : {}),
    artist: entry.artist?.name, album: entry.album?.name, author: entry.author,
    show: entry.show ? {id: entry.show.id, title: entry.show.name} : undefined, episode,
    // W2-A6: a book's current chapter counts across the whole book, never within one part.
    ...(entry.bookProgress?.chapter ? {chapterNumber: entry.bookProgress.chapter.number} : {})};
}

/** Canonical playback subject from a browse/home/detail `ContentEntry` seed. */
export function subjectFromEntry(entry: ContentEntry): PlaybackSubject {
  const base = contentEntrySubject(entry);
  const narrator = entry.narrators?.map(name => name.trim()).filter(Boolean).join(', ');
  const item: CardSubject = Object.freeze({
    id: base.id,
    kind: base.kind,
    title: base.title,
    ...(base.year !== undefined ? {year: base.year} : {}),
    ...(base.durationSeconds !== undefined ? {durationSeconds: base.durationSeconds} : {}),
    ...(base.seasonNumber !== undefined ? {seasonNumber: base.seasonNumber} : {}),
    ...(base.artist ? {artist: base.artist} : {}),
    ...(base.album ? {album: base.album} : {}),
    ...(base.author ? {author: base.author} : {}),
    ...(narrator ? {narrator} : {}),
    ...(base.chapterNumber !== undefined ? {chapterNumber: base.chapterNumber} : {}),
    ...(base.show ? {show: base.show} : {}),
    ...(base.episode ? {episode: base.episode} : {}),
  });
  return Object.freeze({kind: playbackKindOf(entry.kind), item});
}

export type QueueEntrySubjectInput = Readonly<{
  itemId: string;
  kind: string;
  title: string;
  durationMs?: number;
  year?: number;
  album?: string;
  artist?: string;
  author?: string;
  showId?: string;
  showTitle?: string;
  rootId?: string;
  rootTitle?: string;
  dateBased?: boolean;
  releaseDate?: string;
  episode?: Readonly<{seasonNumber?: number; number?: number}>;
}>;

/** Canonical playback subject from a queue entry (both parsed `QueueEntry` and `QueuePlaybackView` rows). */
export function subjectFromQueueEntry(entry: QueueEntrySubjectInput): PlaybackSubject {
  const kind = cardKindOf(entry.kind);
  const showTitle = entry.showTitle || entry.rootTitle || undefined;
  const showId = entry.showId || entry.rootId || undefined;
  const episode: EpisodeNumbering | undefined = kind !== 'episode' ? undefined
    : entry.dateBased === true ? Object.freeze({mode: 'date' as const, ...(entry.releaseDate ? {day: entry.releaseDate} : {})})
    : entry.episode ? (entry.episode.seasonNumber === 0
      ? Object.freeze({mode: 'special' as const})
      : Object.freeze({mode: 'seasonal' as const, ...(entry.episode.seasonNumber !== undefined ? {season: entry.episode.seasonNumber} : {}), ...(entry.episode.number !== undefined ? {episode: entry.episode.number} : {})}))
    : entry.releaseDate ? Object.freeze({mode: 'date' as const, day: entry.releaseDate})
    : undefined;
  const card: CardSubject = Object.freeze({
    id: entry.itemId,
    kind,
    title: entry.title,
    ...(entry.year !== undefined ? {year: entry.year} : {}),
    ...(entry.durationMs !== undefined ? {durationSeconds: entry.durationMs / 1000} : {}),
    ...(entry.artist ? {artist: entry.artist} : {}),
    ...(entry.album ? {album: entry.album} : {}),
    ...(entry.author ? {author: entry.author} : {}),
    ...((kind === 'episode' || kind === 'season') && showTitle ? {show: Object.freeze({...(showId ? {id: showId} : {}), title: showTitle})} : {}),
    ...(episode ? {episode} : {}),
  });
  return Object.freeze({kind: playbackKindOf(entry.kind), item: card});
}

type LegacyEpisodeShape = Readonly<{
  showId?: string;
  showTitle?: string;
  airDate?: string;
  seasonNumber?: number | null;
  numbering?: string;
  number?: number;
}>;

export type ItemSubjectInput = Readonly<{
  id: string;
  kind: string;
  title: string;
  year?: number;
  duration?: number;
  durationMs?: number;
  releaseDate?: string;
  dateBased?: boolean;
  index?: number;
  parentIndex?: number;
  parentId?: string;
  rootId?: string;
  rootTitle?: string;
  parent?: Readonly<{id: string; title: string}>;
  root?: Readonly<{id: string; title: string}>;
  author?: string;
  credits?: readonly Pick<Credit, 'role' | 'name'>[];
  chapter?: Readonly<{number: number}>;
  episodeDisplay?: Readonly<{numbering?: string}>;
  episode?: LegacyEpisodeShape;
  song?: Readonly<{artist?: string; albumTitle?: string}>;
  bookFile?: Readonly<{localMetadata?: Readonly<{authors?: readonly string[]; narrators?: readonly string[]}>}>;
}>;

function creditedNames(credits: readonly Readonly<{role?: string; department?: string; name?: string}>[] | undefined, role: string): string | undefined {
  const joined = (credits ?? [])
    .filter(credit => (credit.role === role || credit.department === role) && typeof credit.name === 'string' && credit.name.trim())
    .map(credit => credit.name!.trim())
    .join(', ');
  return joined || undefined;
}

function episodeFromLegacy(ep: LegacyEpisodeShape): EpisodeNumbering | undefined {
  if (ep.numbering === 'date') return Object.freeze({mode: 'date' as const, ...(ep.airDate ? {day: ep.airDate} : {})});
  if (ep.numbering === 'absolute') return Object.freeze({mode: 'absolute' as const, ...(ep.number !== undefined ? {number: ep.number} : {})});
  if (ep.numbering === 'special' || ep.seasonNumber === 0) return Object.freeze({mode: 'special' as const});
  if (ep.airDate && ep.number === undefined) return Object.freeze({mode: 'date' as const, day: ep.airDate});
  if (ep.number !== undefined || ep.seasonNumber != null) {
    return Object.freeze({mode: 'seasonal' as const, ...(ep.seasonNumber != null ? {season: ep.seasonNumber} : {}), ...(ep.number !== undefined ? {episode: ep.number} : {})});
  }
  return undefined;
}

/** Canonical playback subject from a wire `Item`, legacy `ItemResponse`, or `DetailItem`. */
export function subjectFromItem(item: ItemSubjectInput | Item | DetailItem): PlaybackSubject {
  const raw = item as ItemSubjectInput;
  const kind = cardKindOf(raw.kind);
  const isEpisode = kind === 'episode';
  const isSeason = kind === 'season';
  const isSong = kind === 'song';
  const isBook = kind === 'audiobook_file' || kind === 'book' || kind === 'chapter';

  let show: Readonly<{id?: string; title: string}> | undefined;
  let episode: EpisodeNumbering | undefined;
  if (raw.episode) {
    if (raw.episode.showTitle) show = Object.freeze({...(raw.episode.showId ? {id: raw.episode.showId} : {}), title: raw.episode.showTitle});
    episode = episodeFromLegacy(raw.episode);
  } else if (isEpisode) {
    if (raw.root?.title) show = Object.freeze({id: raw.root.id, title: raw.root.title});
    else if (raw.rootTitle) show = Object.freeze({...(raw.rootId ? {id: raw.rootId} : {}), title: raw.rootTitle});
    if (raw.dateBased === true) {
      episode = Object.freeze({mode: 'date' as const, ...(raw.releaseDate ? {day: raw.releaseDate} : {})});
    } else if (raw.episodeDisplay?.numbering === 'absolute' || (raw.parentIndex === undefined && raw.index !== undefined)) {
      episode = Object.freeze({mode: 'absolute' as const, ...(raw.index !== undefined ? {number: raw.index} : {})});
    } else if (raw.releaseDate && raw.index === undefined) {
      episode = Object.freeze({mode: 'date' as const, day: raw.releaseDate});
    } else if (raw.parentIndex === 0) {
      episode = Object.freeze({mode: 'special' as const});
    } else if (raw.index !== undefined) {
      episode = Object.freeze({mode: 'seasonal' as const, ...(raw.parentIndex !== undefined ? {season: raw.parentIndex} : {}), episode: raw.index});
    }
  } else if (isSeason) {
    if (raw.root?.title) show = Object.freeze({id: raw.root.id, title: raw.root.title});
    else if (raw.rootTitle) show = Object.freeze({...(raw.rootId ? {id: raw.rootId} : {}), title: raw.rootTitle});
    else if (raw.parent?.title) show = Object.freeze({id: raw.parent.id, title: raw.parent.title});
  }

  const artist = isSong ? (raw.song?.artist || raw.root?.title || raw.rootTitle || undefined) : undefined;
  const album = isSong ? (raw.song?.albumTitle || raw.parent?.title || undefined) : undefined;
  const bookAuthors = raw.bookFile?.localMetadata?.authors?.map(name => name.trim()).filter(Boolean).join(', ');
  const bookNarrators = raw.bookFile?.localMetadata?.narrators?.map(name => name.trim()).filter(Boolean).join(', ');
  const author = isBook ? (bookAuthors || creditedNames(raw.credits, 'author') || raw.author || undefined) : undefined;
  const narrator = isBook ? (bookNarrators || creditedNames(raw.credits, 'narrator') || undefined) : undefined;
  const durationSeconds = raw.durationMs !== undefined ? Math.round(raw.durationMs / 1000) : raw.duration;

  const card: CardSubject = Object.freeze({
    id: raw.id,
    kind,
    title: raw.title,
    ...(raw.year ? {year: raw.year} : {}),
    ...(durationSeconds !== undefined ? {durationSeconds} : {}),
    ...(isSeason && raw.index !== undefined ? {seasonNumber: raw.index} : {}),
    ...(artist ? {artist} : {}),
    ...(album ? {album} : {}),
    ...(author ? {author} : {}),
    ...(narrator ? {narrator} : {}),
    ...(isBook && raw.chapter?.number !== undefined ? {chapterNumber: raw.chapter.number} : {}),
    ...(show ? {show} : {}),
    ...(episode ? {episode} : {}),
  });
  return Object.freeze({kind: playbackKindOf(raw.kind), item: card});
}

/** Canonical playback subject from a hydrated `DetailProjection`. */
export function subjectFromDetail(detail: DetailProjection): PlaybackSubject {
  const base = subjectFromItem(detail.item);
  if (base.kind !== 'audiobook') return base;
  const author = base.item.author || creditedNames(detail.metadata.credits, 'author');
  const narrator = base.item.narrator || creditedNames(detail.metadata.credits, 'narrator');
  if (author === base.item.author && narrator === base.item.narrator) return base;
  return Object.freeze({
    kind: base.kind,
    item: Object.freeze({
      ...base.item,
      ...(author ? {author} : {}),
      ...(narrator ? {narrator} : {}),
    }),
  });
}

function mergeEpisodeNumbering(seed: EpisodeNumbering | undefined, richer: EpisodeNumbering | undefined): EpisodeNumbering | undefined {
  if (!seed) return richer;
  if (!richer) return seed;
  // Date-based and absolute modes are explicit show-level overrides; never downgrade them to seasonal.
  if (seed.mode === 'date') {
    if (richer.mode === 'date') return Object.freeze({mode: 'date' as const, ...(richer.day || seed.day ? {day: richer.day || seed.day} : {})});
    return seed;
  }
  if (richer.mode === 'date') return richer;
  if (seed.mode === 'absolute') {
    if (richer.mode === 'absolute') return Object.freeze({mode: 'absolute' as const, ...(richer.number !== undefined ? {number: richer.number} : seed.number !== undefined ? {number: seed.number} : {})});
    if (richer.mode === 'special') return richer;
    return seed;
  }
  if (richer.mode === 'absolute') return richer;
  if (seed.mode === 'special' || richer.mode === 'special') return Object.freeze({mode: 'special' as const});
  return Object.freeze({
    mode: 'seasonal' as const,
    ...(richer.season !== undefined ? {season: richer.season} : seed.season !== undefined ? {season: seed.season} : {}),
    ...(richer.episode !== undefined ? {episode: richer.episode} : seed.episode !== undefined ? {episode: seed.episode} : {}),
  });
}

/**
 * Monotonic merge from a seed subject to a richer hydrated subject for the same item.
 * Preserves identity fields (`show`, `artist`, `album`, `author`, `narrator`) and explicit
 * episode numbering modes (`date`, `absolute`, `special`) so hydrating detail never causes
 * headings or labels to pop or regress.
 */
export function refineSubject(seed: PlaybackSubject | undefined, richer: PlaybackSubject): PlaybackSubject {
  if (!seed) return richer;
  if (seed.kind === 'channel' || richer.kind === 'channel') {
    if (seed.kind === 'channel' && richer.kind === 'channel' && seed.id === richer.id && seed.sourceId === richer.sourceId) {
      return Object.freeze({
        ...seed,
        ...richer,
        channelName: richer.channelName || seed.channelName,
        ...(richer.programmeTitle || seed.programmeTitle ? {programmeTitle: richer.programmeTitle || seed.programmeTitle} : {}),
        ...(richer.programmeSubtitle || seed.programmeSubtitle ? {programmeSubtitle: richer.programmeSubtitle || seed.programmeSubtitle} : {}),
        ...(mergeEpisodeNumbering(seed.episode, richer.episode) ? {episode: mergeEpisodeNumbering(seed.episode, richer.episode)} : {}),
        ...(richer.live !== undefined ? {live: richer.live} : seed.live !== undefined ? {live: seed.live} : {}),
      });
    }
    return richer;
  }
  if (seed.item.id !== richer.item.id) return richer;
  const a = seed.item, b = richer.item;
  const showTitle = b.show?.title || a.show?.title;
  const showId = b.show?.id ?? a.show?.id;
  const show = showTitle ? Object.freeze({...(showId ? {id: showId} : {}), title: showTitle}) : undefined;
  const episode = mergeEpisodeNumbering(a.episode, b.episode);
  const merged: CardSubject = Object.freeze({
    id: b.id,
    kind: b.kind,
    title: b.title || a.title,
    ...(b.year !== undefined ? {year: b.year} : a.year !== undefined ? {year: a.year} : {}),
    ...(b.contentRating ? {contentRating: b.contentRating} : a.contentRating ? {contentRating: a.contentRating} : {}),
    ...(b.durationSeconds !== undefined ? {durationSeconds: b.durationSeconds} : a.durationSeconds !== undefined ? {durationSeconds: a.durationSeconds} : {}),
    ...(b.positionSeconds !== undefined ? {positionSeconds: b.positionSeconds} : a.positionSeconds !== undefined ? {positionSeconds: a.positionSeconds} : {}),
    ...(b.genres?.length ? {genres: b.genres} : a.genres?.length ? {genres: a.genres} : {}),
    ...(b.seasonNumber !== undefined ? {seasonNumber: b.seasonNumber} : a.seasonNumber !== undefined ? {seasonNumber: a.seasonNumber} : {}),
    ...(b.seasonCount !== undefined ? {seasonCount: b.seasonCount} : a.seasonCount !== undefined ? {seasonCount: a.seasonCount} : {}),
    ...(b.songCount !== undefined ? {songCount: b.songCount} : a.songCount !== undefined ? {songCount: a.songCount} : {}),
    ...(b.albumCount !== undefined ? {albumCount: b.albumCount} : a.albumCount !== undefined ? {albumCount: a.albumCount} : {}),
    ...(b.bookCount !== undefined ? {bookCount: b.bookCount} : a.bookCount !== undefined ? {bookCount: a.bookCount} : {}),
    ...(b.itemCount !== undefined ? {itemCount: b.itemCount} : a.itemCount !== undefined ? {itemCount: a.itemCount} : {}),
    ...(b.countIsLowerBound !== undefined ? {countIsLowerBound: b.countIsLowerBound} : a.countIsLowerBound !== undefined ? {countIsLowerBound: a.countIsLowerBound} : {}),
    ...(b.libraryKind ? {libraryKind: b.libraryKind} : a.libraryKind ? {libraryKind: a.libraryKind} : {}),
    ...(b.artist || a.artist ? {artist: b.artist || a.artist} : {}),
    ...(b.album || a.album ? {album: b.album || a.album} : {}),
    ...(b.author || a.author ? {author: b.author || a.author} : {}),
    ...(b.narrator || a.narrator ? {narrator: b.narrator || a.narrator} : {}),
    ...(b.chapterNumber !== undefined ? {chapterNumber: b.chapterNumber} : a.chapterNumber !== undefined ? {chapterNumber: a.chapterNumber} : {}),
    ...(b.chapterCount !== undefined ? {chapterCount: b.chapterCount} : a.chapterCount !== undefined ? {chapterCount: a.chapterCount} : {}),
    ...(show ? {show} : {}),
    ...(episode ? {episode} : {}),
  });
  return Object.freeze({kind: richer.kind, item: merged});
}
