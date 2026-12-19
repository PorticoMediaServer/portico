import type {FactPart} from '../../../../../packages/client-core/src/presentation/kit-model';
import type {FrameForm} from '@portico/design';
import type {LayoutVariant} from './types';

type LogoCarrier = Readonly<{
  logoUrl?: unknown;
  images?: Readonly<{logo?: unknown}> | null;
  imageMeta?: Readonly<{logo?: unknown}> | null;
}>;

/**
 * Defensively reads an optional clearlogo URL from either `item.logoUrl` or
 * `item.images?.logo`.
 */
export function extractLogoUrl(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const carrier = item as LogoCarrier;
  const direct = typeof carrier.logoUrl === 'string' ? carrier.logoUrl.trim() : '';
  if (direct) return direct;
  const nested = carrier.images && typeof carrier.images === 'object' && typeof carrier.images.logo === 'string'
    ? carrier.images.logo.trim() : '';
  return nested || undefined;
}

/**
 * Defensively reads intrinsic clearlogo dimensions from `item.imageMeta?.logo`
 * so `HeroTitleLogo` sizes its container deterministically on Frame 0.
 */
export function extractLogoDimensions(item: unknown): Readonly<{width: number; height: number}> | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const logo = (item as LogoCarrier).imageMeta?.logo;
  if (!logo || typeof logo !== 'object') return undefined;
  const {width, height} = logo as {width?: unknown; height?: unknown};
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return {width, height};
}

const ARTWORK_SLOT_PARAMS = new Set(['sd', 'ld', 'w', 'h', 'size', 'r']);

/**
 * Pins a server clearlogo artwork URL strictly to the `small` (500px) tier so
 * clearlogos never request the 1920px `large` tier on high-DPR or 10-foot TVs.
 */
export function smallArtworkUrl(uri: string): string {
  if (!/\/v1\/(?:images|items)\//.test(uri)) return uri;
  const [path, query = ''] = uri.split('?');
  const params = new URLSearchParams(query);
  for (const key of ARTWORK_SLOT_PARAMS) params.delete(key);
  params.set('size', 'small');
  params.sort();
  return `${path}?${params.toString()}`;
}

export type HeroLogoBounds = Readonly<{maxWidth: number; maxHeight: number}>;

/** Bounded theatrical clearlogo dimensions per form / layout variant. */
export function heroTitleLogoBounds(form: FrameForm, variant?: LayoutVariant): HeroLogoBounds {
  if (variant === 'tv' || (!variant && form === 'tv')) return {maxWidth: 640, maxHeight: 196};
  if (variant === 'desktop' || (!variant && form === 'expanded')) return {maxWidth: 380, maxHeight: 112};
  if (variant === 'phone-app' || variant === 'phone-web' || (!variant && form === 'phone')) return {maxWidth: 260, maxHeight: 84};
  return {maxWidth: 320, maxHeight: 96};
}

/** Scales an image's natural dimensions to fit cleanly inside theatrical bounds without cropping. */
export function fittedLogoSize(
  intrinsicWidth: number,
  intrinsicHeight: number,
  bounds: HeroLogoBounds,
): Readonly<{width: number; height: number}> {
  if (!Number.isFinite(intrinsicWidth) || !Number.isFinite(intrinsicHeight) || intrinsicWidth <= 0 || intrinsicHeight <= 0) {
    return {width: bounds.maxWidth, height: bounds.maxHeight};
  }
  const scale = Math.min(bounds.maxWidth / intrinsicWidth, bounds.maxHeight / intrinsicHeight);
  return {
    width: Math.max(1, Math.round(intrinsicWidth * scale)),
    height: Math.max(1, Math.round(intrinsicHeight * scale)),
  };
}

const ISO_DATE_EXACT = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_EMBEDDED = /\b(\d{4}-\d{2}-\d{2})\b/g;

/**
 * Formats a single calendar ISO date (`YYYY-MM-DD`, e.g. `1912-04-17`) into a clean
 * human date (`Apr 17, 1912`). Rejects invalid or rollover dates (e.g. `2024-02-31`).
 */
export function formatHumanIsoDate(value: string, locale = 'en-US'): string {
  const match = ISO_DATE_EXACT.exec(value.trim());
  if (!match) return value;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year <= 0 || month < 1 || month > 12 || day < 1 || day > 31) return value;
  const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
    return value;
  }
  return new Intl.DateTimeFormat(locale || 'en-US', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'}).format(date);
}

/** Replaces any valid `YYYY-MM-DD` tokens inside a caption or title with human dates (`Apr 17, 1912`). */
export function formatHumanIsoDatesInText(value: string, locale = 'en-US'): string {
  if (!value || !value.includes('-')) return value;
  return value.replace(ISO_DATE_EMBEDDED, token => formatHumanIsoDate(token, locale));
}

export type CuratedHeroFact = FactPart & Readonly<{badge: boolean}>;

/**
 * Curates hero metadata facts for cinematic presentation:
 * - Splits comma-separated `genres` and caps total genre entries to `maxGenres` (default 3; 2 on compact phones).
 * - Reserves pill/outline badges strictly for official `content-rating` facts.
 */
export function curateHeroFacts(facts: readonly FactPart[], maxGenres = 3): readonly CuratedHeroFact[] {
  const limit = Math.max(0, Math.floor(maxGenres));
  const curated: CuratedHeroFact[] = [];
  let genreCount = 0;

  for (const fact of facts) {
    if (fact.id === 'genres') {
      const split = fact.text.split(/\s*(?:,|·)\s*/).map(item => item.trim()).filter(Boolean);
      for (const genre of split) {
        if (genreCount >= limit) break;
        curated.push({id: `genre-${genreCount}`, text: genre, role: fact.role, badge: false});
        genreCount += 1;
      }
      continue;
    }
    if (fact.id.startsWith('genre-')) {
      if (genreCount >= limit) continue;
      const trimmed = fact.text.trim();
      if (!trimmed) continue;
      curated.push({id: `genre-${genreCount}`, text: trimmed, role: fact.role, badge: false});
      genreCount += 1;
      continue;
    }
    curated.push({...fact, badge: fact.id === 'content-rating'});
  }
  return curated;
}

const TITLE_CASE_MINOR_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'with',
]);

/**
 * Normalizes shelf headings to consistent Title Case (e.g. `Continue your books` ->
 * `Continue Your Books`, `Recently added` -> `Recently Added`) while preserving
 * existing mixed-case proper nouns, acronyms, and non-Latin scripts.
 */
export function formatShelfHeading(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return title;
  const words = trimmed.split(/(\s+)/);
  let wordIndex = 0;
  return words.map(token => {
    if (!token || /^\s+$/.test(token)) return token;
    const isFirst = wordIndex === 0;
    wordIndex += 1;
    // Preserve acronyms or intentional mixed-case words (e.g. TV, iOS, eXistenZ).
    if (token !== token.toLowerCase()) return token;
    if (!isFirst && TITLE_CASE_MINOR_WORDS.has(token)) return token;
    return token.charAt(0).toUpperCase() + token.slice(1);
  }).join('');
}

/** Quiet, continuous vertical offset between the Hero bottom edge and first Home shelf. */
export function homeHeroRowOffset(form: FrameForm, defaultOffset: number): number {
  if (form === 'phone') return -6;
  if (form === 'medium') return -16;
  if (form === 'expanded') return -12;
  return defaultOffset;
}
