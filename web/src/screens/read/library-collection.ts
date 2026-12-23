import {ReadingError, type ReadingClient, type ReadingPeriodicalType, type ReadingPeriodicalGroup, type ReadingPeriodicalIssue, type ReadingYearChoice, type ReadingDayChoice, type ReadingSeriesOverview} from '@portico/client-core';
import {createWindowedCollection} from '@core/collections/windowed.ts';

export type ReadingLibraryItem = Awaited<ReturnType<ReadingClient['list']>>['items'][number];
export type ReadingContinueItem = Awaited<ReturnType<ReadingClient['continue']>>['items'][number];
const pageSize = 60;

/** Cursor breadcrumbs contain no media models. The existing sparse collection
 * alone owns resident rows (six pages); scrolling never scans the library. */
export function createReadingCollection(client: ReadingClient, libraryId: string) {
  return cursorCollection<ReadingLibraryItem>(libraryId, item => item.id, item => item.libraryId,
    (cursor, limit, signal) => client.list({libraryId, cursor, limit}, signal));
}

/** Server-issued series identity and signed cursors define membership and order.
 * Reuse the bounded collection; never sort a generic browse result or derive an id
 * from a label. No progress, numbering or page-count facts are added here. */
export function createReadingSeriesCollection(client: ReadingClient, libraryId: string, seriesId: string) {
  let overview: ReadingSeriesOverview | undefined, disposed = false;
  const listeners = new Set<() => void>(), metadata = new WeakMap<object, ReadingSeriesOverview | undefined>();
  const pages = cursorCollection<ReadingLibraryItem>(libraryId, item => item.id, item => item.libraryId,
    async (cursor, limit, signal) => {
      const page = await client.series(libraryId, seriesId, {cursor, limit}, signal);
      if (!disposed && !signal.aborted) metadata.set(page, page.overview);
      return page;
    }, page => {
      const next = metadata.get(page);
      if (overview && next && (overview.id !== next.id || overview.title !== next.title || overview.total !== next.total)) throw new ReadingError('invalid_document');
      overview = next; for (const listener of [...listeners]) listener();
    });
  return {...pages, overview: {getSnapshot: () => overview, subscribe: (listener: () => void) => {
    if (!disposed) listeners.add(listener);
    return () => {listeners.delete(listener);};
  }}, dispose() {disposed = true; overview = undefined; for (const listener of [...listeners]) listener(); listeners.clear(); pages.dispose();}};
}

export function createReadingPeriodicalGroupsCollection(client: ReadingClient, libraryId: string, kind: ReadingPeriodicalType) {
  return cursorCollection<ReadingPeriodicalGroup>(libraryId, group => group.id, group => group.latest.item.libraryId,
    async (cursor, limit, signal) => {
      const page = await client.periodicalGroups(libraryId, kind, {cursor, limit}, signal);
      return {items: page.groups, nextCursor: page.nextCursor};
    });
}
export function createReadingPeriodicalIssuesCollection(client: ReadingClient, libraryId: string, seriesId: string, kind: ReadingPeriodicalType, issueDate?: string, year?: string, onYears?: (choices: readonly ReadingYearChoice[]) => void, month?: string, onDays?: (month: string | undefined, choices: readonly ReadingDayChoice[], latestDate?: string) => void) {
  return cursorCollection<ReadingPeriodicalIssue>(libraryId, issue => issue.item.id, issue => issue.item.libraryId,
    async (cursor, limit, signal) => {
      const page = await client.periodicalIssues(libraryId, seriesId, kind, {cursor, limit, issueDate, year, month}, signal);
      if (!signal.aborted) {onYears?.(page.yearChoices); onDays?.(page.calendarMonth, page.dayChoices, cursor === undefined ? page.items[0]?.issueDate : undefined);}
      return page;
    });
}

/** The canonical recent index already selects the actual progressed version.
 * Keep its observed/CAS/stale/location facts intact; never Prepare every row. */
export function createReadingContinueCollection(client: ReadingClient, libraryId?: string) {
  return cursorCollection<ReadingContinueItem>(libraryId, row => row.item.id, row => row.item.libraryId,
    (cursor, limit, signal) => client.continue({libraryId, cursor, limit}, signal));
}

