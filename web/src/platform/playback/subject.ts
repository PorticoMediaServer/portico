import type {ContentEntry} from '@core/library-content.ts';
import type {ImageMetaMap} from '@core/image-meta.ts';
import {refineSubject, subjectFromEntry, subjectFromItem, subjectFromQueueEntry, type QueueEntrySubjectInput} from '@core/presentation/content-entry-subject.ts';
import type {PlaybackSubject} from '@core/presentation/kit-model/index.ts';
import type {ItemResponse} from '@core/media-item.ts';

export {refineSubject};

export function entrySubject(entry: ContentEntry): PlaybackSubject {
  if (entry.kind === 'ebook' || entry.kind === 'comic' || entry.kind === 'radio') throw new Error('invalid_playback_item');
  return subjectFromEntry(entry);
}

export function itemSubject(raw: ItemResponse): PlaybackSubject {
  if (!['movie', 'episode', 'extra', 'song', 'audiobook_file'].includes(raw.kind) || !raw.id || !raw.title) throw new Error('invalid_playback_item');
  return subjectFromItem(raw);
}

/** A queue entry's own facts, for audio only: what the dock names while the item's facts are
 * unavailable. Video waits for its item (its screen needs more than a title). */
export function queueEntrySubject(entry: QueueEntrySubjectInput): PlaybackSubject | undefined {
  // A queue names a song a "track".
  const music = entry.kind === 'track' || entry.kind === 'song';
  const book = entry.kind === 'audiobook_file' || entry.kind === 'audiobook' || entry.kind === 'book' || entry.kind === 'chapter';
  if ((!music && !book) || !entry.itemId || !entry.title) return undefined;
  return subjectFromQueueEntry(entry);
}

/** Canonical queue seed for any playable entry (video or audio) during queue advance/start before item hydration completes. */
export function queueSeedSubject(entry: QueueEntrySubjectInput): PlaybackSubject | undefined {
  if (!entry.itemId || !entry.title) return undefined;
  if (!['movie', 'episode', 'extra', 'track', 'song', 'audiobook', 'audiobook_file', 'book', 'chapter'].includes(entry.kind)) return undefined;
  return subjectFromQueueEntry(entry);
}

/** O-159: the pressed card's own facts for the starting dock; undefined when it can't name one. */
export function entryStartDisplay(entry: ContentEntry): Readonly<{subject: PlaybackSubject; posterUrl?: string; backdropUrl?: string; imageMeta?: ImageMetaMap}> | undefined {
  try {
    const posterUrl = entry.posterUrl ?? entry.backdropUrl;
    return {subject: entrySubject(entry), ...(posterUrl ? {posterUrl} : {}), ...(entry.backdropUrl ? {backdropUrl: entry.backdropUrl} : {}), ...(entry.imageMeta ? {imageMeta: entry.imageMeta} : {})};
  } catch {return undefined;}
}
