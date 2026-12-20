import {defaultI18n, type I18n} from '@i18n';
import type {HomeDocument, HomeRow, HomeSpotlight} from '@core/home.ts';
import type {ContentEntry} from '@core/library-content.ts';
import {realArtworkUrl, type ImageMetaMap} from '@core/image-meta.ts';
import {continueBookFacts} from '@core/presentation/continue-books.ts';
import {curateHeroFacts} from '@core/presentation/curated-metadata.ts';
import type {HomeMessage} from '@core/presentation/home-spotlight.ts';
import {serverTextLabel} from '@core/presentation/server-text.ts';
import type {TextEnvironment} from '@portico/client-core/kit-model';
import {longTitle, type HeroCandidate} from '../../kit/layout';
import type {HeroArtworkSlide} from './HeroArtwork';
import {homeCardModel, homePlaybackTarget} from './model';

export type HomeHeroSelectionRef = Readonly<{
  rowId?: string;
  entryId: string;
}>;

export type WebHomeFocusCandidate = HeroCandidate & HeroArtworkSlide & Readonly<{
  entry: ContentEntry;
  /** Playback or resume target (e.g. next/in-progress episode for a show, or entry itself). */
  target: ContentEntry;
  /** Row this candidate was projected from, enabling My List for any row-previewed title. */
  row?: HomeRow;
  /** Matching spotlight item from document.spotlight when present. */
  spotlight?: HomeSpotlight;
  /** Primary Play / Resume action model when playable. */
  primary?: Readonly<{entry: ContentEntry; label: HomeMessage}>;
  /** In-progress bar ratio (0..1) and human-readable remaining time. */
  progress?: number;
  remaining?: string;
  /** True for reading-lane books/comics/magazines that open the reader. */
  reading?: boolean;
}>;

const squareKinds = new Set<ContentEntry['kind']>(['artist', 'album', 'song', 'disc', 'book', 'audiobook_file', 'chapter']);

function isContinueWatchingRow(row: HomeRow): boolean {
  if (row.live || row.collection || row.entries.length === 0) return false;
  if (row.id === 'continue' || row.id === 'continue_watching') return true;
  return row.kind === 'continue' && row.id !== 'continue_books' && row.id !== 'continue_listening';
}

function isMediaRow(row: HomeRow): boolean {
  return !row.live && !row.collection && row.entries.length > 0;
}

export type HomeFocusCandidateOptions = Readonly<{
  row?: HomeRow;
  spotlight?: HomeSpotlight;
  i18n?: Pick<I18n, 't' | 'has'>;
}>;

/** Projects any Home row ContentEntry or spotlight item into a bounded SelectionHero candidate
 *  supporting Play / Resume (with episode labels like "Resume S2 E4"), My List, and Details. */
export function homeFocusCandidate(
  entry: ContentEntry,
  env: TextEnvironment,
  options: HomeFocusCandidateOptions = {},
): WebHomeFocusCandidate {
  const {row, spotlight, i18n = defaultI18n} = options;
  const target = row?.resumes?.find(value => value.entryId === entry.id)?.target
    ?? spotlight?.resumeTarget
    ?? entry;
  const title = entry.kind === 'episode' && entry.show?.name
    ? entry.show.name
    : entry.displayTitle ?? entry.title;
  const continuation = homeCardModel(target, true, env);
  const bookFacts = entry.kind === 'book' || entry.kind === 'audiobook_file'
    ? continueBookFacts(entry, i18n.t, continuation)
    : undefined;
  const rawProgress = bookFacts?.progress ?? continuation.progress;
  const progress = !target.watched && rawProgress !== undefined && rawProgress > 0 && rawProgress < 1
    ? rawProgress
    : undefined;
  const remaining = progress !== undefined
    ? (bookFacts?.left ?? continuation.detail.find(part => part.id === 'remaining')?.text)
    : undefined;
  const reading = bookFacts?.reading === true;

  const resume = !target.watched && (
    ((target.progressSeconds ?? target.playback?.startSeconds ?? 0) > 0)
    || (target.bookProgress?.positionMs ?? 0) > 0
  );
  const episodeNumbered = target.kind === 'episode'
    && target.seasonNumber !== undefined
    && target.episodeNumber !== undefined;
  const label: HomeMessage = episodeNumbered
    ? {
        key: resume ? 'next.home.resumeEpisode' : 'next.home.playEpisode',
        params: {season: target.seasonNumber!, episode: target.episodeNumber!},
      }
    : {key: resume ? 'next.home.resume' : 'next.home.play'};
  const primary = homePlaybackTarget(entry, target) ? {entry: target, label} : undefined;

  let reason: string | undefined;
  if (row) {
    const rowHeading = row.reason
      ? serverTextLabel(i18n, row.reason.text)
      : serverTextLabel(i18n, row.titleText, row.title);
    const episodeParts = target.kind === 'episode'
      ? continuation.caption.map(part => part.text).filter(Boolean)
      : [];
    const parts = [rowHeading, ...episodeParts].filter(Boolean);
    reason = parts.length > 0
      ? parts.join(' · ')
      : spotlight ? serverTextLabel(i18n, spotlight.reason.text) || undefined : undefined;
  } else if (spotlight) {
    reason = serverTextLabel(i18n, spotlight.reason.text) || undefined;
  }

  const backdropUrl = realArtworkUrl(entry, 'backdrop') ?? realArtworkUrl(entry, 'still') ?? realArtworkUrl(target, 'backdrop') ?? realArtworkUrl(target, 'still');
  const posterUrl = realArtworkUrl(entry, 'poster') ?? realArtworkUrl(target, 'poster');
  const logoUrl = entry.logoUrl ?? target.logoUrl;
  const logoDimensions = entry.imageMeta?.logo ?? target.imageMeta?.logo;
  const imageMeta: ImageMetaMap | undefined = entry.imageMeta ?? target.imageMeta;
  const overview = entry.overview ?? target.overview;
  const coverShape: 'poster' | 'square' = squareKinds.has(entry.kind) || row?.artworkShape === 'square' ? 'square' : 'poster';

  return {
    id: entry.id,
    title,
    ...(logoDimensions ? {logoDimensions} : {}),
    long: longTitle(title),
    ...(reason ? {reason} : {}),
    ...(overview ? {overview} : {}),
    facts: curateHeroFacts(entry, env),
    artwork: {
      ...(backdropUrl ? {backdropUrl} : {}),
      ...(posterUrl ? {posterUrl} : {}),
      ...(logoUrl ? {logoUrl} : {}),
      ...(imageMeta ? {imageMeta} : {}),
    },
    coverShape,
    entry,
    target,
    ...(row ? {row} : {}),
    ...(spotlight ? {spotlight} : {}),
    ...(primary ? {primary} : {}),
    ...(progress !== undefined ? {progress} : {}),
    ...(remaining ? {remaining} : {}),
    ...(reading ? {reading} : {}),
  };
}

