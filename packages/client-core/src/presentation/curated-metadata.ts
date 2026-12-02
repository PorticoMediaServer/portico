import type {ContentEntry} from '../library-content.ts';
import type {CardTextModel, FactPart, TextEnvironment} from './kit-model/index.ts';
import {homeTitleFactParts, type HomeTitlePresentationEntry} from './home-spotlight.ts';

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH = /^(\d{4})-(\d{2})$/;
const INLINE_ISO_DAY = /\b(1\d{3}|20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
const TRAILING_ISO_DAY = /^(.*?)[\s\-–—:,()]+((?:1\d{3}|20\d{2})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\)?$/;

/** Formats a valid ISO calendar day (YYYY-MM-DD) as "Apr 17, 1912" (or YYYY-MM as "Apr 1912") in UTC so time zones never shift the day. */
export function formatIsoDate(value: string | undefined, locale?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const day = ISO_DAY.exec(trimmed);
  if (day) {
    const [, y, m, d] = day;
    const date = new Date(`${trimmed}T12:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() !== Number(y) || date.getUTCMonth() + 1 !== Number(m) || date.getUTCDate() !== Number(d)) return undefined;
    return new Intl.DateTimeFormat(locale ?? 'en-US', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'}).format(date);
  }
  const month = ISO_MONTH.exec(trimmed);
  if (month) {
    const [, y, m] = month;
    const date = new Date(`${trimmed}-15T12:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() !== Number(y) || date.getUTCMonth() + 1 !== Number(m)) return undefined;
    return new Intl.DateTimeFormat(locale ?? 'en-US', {month: 'short', year: 'numeric', timeZone: 'UTC'}).format(date);
  }
  return undefined;
}

/** Replaces any standalone YYYY-MM-DD token inside a label with a human-readable date while leaving plain years (1917, 2001) untouched. */
export function formatInlineIsoDates(text: string, locale?: string): string {
  if (!INLINE_ISO_DAY.test(text)) return text;
  INLINE_ISO_DAY.lastIndex = 0;
  return text.replace(INLINE_ISO_DAY, match => formatIsoDate(match, locale) ?? match);
}

function formatParts(parts: readonly FactPart[], locale?: string): readonly FactPart[] {
  let changed = false;
  const next = parts.map(part => {
    const formatted = formatInlineIsoDates(part.text, locale);
    if (formatted === part.text) return part;
    changed = true;
    return Object.freeze({...part, text: formatted});
  });
  return changed ? Object.freeze(next) : parts;
}

/** Curates card titles and subtitles so raw periodical ISO dates (e.g. "1912-04-17") read like a crafted archive ("Apr 17, 1912"). */
export function curateCardModel(model: CardTextModel, entry?: Pick<ContentEntry, 'kind' | 'publicationType' | 'releaseDate'>, locale?: string): CardTextModel {
  let title = model.title;
  let caption = formatParts(model.caption, locale);
  const detail = formatParts(model.detail, locale);

  const trailing = TRAILING_ISO_DAY.exec(title.trim());
  if (trailing && trailing[1]?.trim()) {
    const formattedDate = formatIsoDate(trailing[2], locale);
    if (formattedDate) {
      if (caption.length === 0) {
        title = trailing[1].trim();
        caption = Object.freeze([{id: 'issue-date', text: formattedDate, role: 'context' as const}]);
      } else {
        title = formatInlineIsoDates(title, locale);
      }
    }
  } else {
    title = formatInlineIsoDates(title, locale);
  }

  if (caption.length === 0 && entry && (entry.publicationType === 'magazine' || entry.publicationType === 'newspaper') && entry.releaseDate) {
    const formattedDate = formatIsoDate(entry.releaseDate, locale);
    if (formattedDate) caption = Object.freeze([{id: 'issue-date', text: formattedDate, role: 'context' as const}]);
  }

  if (title === model.title && caption === model.caption && detail === model.detail) return model;
  return Object.freeze({...model, title, caption, detail});
}

/** Curates Home Hero facts: caps genres to 2 when a duration/season tail is shown (3 otherwise) as separate middot-ready FactParts. */
export function curateHeroFacts(entry: HomeTitlePresentationEntry, env: TextEnvironment): readonly FactPart[] {
  const base = homeTitleFactParts(entry, env);
  const rawGenres = (entry.kind === 'episode' && entry.homeTitleContext ? entry.homeTitleContext.genres : entry.genres ?? [])
    .map(value => value.trim())
    .filter(Boolean);
  if (!rawGenres.length) return base;
  const hasTail = base.some(part => part.id === 'duration' || part.id === 'season-count');
  const capped = rawGenres.slice(0, hasTail ? 2 : 3);
  const genreParts: FactPart[] = capped.map((genre, index) => Object.freeze({id: `genre-${index}`, text: genre, role: 'supplement' as const}));
  const out: FactPart[] = [];
  for (const part of base) {
    if (part.id === 'genres') out.push(...genreParts);
    else out.push(part);
  }
  return Object.freeze(out);
}