function cursorCollection<T>(libraryId: string | undefined, keyOf: (item: T) => string, libraryOf: (item: T) => string,
  fetch: (cursor: string | undefined, limit: number, signal: AbortSignal) => Promise<Readonly<{items: readonly T[]; nextCursor?: string}>>,
  accept?: (page: Readonly<{items: readonly T[]; nextCursor?: string}>) => void) {
  let disposed = false;
  let source = cursorSource<T>(libraryId, libraryOf, fetch, () => disposed, accept);
  const rows = createWindowedCollection<T>({pageSize, maxResidentPages: 6, maxConcurrent: 2, prefetchPages: 1, keyOf, fetchPage: source.fetchPage});
  let first = 0;
  const collection: typeof rows = {...rows, ensureRange(from, to) {first = Math.max(0, from); rows.ensureRange(from, to);}};
  /** Reads the rows on screen again and changes them in place, once `settle` says the person's input has paused. A read
   * that fails rejects and leaves the rows as they are. */
  const refresh = (settle?: () => Promise<void>): Promise<void> => {
    if (disposed) return Promise.resolve();
    const next = cursorSource<T>(libraryId, libraryOf, fetch, () => disposed, accept, source.known(), rows.pageOf(first) * pageSize);
    return rows.revalidate({fetchPage: next.fetchPage, hold: async () => {await settle?.(); source = next;}});
  };
  return Object.freeze({collection, refresh, dispose() {if (disposed) return; disposed = true; rows.dispose(); source.wake();}});
}

/** One reading of the list, page by page along the server's cursors. A list read again (`known`: the cursors of the
 * reading before) begins at the cursor of the page on screen (`from`), so it never walks a long library from its beginning. */
function cursorSource<T>(libraryId: string | undefined, libraryOf: (item: T) => string,
  fetch: (cursor: string | undefined, limit: number, signal: AbortSignal) => Promise<Readonly<{items: readonly T[]; nextCursor?: string}>>, isDisposed: () => boolean,
  accept?: (page: Readonly<{items: readonly T[]; nextCursor?: string}>) => void, known: ReadonlyMap<number, string | undefined> = new Map([[0, undefined]]), from = 0) {
  const cursors = new Map([...known].filter(([at]) => at <= from));
  const waiting = new Map<number, Set<() => void>>();
  let ended: number | undefined, frontier = Math.max(...cursors.keys()), lowerBound = 0;
  const wake = () => {for (const listeners of waiting.values()) for (const listener of [...listeners]) listener();};
  const cursor = async (start: number, signal: AbortSignal) => {
    if (start > frontier + pageSize * 2) {
      if (known.has(start)) return known.get(start);
      throw new ReadingError('invalid_cursor');
    }
    if (!cursors.has(start) && (ended === undefined || start < ended)) await new Promise<void>((resolve, reject) => {
      const listeners = waiting.get(start) ?? new Set<() => void>(); waiting.set(start, listeners);
      const release = () => {listeners.delete(check); if (!listeners.size) waiting.delete(start); signal.removeEventListener('abort', check);};
      const check = () => {
        if (isDisposed() || signal.aborted) {release(); reject(new ReadingError('cancelled'));}
        else if (cursors.has(start) || ended !== undefined && start >= ended) {release(); resolve();}
      };
      listeners.add(check); signal.addEventListener('abort', check, {once: true}); check();
    });
    if (isDisposed() || signal.aborted) throw new ReadingError('cancelled');
    return cursors.get(start);
  };
  return {
    wake,
    known: (): ReadonlyMap<number, string | undefined> => new Map(cursors),
    async fetchPage(start: number, count: number, signal: AbortSignal) {
      let next = await cursor(start, signal);
      if (ended !== undefined && start >= ended) return {items: [], total: ended};
      // The server stops a page early when its text would pass the byte budget and gives a
      // cursor from the last item it kept. Read on from there until this page's slots are full,
      // so positions stay exact and no item is skipped.
      const items: T[] = [], used = new Set([...cursors].filter(([at]) => at <= start).map(([, held]) => held));
      let response: Readonly<{items: readonly T[]; nextCursor?: string}>;
      for (;;) {
        response = await fetch(next, count - items.length, signal);
        if (isDisposed() || signal.aborted) throw new ReadingError('cancelled');
        if (libraryId !== undefined && response.items.some(item => libraryOf(item) !== libraryId) || response.items.length > count - items.length
          || response.nextCursor && (used.has(response.nextCursor) || items.length + response.items.length < count && !response.items.length))
          throw new ReadingError('invalid_document');
        accept?.(response);
        items.push(...response.items);
        if (!response.nextCursor || items.length >= count) break;
        used.add(response.nextCursor); next = response.nextCursor;
      }
      response = {items, ...(response.nextCursor ? {nextCursor: response.nextCursor} : {})};
      if (response.nextCursor) {
        cursors.set(start + count, response.nextCursor); frontier = Math.max(frontier, start + count);
        lowerBound = Math.max(lowerBound, start + response.items.length + 1);
      } else {ended = start + response.items.length;}
      wake();
      return {items: response.items, total: ended ?? lowerBound, totalIsLowerBound: ended === undefined};
    },
  };
}