/** Picks the initial/default Web Home Hero candidate so frame 1 is never blank:
 *  1. First item in Continue Watching (if present)
 *  2. First item of document.spotlight (if present)
 *  3. First available media row item */
export function selectInitialHomeHero(
  document: Pick<HomeDocument, 'rows' | 'spotlight'>,
  rows: readonly HomeRow[],
  env: TextEnvironment,
  i18n: Pick<I18n, 't' | 'has'> = defaultI18n,
): WebHomeFocusCandidate | undefined {
  const spotlightById = new Map(document.spotlight.map(slide => [slide.entry.id, slide]));

  const continueRow = rows.find(isContinueWatchingRow);
  if (continueRow) {
    const first = continueRow.entries[0]!;
    return homeFocusCandidate(first, env, {row: continueRow, spotlight: spotlightById.get(first.id), i18n});
  }

  const firstSpotlight = document.spotlight[0];
  if (firstSpotlight) {
    const matchingRow = rows.find(row => isMediaRow(row) && row.entries.some(entry => entry.id === firstSpotlight.entry.id));
    return homeFocusCandidate(firstSpotlight.entry, env, {
      ...(matchingRow ? {row: matchingRow} : {}),
      spotlight: firstSpotlight,
      i18n,
    });
  }

  const firstMediaRow = rows.find(isMediaRow);
  if (firstMediaRow) {
    const first = firstMediaRow.entries[0]!;
    return homeFocusCandidate(first, env, {row: firstMediaRow, spotlight: spotlightById.get(first.id), i18n});
  }

  return undefined;
}

/** Resolves a retained selection ref against the latest HomeDocument so My List toggles and
 *  document refreshes update the hero in-place, falling back cleanly if the item was removed. */
export function resolveHomeHeroCandidate(
  document: Pick<HomeDocument, 'rows' | 'spotlight'>,
  rows: readonly HomeRow[],
  ref: HomeHeroSelectionRef | undefined,
  env: TextEnvironment,
  i18n: Pick<I18n, 't' | 'has'> = defaultI18n,
): WebHomeFocusCandidate | undefined {
  if (!ref) return selectInitialHomeHero(document, rows, env, i18n);
  const spotlightById = new Map(document.spotlight.map(slide => [slide.entry.id, slide]));

  if (ref.rowId) {
    const exactRow = rows.find(row => row.id === ref.rowId && isMediaRow(row));
    const exactEntry = exactRow?.entries.find(entry => entry.id === ref.entryId);
    if (exactRow && exactEntry) {
      return homeFocusCandidate(exactEntry, env, {row: exactRow, spotlight: spotlightById.get(exactEntry.id), i18n});
    }
  }

  for (const row of rows) {
    if (!isMediaRow(row)) continue;
    const found = row.entries.find(entry => entry.id === ref.entryId);
    if (found) {
      return homeFocusCandidate(found, env, {row, spotlight: spotlightById.get(found.id), i18n});
    }
  }

  const spotlight = spotlightById.get(ref.entryId);
  if (spotlight) {
    return homeFocusCandidate(spotlight.entry, env, {spotlight, i18n});
  }

  return selectInitialHomeHero(document, rows, env, i18n);
}
