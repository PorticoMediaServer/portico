import type {Item} from '../../../contracts/src/next/api.ts';
import {imageMetaFromItem, type ImageMetaMap} from '../image-meta.ts';
import {subjectFromItem} from '../presentation/content-entry-subject.ts';
import type {PlaybackSubject} from '../presentation/kit-model/facts.ts';
import {callServer, type ServerRequester} from '../query/server-api.ts';

/** What the player needs to know about the title it plays, from `GET /v1/items/{id}`. */
export type PlaybackItem = Readonly<{
  id: string; libraryId: string; title: string; available: boolean;
  posterUrl?: string; backdropUrl?: string; imageMeta?: ImageMetaMap;
  /** What the player screen and the dock name. */
  subject: PlaybackSubject;
  /** An episode's show and season. */
  showId?: string; seasonId?: string;
}>;

/** The kinds a player plays. */
const playableKinds = new Set(['movie', 'episode', 'extra', 'track', 'audiobook']);

/** The player's facts about one title; a title of a kind no player plays is refused. */
export function playbackItem(item: Item): PlaybackItem {
  if (!playableKinds.has(item.kind) || !item.id || !item.title) throw new Error('invalid_playback_item');
  const episode = item.kind === 'episode';
  const poster = item.images?.poster ?? item.images?.cover ?? item.images?.thumb;
  const imageMeta = imageMetaFromItem(item.imageMeta, item.kind, item.images);
  return Object.freeze({id: item.id, libraryId: item.libraryId, title: item.title, available: item.available !== false,
    ...(poster ? {posterUrl: poster} : {}), ...(item.images?.backdrop ? {backdropUrl: item.images.backdrop} : {}),
    ...(imageMeta ? {imageMeta} : {}),
    subject: subjectFromItem(item),
    ...(episode && item.root ? {showId: item.root.id} : episode && item.rootId ? {showId: item.rootId} : {}),
    ...(episode && item.parent ? {seasonId: item.parent.id} : episode && item.parentId ? {seasonId: item.parentId} : {})});
}

/** Reads one title for the player. */
export async function readPlaybackItem(api: ServerRequester, id: string, signal?: AbortSignal): Promise<PlaybackItem> {
  return playbackItem(await callServer(api, 'GET /v1/items/{id}', {id, signal}));
}
