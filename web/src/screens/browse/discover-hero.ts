import {defaultI18n, type I18n} from '@i18n';
import type {ContentEntry, ContentSection} from '@core/library-content.ts';
import {realArtworkUrl} from '@core/image-meta.ts';
import {continueBookFacts} from '@core/presentation/continue-books.ts';
import {homeTitleFactParts} from '@core/presentation/home-spotlight.ts';
import {cardText, titleFactParts, type FactPart, type TextEnvironment} from '@portico/client-core/kit-model';
import type {HomeHeroEntry} from '../../kit/frames';
import {longTitle} from '../../kit/layout';
import type {HeroArtworkSlide} from '../home/HeroArtwork';
import {homeCardSubject} from '../home/model';
import {discoveryHeading} from './discovery-heading';

export type DiscoverHeroCandidate = HomeHeroEntry & HeroArtworkSlide & Readonly<{
  section: ContentSection;
  entry: ContentEntry;
  index: number;
  resume: boolean;
  playLabel: string;
}>;

const ineligibleKinds = new Set<ContentEntry['kind']>(['category', 'radio', 'author']);
const squareKinds = new Set<ContentEntry['kind']>(['artist', 'album', 'song', 'disc', 'book', 'audiobook_file', 'chapter']);
const audioOrReadingLibraries = new Set(['music', 'audiobook', 'book', 'comic']);
const continueSectionIds = new Set(['continue', 'continue_watching', 'continue_listening']);
const featuredSectionIds = new Set(['featured', 'spotlight']);

const isEligibleHeroEntry = (entry: ContentEntry) => !entry.removed && !ineligibleKinds.has(entry.kind);

/**
 * Video Continue Watching (or any server-marked landscape Discover rail) uses 16:9 wide resume cards,
 * matching Home's Continue Watching row, while audio and reading libraries keep square/book cards.
 */
export function isWideDiscoverSection(section: Pick<ContentSection, 'id' | 'shape'>, libraryKind: string): boolean {
  if (audioOrReadingLibraries.has(libraryKind)) return false;
  return section.shape === 'landscape' || section.id === 'continue' || section.id === 'continue_watching';
}

function heroFactsFor(entry: ContentEntry, env: TextEnvironment, hasProgress: boolean): readonly FactPart[] {
  const base = [...homeTitleFactParts(entry, env)];
  if (entry.contentRating && !base.some(part => part.id === 'content-rating')) {
    const rating: FactPart = {id: 'content-rating', role: 'supplement', text: entry.contentRating};
    const afterYear = base[0]?.id === 'year' ? 1 : 0;
    base.splice(afterYear, 0, rating);
  }
  if (entry.kind === 'episode' && !hasProgress && entry.duration && !base.some(part => part.id === 'duration')) {
    const runtime = titleFactParts({durationSeconds: entry.duration}, env, 'home-movie').find(part => part.id === 'duration');
    if (runtime) base.push(runtime);
  }
  if (entry.kind === 'collection' && base.length === 0) {
    return cardText({...homeCardSubject(entry), itemCount: entry.count, countIsLowerBound: entry.countIsLowerBound}, 'ordinary', env).caption;
  }
  return base;
}

function pickSpotlight(sections: readonly ContentSection[]): Readonly<{section: ContentSection; entry: ContentEntry; index: number}> | undefined {
  for (const section of sections) {
    if (!continueSectionIds.has(section.id)) continue;
    const index = section.entries.findIndex(isEligibleHeroEntry);
    if (index >= 0) return {section, entry: section.entries[index]!, index};
  }
  const prioritized: ContentSection[] = [];
  const addMatching = (predicate: (section: ContentSection) => boolean) => {
    for (const section of sections) if (!prioritized.includes(section) && predicate(section)) prioritized.push(section);
  };
  addMatching(section => featuredSectionIds.has(section.id));
  addMatching(section => section.id === 'recently_released');
  addMatching(section => section.id === 'recently_added');
  addMatching(() => true);

  const findMatch = (predicate: (entry: ContentEntry) => boolean) => {
    for (const section of prioritized) {
      const index = section.entries.findIndex(entry => isEligibleHeroEntry(entry) && predicate(entry));
      if (index >= 0) return {section, entry: section.entries[index]!, index};
    }
    return undefined;
  };
  return findMatch(entry => !!(realArtworkUrl(entry, 'backdrop') || realArtworkUrl(entry, 'still')))
    ?? findMatch(entry => !!realArtworkUrl(entry, 'poster'))
    ?? findMatch(() => true);
}

