import {defaultI18n} from '@i18n';
import {generatedCoverTint} from '@design';
import type {CSSProperties} from 'react';
import type {ContentEntry} from '@core/library-content.ts';
import {shapeFor, type ShapeFamily} from '@core/presentation/card-shape.ts';
import {homeCardSubject} from '../home/model';
import {cardText} from '@portico/client-core/kit-model';
import type {TextEnvironment} from '@portico/client-core/kit-model';
import {GeneratedCover, coverTitle, nameInitials} from '../../kit/artwork';
import {CircleCard, CollectionTile, CoverCard, GenreTile, PosterCard, ResumeCard, SquareCard, WideCard, type CardSelection} from '../../kit/cards';
import {curateCardModel} from '@core/presentation/curated-metadata.ts';
import {continueBookFacts} from '@core/presentation/continue-books.ts';
import {homeContinuationCard} from '@core/presentation/home-continuation.ts';
import type {ShellArtwork} from '../../shell/artwork';
import {collectionWatchedCount, collectionWatchedProgress} from './collection-card';

export type BrowseItemActions = Readonly<{
  onOpen: () => void;
  onPlay?: () => void;
  onMore?: (anchor: HTMLButtonElement) => void;
  moreExpanded?: boolean;
  onNotInterested?: () => void;
  selection?: CardSelection;
}>;
export type BrowseEntryCardProps = Readonly<{entry: ContentEntry; actions: BrowseItemActions; artwork: ShellArtwork; env: TextEnvironment;
  width: number; family?: string; mixed?: boolean; order: number; group: string; visible: boolean; backdrops: boolean;
  /** A Continue listening card (phone-app, audiobook library): its time left stands where the author sits. */
  continuing?: boolean;
  /** A 16:9 landscape continuation card (Library Discover Continue Watching for video/episodes). */
  wide?: boolean;
  /** A grid's one card shape (the row's server shape, the one kind's, or poster for mixed items). Every card in the grid takes it,
   * so its rows are uniform; art of another shape is drawn whole inside the slot (the card art rule). */
  slot?: 'poster' | 'square'}>;
