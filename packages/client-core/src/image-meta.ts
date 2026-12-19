/**
 * Server-supplied artwork dimensions (`item.imageMeta`, PR A #5527).
 * Allows clients to compute exact fitted clearlogo/artwork frames on Frame 0
 * before image download or decode completes.
 */
export type ImageDimensions = Readonly<{width: number; height: number}>;

export type ImageMetaMap = Readonly<Record<string, ImageDimensions>>;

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
    out[role] = Object.freeze({width: Math.round(entry.width), height: Math.round(entry.height)});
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