/**
 * Picks the best spotlight item for a Library Discover landing page:
 * first Continue Watching/Listening item when present, else first featured / recently released /
 * recently added item preferring rich wide backdrop/still artwork.
 */
export function selectDiscoverHero(
  sections: readonly ContentSection[],
  libraryKind: string,
  env: TextEnvironment,
  t: I18n['t'] = defaultI18n.t,
): DiscoverHeroCandidate | undefined {
  const picked = pickSpotlight(sections);
  if (!picked) return undefined;
  const {section, entry, index} = picked;
  const continuation = cardText(homeCardSubject(entry), 'continuation', env);
  const title = entry.kind === 'episode' && entry.show?.name ? entry.show.name : entry.displayTitle ?? entry.title;
  const heading = discoveryHeading(section);
  const episodeParts = entry.kind === 'episode' && entry.show?.name ? continuation.caption.map(part => part.text).filter(Boolean) : [];
  const reason = [heading, ...episodeParts].filter(Boolean).join(' · ') || undefined;
  const bookFacts = entry.kind === 'book' || entry.kind === 'audiobook_file' ? continueBookFacts(entry, t, continuation) : undefined;
  const rawProgress = bookFacts?.progress ?? continuation.progress;
  const progress = !entry.watched ? rawProgress : undefined;
  const remaining = progress !== undefined ? (bookFacts?.left ?? continuation.detail.find(part => part.id === 'remaining')?.text) : undefined;
  const resume = !entry.watched && (((entry.progressSeconds ?? entry.playback?.startSeconds ?? 0) > 0) || (entry.bookProgress?.positionMs ?? 0) > 0);
  const episodeNumbered = entry.kind === 'episode' && entry.seasonNumber !== undefined && entry.episodeNumber !== undefined;
  const playLabel = episodeNumbered
    ? t(resume ? 'next.home.resumeEpisode' : 'next.home.playEpisode', {season: entry.seasonNumber!, episode: entry.episodeNumber!})
    : t(resume ? 'next.controls.resume' : 'next.controls.play');
  const backdropUrl = realArtworkUrl(entry, 'backdrop') ?? realArtworkUrl(entry, 'still');
  const posterUrl = realArtworkUrl(entry, 'poster');
  const logoDimensions = entry.imageMeta?.logo;
  const coverShape: 'poster' | 'square' = squareKinds.has(entry.kind) || libraryKind === 'music' || libraryKind === 'audiobook' ? 'square' : 'poster';
  return {
    id: entry.id,
    section,
    entry,
    index,
    title,
    ...(logoDimensions ? {logoDimensions} : {}),
    long: longTitle(title),
    reason,
    ...(entry.overview ? {overview: entry.overview} : {}),
    facts: heroFactsFor(entry, env, progress !== undefined),
    ...(progress !== undefined ? {progress} : {}),
    ...(remaining ? {remaining} : {}),
    artwork: {...(backdropUrl ? {backdropUrl} : {}), ...(posterUrl ? {posterUrl} : {}), ...(entry.logoUrl ? {logoUrl: entry.logoUrl} : {}), ...(entry.imageMeta ? {imageMeta: entry.imageMeta} : {})},
    coverShape,
    resume,
    playLabel,
  };
}