/** Display fields never stand in for a navigation target or a permission offer. */
export function BrowseEntryCard({entry, actions, artwork, env, width, family, mixed, order, group, visible, backdrops, continuing, wide, slot}: BrowseEntryCardProps) {
  const title = entry.displayTitle ?? entry.title;
  const own = shapeFor(entry.kind, 'grid', family as ShapeFamily | undefined);
  // In a grid every card takes the grid's one shape; a circle (an artist) keeps its own.
  const shape = slot && own !== 'circle' ? slot : own;
  const ordinary = curateCardModel(cardText({...homeCardSubject(entry), itemCount: ['collection', 'category', 'playlist'].includes(entry.kind) ? entry.count : undefined, albumCount: entry.albumCount, songCount: entry.kind === 'album' || entry.kind === 'disc' ? entry.count : undefined,
    // desktop-listen Authors: an author's circle says how many books ("2 books").
    bookCount: entry.kind === 'author' ? entry.count : undefined, countIsLowerBound: entry.countIsLowerBound}, 'ordinary', env), entry, env.locale);
  const kind = entry.kind === 'movie' ? 'next.browse.kind.movie' : entry.kind === 'show' && family === 'anime' ? 'next.browse.kind.anime' : entry.kind === 'show' && family === 'tv' ? 'next.browse.kind.show' : undefined;
  // Frame #collections draws the watched share after the years, and only when a film is watched.
  const watched = entry.kind === 'collection' ? collectionWatchedCount(entry) : undefined;
  const watchedProgress = entry.kind === 'collection' ? collectionWatchedProgress(entry) : undefined;
  const model = entry.kind === 'collection' && family === 'movie' ? {...ordinary, caption: entry.count === undefined ? [] : [{id: 'films', role: 'supplement' as const, text: defaultI18n.t(entry.countIsLowerBound ? 'next.browse.filmCountAtLeast' : 'next.browse.filmCount', {count: entry.count})}],
    detail: [...(entry.yearMin !== undefined && entry.yearMax !== undefined ? [{id: 'years', role: 'supplement' as const, text: env.t('next.kit.range', {start: String(entry.yearMin), end: String(entry.yearMax)})}] : []),
      ...(watched !== undefined && watched > 0 && entry.count !== undefined ? [{id: 'watched', role: 'supplement' as const, text: defaultI18n.t('next.browse.watchedOf', {watched, count: entry.count})}] : [])],
    ...(watchedProgress === undefined ? {} : {progress: watchedProgress})} :
    mixed && kind ? {...ordinary, caption: [...(entry.year !== undefined ? [{id: 'year', role: 'supplement' as const, text: String(entry.year)}] : []), {id: 'kind', role: 'supplement' as const, text: defaultI18n.t(kind)}]} :
    wide ? cardText(homeCardSubject(entry), 'continuation', env) :
    continuing ? homeContinuationCard('listen_next', ordinary, cardText(homeCardSubject(entry), 'continuation', env)) : ordinary;
  const props = {model, context: 'grid' as const, visible, watched: entry.watched, isNew: entry.new,
    onNavigate: actions.onOpen, onPlay: actions.onPlay, onMore: actions.onMore, moreExpanded: actions.moreExpanded,
    onNotInterested: actions.onNotInterested, selection: actions.selection, style: {'--cards-width': `${width}px`} as CSSProperties,
    fallback: <GeneratedCover title={coverTitle(entry)} glyph={Array.from(coverTitle(entry).trim())[0] ?? ''} tint={generatedCoverTint(coverTitle(entry))}/>};
  const dpr = globalThis.devicePixelRatio ?? 1;
  // The art is asked for in its own shape, never the slot's: a slot of another shape draws it whole, uncropped.
  const source = artwork.foreground(entry.posterUrl, width * dpr, own === 'poster' ? 2 / 3 : 1, {group, order});
  if (entry.kind === 'category' && family === 'music') return <GenreTile variant="music" context="grid" visible={visible} onNavigate={actions.onOpen} selection={actions.selection} style={props.style}
    model={{title, caption: entry.count === undefined ? [] : [{id: 'album-count', role: 'supplement', text: defaultI18n.t(entry.countIsLowerBound ? 'lib.countAtLeast' : 'lib.count', {count: entry.count, pivot: 'albums'})}]}}
    covers={(entry.artworkPaths ?? []).slice(0, 3).flatMap((path, index) => {const cover = artwork.foreground(path, 76 * dpr, 1, {group, order: order * 3 + index});return cover ? [cover] : [];})}/>;
  if (entry.kind === 'collection') return <CollectionTile {...props} artwork={backdrops ? artwork.foreground(entry.backdropUrl, width * dpr, 16 / 9, {group, order}) : undefined}
    ambient={backdrops ? artwork.ambient(entry.backdropUrl, {group, order}) : undefined}
    covers={(entry.artworkPaths ?? []).slice(0, 4).flatMap((path, index) => {const cover = artwork.foreground(path, 90 * dpr, 2 / 3, {group, order: order * 4 + index});return cover ? [cover] : [];})}/>;
  if (entry.kind === 'artist' || shape === 'circle') return <CircleCard {...props} covers={(entry.artworkPaths?.length ? entry.artworkPaths : entry.posterUrl ? [entry.posterUrl] : []).slice(0, 4).flatMap(path => {const cover = artwork.foreground(path, width * dpr, 1, {group, order});return cover ? [cover] : [];})} initials={nameInitials(title)} variant={entry.kind === 'artist' ? 'artist' : 'person'}/>;
  // desktop-read 2/2c: a Reading title is drawn as a book cover — 2:3, its own left spine, and
  // the typographic generated cover when the file carries no artwork. It never takes a play
  // action: an ebook or comic has no playback, and opening it is the detail page's own action.
  // The finished check is this profile's own mark on this exact row, read from the parser's
  // checked readingMark; the video watched flag and an explicit unread mark never draw it.
  // A reading library's series is a book cover too (2:3, the generated cover without art).
  const reading = entry.kind === 'ebook' || entry.kind === 'comic' || entry.kind === 'book_series' && own === 'poster';
  // A square grid draws a Reading title in the square slot, its cover whole at the slot's foot, with the same reading marks.
  if (reading && shape === 'square') return <SquareCard {...props} onPlay={undefined} watched={entry.readingMark?.read === true} artwork={source} variant="audiobook"/>;
  // A MIXED grid's poster slots draw a Reading title as the other cards do: a poster card, its cover whole over its own wash
  // (one shape per grid, SMALL-FAULTS 27). A Books library keeps its own cover cards (spine, foot of the slot).
  if (reading && mixed && slot === 'poster') return <PosterCard {...props} onPlay={undefined} watched={entry.readingMark?.read === true}
    watchedLabel={entry.readingMark?.read === true ? defaultI18n.t('next.cards.finished') : undefined} artwork={source}/>;
  if (reading) return <CoverCard {...props} onPlay={undefined} watched={entry.readingMark?.read === true}
    watchedLabel={entry.readingMark?.read === true ? defaultI18n.t('next.cards.finished') : undefined} kind={entry.kind === 'comic' || family === 'comic' ? 'comic' : 'book'} artwork={source}
    generated={{title, glyph: Array.from(title.trim())[0] ?? '', tint: generatedCoverTint(title)}}/>;
  if (wide) {
    const wideSource = entry.stillUrl ?? entry.backdropUrl ?? entry.posterUrl;
    return <WideCard {...props} artwork={artwork.foreground(wideSource, width * dpr, 16 / 9, {group, order})}/>;
  }
  return shape === 'square' ? <SquareCard {...props} artwork={source} variant={entry.kind === 'book' || entry.kind === 'audiobook_file' ? 'audiobook' : 'music'}/> : <PosterCard {...props} artwork={source}/>;
}

