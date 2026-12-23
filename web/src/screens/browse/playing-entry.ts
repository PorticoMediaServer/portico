import type {WebPlaybackRuntimeSnapshot} from '../../platform/playback';

/** The queue's own current title, while it plays here. The current entry is the queue's `currentEntryId`, and the published
 * presentation must be that same session and generation, still playing and not finished, with the runtime healthy. A local,
 * channel or other session's playback is never substituted for it, nor one that plays on another device. */
export function playingEntry(snapshot: WebPlaybackRuntimeSnapshot): Readonly<{albumId?: string; itemId: string}> | undefined {
  if (snapshot.disposed || snapshot.problem || snapshot.dock.remote?.phase === 'playing') return undefined;
  const view = snapshot.queueView, current = view?.current, presentation = snapshot.presentation;
  if (!view || !current || !presentation || presentation.fence.kind !== 'queue') return undefined;
  if (presentation.fence.sessionId !== current.id || presentation.fence.generation !== current.generation) return undefined;
  if (!presentation.playing || presentation.finished || snapshot.playback.phase !== 'ready') return undefined;
  const entryId = view.queue.currentEntryId;
  if (!entryId || presentation.fence.entryId !== entryId) return undefined;
  const item = view.items.find(item => item.entryId === entryId);
  return item ? {albumId: item.albumId, itemId: item.itemId} : undefined;
}
type PlayingEntry = ReturnType<typeof playingEntry>;
export const samePlayingEntry = (a: PlayingEntry, b: PlayingEntry) => a?.albumId === b?.albumId && a?.itemId === b?.itemId;
