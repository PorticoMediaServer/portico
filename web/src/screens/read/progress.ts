import {readingPlacePosition, ReadingError, type HttpLocalApi, type ReadingProgress, type ReadingSession} from '@portico/client-core';
import {readingLocationFromReader, type ReadingController} from '@portico/reader-core';
import type {ReaderMountAuthority} from './mount';
import {serverPath} from '@core/query/server-api.ts';

/** Only observed engine locations enter the canonical CAS writer. A conflict
 * never overwrites a newer server position or manufactures saved progress.
 * On HTTP 412, re-reads the current server progress revision (bounded by a
 * consecutive conflict cap) so subsequent progress saves in this session succeed. */
export function bindReadingProgress({controller, session, initial, authority, reportError, held = false}: Readonly<{
  controller: ReadingController;
  session: Pick<ReadingSession, 'manifest' | 'signal' | 'saveProgress'> & Partial<Pick<ReadingSession, 'progress'>>;
  initial: ReadingProgress;
  authority: ReaderMountAuthority; reportError: (error: unknown) => void;
  /** While the book is taken near a place from another file, nothing is saved: that place stays
   * until the person moves on from where they land (landed() marks the landing). */
  held?: boolean;
}>) {
  const maxConflictRecoveries = 3;
  let holding = held;
  let expectedRevision = initial.progress?.revision ?? 0;
  let accepting = true, blocked = false, staleRevision = false, consecutiveConflicts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ReturnType<typeof readingLocationFromReader> | undefined;
  /** The place a save has been sent for and not answered. */
  let sending: ReturnType<typeof readingLocationFromReader> | undefined;
  let lastFailedLocation: ReturnType<typeof readingLocationFromReader> | undefined;
  let observed = initial.progress && !initial.progress.stale ? JSON.stringify(initial.progress.location) : undefined;
  let writing: Promise<void> | undefined, stopping: Promise<void> | undefined;
  const life = new AbortController();
  const current = () => !life.signal.aborted && !session.signal.aborted && authority.isCurrent();
  const isDeferred = (error: unknown) => !!error && typeof error === 'object' && (error as {code?: unknown}).code === 'sync_pending';
  const withStepDeadline = async <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const request = new AbortController(), signal = AbortSignal.any([life.signal, request.signal]);
    // Bound each request independently so an earlier slow write cannot starve a newer turn or departure flush.
    const deadline = setTimeout(() => request.abort(), 2000);
    try { return await work(signal); } finally { clearTimeout(deadline); }
  };
  const refreshRevision = async (signal: AbortSignal): Promise<'refreshed' | 'aborted' | 'failed'> => {
    if (typeof session.progress !== 'function') return 'failed';
    try {
      const fresh = await session.progress(signal);
      if (!current() || signal.aborted) return 'aborted';
      expectedRevision = fresh.progress?.revision ?? 0;
      staleRevision = false;
      return 'refreshed';
    } catch (error) {
      if (!current() || signal.aborted) return 'aborted';
      blocked = true;
      reportError(error);
      return 'failed';
    }
  };
  const flush = (): Promise<void> => {
    if (writing) return writing;
    if (timer !== undefined) {clearTimeout(timer); timer = undefined;}
    writing = (async () => {
      while (pending && !blocked && current()) {
        if (staleRevision) {
          const outcome = await withStepDeadline(signal => refreshRevision(signal));
          if (outcome !== 'refreshed') break;
        }
        const location = pending; pending = undefined; sending = location;
        try {
          const result = await withStepDeadline(signal => session.saveProgress({expectedRevision, location}, signal));
          consecutiveConflicts = 0;
          lastFailedLocation = undefined;
          if (result.progress !== null) expectedRevision = result.progress.revision;
          // saved:false/null is an actual unsaved observation, never revision+1.
        } catch (error) {
          if (isDeferred(error)) {
            consecutiveConflicts = 0;
            lastFailedLocation = undefined;
            continue;
          }
          if (error instanceof ReadingError && error.status === 412) {
            if (typeof session.progress === 'function' && consecutiveConflicts < maxConflictRecoveries) {
              consecutiveConflicts++;
              staleRevision = true;
              const outcome = await withStepDeadline(signal => refreshRevision(signal));
              if (outcome === 'refreshed') {
                // Keep the conflicted location unless the reader has already moved to a newer one.
                pending ??= location;
                continue;
              }
              pending ??= location;
              lastFailedLocation = location;
              break;
            }
            blocked = true;
          } else {
            // Preserve the unsaved location on transient failure/timeout so stop() or a later turn retries it.
            pending ??= location;
            lastFailedLocation = location;
          }
          if (current()) reportError(error);
          break;
        } finally {sending = undefined;}
      }
    })().finally(() => {writing = undefined;});
    return writing;
  };
  const update = () => {
    const snapshot = controller.getSnapshot();
    if (!accepting || blocked || !current() || snapshot.status !== 'ready' || !snapshot.location
      || snapshot.sourceId !== session.manifest.sourceId || snapshot.sourceRevision !== session.manifest.revision) return;
    const location = readingLocationFromReader(snapshot.location), key = JSON.stringify(location);
    if (key === observed) return;
    observed = key;
    if (holding) return;
    pending = location;
    if (timer === undefined) timer = setTimeout(() => {timer = undefined; void flush();}, 1000);
  };
  const off = controller.subscribe(update);
  const stop = (save = true) => {
    if (stopping) return stopping;
    accepting = false; off();
    if (timer !== undefined) {clearTimeout(timer); timer = undefined;}
    stopping = (async () => {
      if (!save) return;
      if (writing) {
        await writing;
        if (pending && pending !== lastFailedLocation && !blocked && current()) await flush();
      } else if (pending && !blocked && current()) {
        await flush();
      }
    })().finally(() => {life.abort(); pending = undefined;});
    return stopping;
  };
  const landed = () => {
    if (!holding) return;
    holding = false;
    const snapshot = controller.getSnapshot();
    if (snapshot.status === 'ready' && snapshot.location) observed = JSON.stringify(readingLocationFromReader(snapshot.location));
  };
  /** The latest place the server has not confirmed. The page may be closing under an ordinary save, which the browser
   * then cancels, so a save still waiting for its answer counts. */
  const unsaved = () => blocked || !current() ? undefined : pending ?? sending;
  update();
  return Object.freeze({flush, stop, landed, unsaved, isBlocked: () => blocked});
}

/**
 * Saves the last page turn when the reader is put away without navigating: at once when the page is hidden (another
 * tab, the phone's home screen), and once more as it is closed, with a message the browser still delivers after the
 * page has gone. The later place wins on the server, so saying the same place twice changes nothing.
 */
export function saveOnLeaving(writer: Pick<ReturnType<typeof bindReadingProgress>, 'flush' | 'unsaved'>, manifest: ReadingSession['manifest'],
  api: Partial<Pick<HttpLocalApi, 'farewell'>>, page: Pick<Window, 'addEventListener' | 'removeEventListener' | 'document'> | undefined = globalThis.window): () => void {
  if (!page?.document) return () => {};
  const document = page.document;
  const hidden = () => {if (document.visibilityState === 'hidden') void writer.flush();};
  const closing = () => {
    const place = writer.unsaved();
    if (place) api.farewell?.(serverPath('PUT /v1/items/{id}/state', {id: manifest.itemId}), 'PUT', {position: readingPlacePosition(place, manifest)});
  };
  document.addEventListener('visibilitychange', hidden);
  page.addEventListener('pagehide', closing);
  return () => {document.removeEventListener('visibilitychange', hidden); page.removeEventListener('pagehide', closing);};
}