/**
 * An audiobook library's Continue listening card from 600px up (desktop-listen #books): the wide
 * resume card with the cover, title, author, the chapter you're in and the time left over the
 * whole book's progress. A multi-part book is one card; its playback target is the current part
 * at the saved offset, so pressing the card resumes there, as Home's Continue your books does.
 */
export function BrowseContinueBookCard({entry, actions, artwork, env, order, group, visible}: Pick<BrowseEntryCardProps, 'entry' | 'actions' | 'artwork' | 'env' | 'order' | 'group' | 'visible'>) {
  const title = entry.displayTitle ?? entry.title;
  const facts = continueBookFacts(entry, defaultI18n.t, cardText(homeCardSubject(entry), 'continuation', env));
  const author = entry.author ?? entry.subtitle;
  return <ResumeCard model={{title, caption: author ? [{id: 'author', text: author, role: 'identity'}] : [], ...(facts.progress === undefined ? {} : {progress: facts.progress})}}
    {...(facts.where ? {location: {id: 'where', text: facts.where, role: 'context' as const}} : {})}
    {...(facts.left ? {remaining: {id: 'left', text: facts.left, role: 'context' as const}} : {})}
    visible={visible} style={{width: '100%'}} artwork={artwork.foreground(entry.posterUrl, 140 * devicePixelRatio, 1, {group, order})}
    fallback={<GeneratedCover title={title} glyph={Array.from(title.trim())[0] ?? ''} tint={generatedCoverTint(title)}/>}
    onNavigate={actions.onPlay ?? actions.onOpen} onMore={actions.onMore} moreExpanded={actions.moreExpanded} selection={actions.selection}/>;
}
