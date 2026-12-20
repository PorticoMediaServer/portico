/**
 * Server-supplied artwork dimensions and generated-placeholder flags (`item.imageMeta`).
 * Allows clients to compute exact fitted clearlogo/artwork frames on Frame 0 before image
 * download or decode completes, and to skip server-generated placeholder cards for backdrops.
 */
export type ImageDimensions = Readonly<{width: number; height: number; generated?: true}>;

export type ImageMetaMap = Readonly<Record<string, ImageDimensions>>;

export type ArtworkRole = 'backdrop' | 'still' | 'poster' | 'thumb' | 'cover' | 'portrait' | 'logo';

export type ArtworkCarrier = Readonly<{
  backdropUrl?: string;
  stillUrl?: string;
  posterUrl?: string;
  imageMeta?: ImageMetaMap;
}>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveDimension = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 32768;

/** Defensively parses an `imageMeta` map, keeping only positive finite `{width, height}` entries. */
export function parseImageMeta(value: unknown): ImageMetaMap | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, ImageDimensions> = {};
  let count = 0;
  for (const [role, entry] of Object.entries(value)) {
    if (!role || role.length > 32 || !isObject(entry)) continue;
    if (!isPositiveDimension(entry.width) || !isPositiveDimension(entry.height)) continue;
    out[role] = Object.freeze({
      width: Math.round(entry.width),
      height: Math.round(entry.height),
      ...(entry.generated === true ? {generated: true as const} : {}),
    });
    count++;
    if (count >= 16) break;
  }
  return count > 0 ? Object.freeze(out) : undefined;
}

/** Projects wire `item.imageMeta` onto a normalized client map, including episode `still` aliasing from `thumb`
 *  and poster fallback aliasing from `cover`/`thumb`/`portrait` matching `entryFromItem`. */
export function imageMetaFromItem(
  raw: unknown,
  kind?: string,
  images?: Readonly<Record<string, string | undefined>> | null,
): ImageMetaMap | undefined {
  const parsed = parseImageMeta(raw);
  if (!parsed) return undefined;
  const out: Record<string, ImageDimensions> = {...parsed};
  if (kind === 'episode' && !out.still && parsed.thumb) {
    out.still = parsed.thumb;
  }
  if (!out.poster) {
    const posterRole = images?.poster ? 'poster'
      : images?.cover ? 'cover'
        : images?.thumb ? 'thumb'
          : images?.portrait ? 'portrait'
            : undefined;
    if (posterRole && parsed[posterRole]) out.poster = parsed[posterRole];
  }
  return Object.freeze(out);
}

/** Reports whether the server marked this artwork role as a generated editorial placeholder card. */
export function isGeneratedArtwork(
  entry: Readonly<{imageMeta?: ImageMetaMap}> | undefined | null,
  role: ArtworkRole,
): boolean {
  const meta = entry?.imageMeta;
  if (!meta) return false;
  if (meta[role]?.generated === true) return true;
  if (role === 'still' && !meta.still && meta.thumb?.generated === true) return true;
  return false;
}

/** Returns an entry's URL for a single artwork role only when it is real media artwork (not a server-generated placeholder). */
export function realArtworkUrl(
  entry: ArtworkCarrier | undefined | null,
  role: 'backdrop' | 'still' | 'poster',
): string | undefined {
  if (!entry) return undefined;
  const url = role === 'backdrop' ? entry.backdropUrl : role === 'still' ? entry.stillUrl : entry.posterUrl;
  if (!url || isGeneratedArtwork(entry, role)) return undefined;
  return url;
}

/**
 * Selects the best real backdrop artwork URL for an entry (`backdropUrl` -> `stillUrl` -> `posterUrl`),
 * skipping any server-generated editorial placeholder cards so clients show Portico's default ambient backdrop.
 */
export function realBackdropArt(
  entry: ArtworkCarrier | undefined | null,
  options?: Readonly<{includeStill?: boolean; includePoster?: boolean}>,
): string | undefined {
  if (!entry) return undefined;
  const includeStill = options?.includeStill ?? true;
  const includePoster = options?.includePoster ?? true;
  return realArtworkUrl(entry, 'backdrop')
    ?? (includeStill ? realArtworkUrl(entry, 'still') : undefined)
    ?? (includePoster ? realArtworkUrl(entry, 'poster') : undefined);
}
