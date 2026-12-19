import type {ContentEntry} from '../../../../../packages/client-core/src/library-content';
import {homeCardText} from '../../../../../packages/client-core/src/presentation/home-card';
import {homeTitleFactParts} from '../../../../../packages/client-core/src/presentation/home-spotlight';
import type {FactPart, TextEnvironment} from '../../../../../packages/client-core/src/presentation/kit-model';
import type {ArtworkSource} from '../artwork/types';
import {extractLogoDimensions, extractLogoUrl} from '../layout/cinematic';
import type {HeroCandidate} from '../layout/types';

export type TVFocusHeroCandidate = HeroCandidate & Readonly<{
  entry: ContentEntry;
  target?: ContentEntry;
}>;

/** Builds a bounded Focus-Stage Hero candidate for any TV Home or Library Discover item,
 *  preserving canonical metadata facts, optional clearlogo, optional content rating badge, overview, and play/resume target. */
export function tvFocusHeroCandidate(
  entry: ContentEntry,
  text: TextEnvironment,
  target?: ContentEntry,
  artwork?: (path?: string) => ArtworkSource | undefined,
): TVFocusHeroCandidate {
  const baseFacts = homeTitleFactParts(entry, text);
  const rating = entry.contentRating?.trim();
  let facts: readonly FactPart[] = baseFacts;
  if (rating && !baseFacts.some(part => part.id === 'content-rating')) {
    const ratingPart: FactPart = {id: 'content-rating', text: rating, role: 'supplement'};
    const yearIndex = baseFacts.findIndex(part => part.id === 'year');
    facts = yearIndex >= 0
      ? [...baseFacts.slice(0, yearIndex + 1), ratingPart, ...baseFacts.slice(yearIndex + 1)]
      : [ratingPart, ...baseFacts];
  }
  const resolvedTarget = target ?? (entry.playback && entry.available !== false && !entry.missing ? entry : undefined);
  const logoUrl = extractLogoUrl(entry);
  const logoDimensions = extractLogoDimensions(entry);
  const logo = logoUrl && artwork ? artwork(logoUrl) : undefined;
  return {
    id: entry.id,
    title: homeCardText(entry, true, text).title,
    ...(logo ? {logo} : {}),
    ...(logoDimensions ? {logoDimensions} : {}),
    entry,
    facts,
    overview: entry.overview,
    target: resolvedTarget,
  };
}
