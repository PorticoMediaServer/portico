/**
 * Bounded in-memory WeakETag + parsed JSON LRU cache for GET requests.
 * Sends `If-None-Match` on revalidation and transparently serves the cached parsed JSON on
 * `304 Not Modified`, avoiding body re-download and JSON re-parse on Back navigation or refreshes.
 * Entries are strictly keyed by caller-supplied scope (server + profile + auth + delivery headers)
 * and cleared on session/profile/server switches or confirmed write mutations.
 */
export type WeakETagEntry<T = unknown> = Readonly<{
  etag: string;
  value: T;
  bytes: number;
}>;

export const DEFAULT_ETAG_CACHE_MAX_ENTRIES = 64;
/** Large enough for a big library's Home (512 Ki characters of JSON), at two bytes a character. */
export const DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES = 1024 * 1024;
/** What bounds the cache on a low-memory television: large entries push older ones out, never raise the total. */
export const DEFAULT_ETAG_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

/** Encodes the whole value to measure it, so callers that hold the JSON text pass its size instead. */
function estimateValueBytes(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return encoded ? encoded.length * 2 : 0;
  } catch {
    return DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES + 1;
  }
}

export class WeakETagCache {
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly entries = new Map<string, WeakETagEntry>();
  private totalBytes = 0;

  constructor(
    maxEntries = DEFAULT_ETAG_CACHE_MAX_ENTRIES,
    maxEntryBytes = DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES,
    maxTotalBytes = DEFAULT_ETAG_CACHE_MAX_TOTAL_BYTES,
  ) {
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_ETAG_CACHE_MAX_ENTRIES;
    this.maxEntryBytes = Number.isInteger(maxEntryBytes) && maxEntryBytes > 0 ? maxEntryBytes : DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES;
    this.maxTotalBytes = Number.isInteger(maxTotalBytes) && maxTotalBytes > 0 ? maxTotalBytes : DEFAULT_ETAG_CACHE_MAX_TOTAL_BYTES;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get<T = unknown>(key: string): WeakETagEntry<T> | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit as WeakETagEntry<T>;
  }

  set<T = unknown>(key: string, etag: string, value: T, sizeBytes?: number): void {
    const trimmed = etag.trim();
    if (!trimmed) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    }
    const bytes = typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0
      ? Math.ceil(sizeBytes)
      : estimateValueBytes(value);
    if (bytes > this.maxEntryBytes || bytes > this.maxTotalBytes) return;
    this.entries.set(key, Object.freeze({etag: trimmed, value, bytes}));
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const dropped = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (dropped) this.totalBytes = Math.max(0, this.totalBytes - dropped.bytes);
    }
  }

  delete(key: string): void {
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}
