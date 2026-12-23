import {BrowseQueryBuilder, type BrowseCapabilities, type BrowseNode, type BrowseResult, type BrowseSortSelection, type BrowseWholeSelection, type BrowseWholeSelectionUnavailable} from './browse.ts';
import type {FetchPage} from './collections/windowed.ts';
import type {ContentEntry} from './library-content.ts';
import {countItems, entriesFromItems, entryFromPerson, entryKindOf, readFacet, readItems, readSelectionCounts} from './items.ts';
import {wholeSelectionFromCounts, type CatalogueSelectionPorts, type SelectionCountRow} from './catalogue-offers.ts';
import {callServer} from './query/server-api.ts';
import {selectionCapabilities, selectionKinds, selectionKindHasBulkFields} from './selection-model/capabilities.ts';
import type {SelectionKind} from './selection-model/types.ts';
import {genreEntry, libraryItemQuery} from './library-browse.ts';
import {linkAbortSignals} from './abort-lifetime.ts';
import {rememberFilterNames} from './filter-value-names.ts';
import {isStaleAnswer} from './freshness-actions.ts';
import {countHomeRow, homeRowSource, readHomeRowFacet, readHomeRowPage} from './home-row-browse.ts';

/** One applied Browse query: what every page, count, facet read and saved view is built from.
 * `nodes` holds the fixed source filter followed by the viewer's own predicates. */
export type BrowseSessionQuery = Readonly<{
  libraryId: string;
  pivot: string;
  capabilities: BrowseCapabilities;
  nodes: readonly BrowseNode[];
  sorts: readonly BrowseSortSelection[];
  homeRowId?: string;
}>;

/** The canonical builder for a query; callers add the limit and range they need. */
export function browseSessionBuilder(query: BrowseSessionQuery): BrowseQueryBuilder {
  const builder = new BrowseQueryBuilder(query.capabilities, query.pivot);
  for (const node of query.nodes) builder.add(node);
  for (const sort of query.sorts) builder.sort(sort.field, sort.direction, sort.seed);
  return builder;
}

/** A browse page is one library's scope; entity entries (show, album, artist) can omit their
 * library even though every destination needs it. Fill only what the server left absent. */
export function withLibraryScope(page: BrowseResult, libraryId: string): BrowseResult {
  if (!libraryId) return page;
  let changed = false;
  const entries = page.entries.map(entry => {
    if (entry.libraryId) return entry;
    changed = true;
    return Object.freeze({...entry, libraryId});
  });
  return changed ? Object.freeze({...page, entries: Object.freeze(entries)}) : page;
}

/** The session was retired (a new query, a closed scope); its late answers are not anyone's. */
export const browseSessionClosed = (): Error => Object.assign(new Error('browse-scope-closed'), {name: 'AbortError'});
/** The server no longer knows where this list had got to: read it again from the top. */
export const browseListMoved = (): Error => Object.assign(new Error('browse-list-moved'), {code: 'stale_continuation', retry: 'after_refresh'});
/** An answer that says this list is gone for this viewer, or that its place was lost: not a passing failure. */
const ended = (error: unknown): boolean => isStaleAnswer(error)
  || typeof error === 'object' && error !== null && ('code' in error && error.code === 'cursor_expired'
    || 'status' in error && typeof error.status === 'number' && [401, 403, 404].includes(error.status));

export type BrowseSessionOptions<T> = Readonly<{
  query: BrowseSessionQuery;
  request: (path: string, method: string, body: unknown, signal: AbortSignal) => Promise<unknown>;
  /** The owning screen is still open for this viewer. */
  current: () => boolean;
  /** What the collection holds for each entry (the entry itself, or a membership row). */
  item: (entry: ContentEntry, page: BrowseResult, index: number) => T;
  /** The first page arrived: the list has answered. The value names this reading of the list and nothing else. */
  onRevision?: (revision: string) => void;
  /** The applied filter and its exact count, for selecting everything in this view. */
  onWhole?: (whole: BrowseWholeSelection) => void;
  onWholeUnavailable?: (value: BrowseWholeSelectionUnavailable | undefined) => void;
  /** The actions this screen can carry out for picked titles: the same ports it passes readCatalogueSelectionItem. With
   * them, the whole selection is the server's exact count of the list (GET /v1/items/selection), read when the screen
   * calls requestWholeSelection, with each action counted as every title picked alone would be granted it, so the
   * selection model accepts every window. Without them, the whole selection is estimated from the list's length. */
  selectionPorts?: CatalogueSelectionPorts;
  onPage?: (page: BrowseResult) => void;
  /** The list's exact length, or where each letter starts: each comes from its own request, after the first page is already shown. */
  onFacts?: (facts: Readonly<{total?: number; positionIndex?: Readonly<Record<string, number>>}>) => void;
  /** The list ended under this query. Later pages refuse until a new session. */
  onStale?: (error: unknown) => void;
}>;

let readings = 0;
/** The entry each collection item was made from, so a session can own an item kept from the reading it replaced. */
const entryOf = new WeakMap<object, ContentEntry>();

/** One applied query's page source, shared by web Browse and the native library.
 * Each query gets its own session: a new filter, sort or opening retires the old one,
 * so a late page can never land on the query that replaced it.
 *
 * The screens ask by position: the page after one already read follows its cursor, and any other
 * position is opened directly. */
export class BrowseSession<T> {
  readonly query: BrowseSessionQuery;
  private readonly options: BrowseSessionOptions<T>;
  private pinned?: string;
  private ended = false;
  private retired = false;
  private life = new AbortController();
  private entries = new WeakSet<ContentEntry>();
  /** Where each page starts: position to cursor. Position 0 needs none. */
  private cursors = new Map<number, string>([[0, '']]);
  private total?: number;
  private whole?: BrowseWholeSelection;
  private exactWhole?: Promise<BrowseWholeSelection | undefined>;
  /** Raised by each forget: a read begun before it answers nothing. */
  private wholeGeneration = 0;
  /** Requests made before the first page named this reading; answered by the read it starts. */
  private wholeWaiters: ((whole: BrowseWholeSelection | undefined) => void)[] = [];
  private wantWhole = false;
  private wholeSource?: Readonly<{api: Parameters<typeof readSelectionCounts>[0]; list: Parameters<typeof readSelectionCounts>[1]}>;
  private counting?: Promise<void>;
  private lettering?: Promise<void>;
  private letters?: Readonly<Record<string, number>>;
  /** One walk at a time, so two pages never race for the same cursor. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(options: BrowseSessionOptions<T>) {
    this.options = options;
    this.query = options.query;
  }
  private live(): boolean {return !this.retired && !this.ended && this.options.current();}
  /** Names this reading of the list, once its first page has replied. */
  get revision(): string | undefined {return this.live() ? this.pinned : undefined;}
  get stale(): boolean {return this.ended;}
  wholeSelection(): BrowseWholeSelection | undefined {return this.live() ? this.whole : undefined;}
  wholeSelectionUnavailable(): BrowseWholeSelectionUnavailable | undefined {return undefined;}
  /** The entry arrived in one of this query's pages, and the query is still current. */
  owns(entry: ContentEntry): boolean {return this.live() && this.entries.has(entry);}
  retire(): void {this.retired = true; this.life.abort(); this.entries = new WeakSet(); this.answerWaiters(undefined);}
  /** The list changed under the selection (a write, a retry, a window the model refused): drop the whole selection. A
   * read still on its way is ignored, and when someone is selecting the exact counts are read again at once. */
  forgetWholeSelection(): void {
    this.whole = undefined; this.exactWhole = undefined; this.wholeGeneration++;
    if (this.wantWhole) this.readWhole();
  }
  private answerWaiters(whole: BrowseWholeSelection | undefined): void {
    for (const resolve of this.wholeWaiters.splice(0)) resolve(whole);
  }
  private publishWhole(): void {
    if (this.options.selectionPorts) return; // the exact whole selection is published by readWhole
    if (!this.live() || !this.pinned || this.total === undefined || this.total < 1 || this.query.homeRowId || this.query.libraryId === '*' || ['authors', 'genres'].includes(this.query.pivot) || this.whole?.total === this.total) return;
    const list = libraryItemQuery({id: this.query.libraryId, kind: this.query.capabilities?.library?.kind}, this.query.pivot, this.query.nodes, []);
    const kind = ({track: 'song', audiobook: 'book', series: 'book_series', book: 'ebook'} as Record<string, string>)[String(list.kind)] ?? String(list.kind);
    if (!selectionKinds.includes(kind as SelectionKind)) return;
    const playable = ['movie', 'show', 'season', 'episode', 'album', 'artist', 'song', 'book', 'audiobook_file'].includes(kind);
    const capabilities = selectionCapabilities(kind as SelectionKind, {play: playable, queue: playable, playlist: true, collection: true,
      myList: true, watched: true, edit: selectionKindHasBulkFields(kind as SelectionKind), refresh: true});
    const total = this.total, filter = this.query.nodes.length === 0 ? null : this.query.nodes.length === 1 ? this.query.nodes[0]! : {variant: 'group' as const, all: this.query.nodes};
    this.whole = Object.freeze({libraryId: this.query.libraryId, pivot: this.query.pivot, filter, sort: this.query.sorts, catalogRevision: this.pinned, total,
      types: Object.freeze([{kind, count: total, capabilities: Object.freeze(Object.fromEntries(Object.entries(capabilities).map(([name, enabled]) => [name, enabled ? total : 0]))) as BrowseWholeSelection['types'][number]['capabilities'],
        libraries: Object.freeze([{libraryId: this.query.libraryId, count: total}])}])});
    this.options.onWhole?.(this.whole);
  }
  /** Someone is selecting: the exact whole selection, for a screen that gave its ports, read once per session (and again
   * after a forget). It reads the whole list on the server, so it waits for this, not for the first page. The answer is
   * the selection, also announced by onWhole, or undefined where Select all is not offered: a list of a kind no one can
   * pick (series, books, comics), an empty list, a Home row, every library at once, or a read that failed (ask again).
   * If the model refuses a window because a title changed since (a file went missing), forget and ask again. */
  requestWholeSelection(): Promise<BrowseWholeSelection | undefined> {
    if (!this.options.selectionPorts) return Promise.resolve(this.wholeSelection());
    if (!this.wholeApplies()) return Promise.resolve(undefined);
    this.wantWhole = true;
    this.readWhole();
    return this.exactWhole ?? new Promise(resolve => this.wholeWaiters.push(resolve));
  }
  private wholeApplies(): boolean {
    return this.live() && !this.query.homeRowId && this.query.libraryId !== '*' && !['authors', 'genres'].includes(this.query.pivot);
  }
  private readWhole(): void {
    const ports = this.options.selectionPorts, source = this.wholeSource, pinned = this.pinned;
    if (!ports || !source || !this.wantWhole || !pinned || this.exactWhole || !this.wholeApplies()) return;
    const generation = this.wholeGeneration;
    const read = readSelectionCounts(source.api, source.list, this.life.signal).then(answer => {
      if (generation !== this.wholeGeneration || !this.live()) return undefined;
      const rows: SelectionCountRow[] = [];
      for (const row of answer.kinds) {
        const kind = entryKindOf(row.kind);
        if (!kind) return undefined;
        rows.push({kind: kind as SelectionCountRow['kind'], count: row.count, available: row.available});
      }
      const nodes = this.query.nodes, filter = nodes.length === 0 ? null : nodes.length === 1 ? nodes[0]! : {variant: 'group' as const, all: nodes};
      const whole = wholeSelectionFromCounts(rows, {libraryId: this.query.libraryId, pivot: this.query.pivot, filter, sort: this.query.sorts, catalogRevision: pinned}, ports);
      if (whole) {
        this.whole = whole;
        this.options.onWhole?.(whole);
      }
      return whole;
    }).catch(() => {
      // A failed read (or a malformed answer) leaves Select all to the next request.
      if (generation === this.wholeGeneration && this.exactWhole === read) this.exactWhole = undefined;
      return undefined;
    });
    this.exactWhole = read;
    void read.then(whole => {if (generation === this.wholeGeneration) this.answerWaiters(whole);});
  }
  private end(error: unknown): void {
    if (this.retired || this.ended) return;
    this.ended = true; this.life.abort(); this.entries = new WeakSet(); this.answerWaiters(undefined);
    this.options.onStale?.(error);
  }
  fetchPage: FetchPage<T> = Object.assign((start: number, count: number, signal: AbortSignal) => {
    const run = this.queue.then(() => this.read(start, count, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }, {
    // This session answered the same title; the list goes on showing the object it already had, and
    // `owns` answers for the object shown.
    kept: (item: T) => {
      const entry = typeof item === 'object' && item !== null ? entryOf.get(item) : undefined;
      if (entry && this.live()) this.entries.add(entry);
    },
  });
  private async read(start: number, count: number, signal: AbortSignal) {
    if (this.retired || !this.options.current()) throw browseSessionClosed();
    if (this.ended) throw browseListMoved();
    const lifetime = linkAbortSignals([signal, this.life.signal]), active = lifetime.signal;
    const api = {request: <R>(path: string, method = 'GET', body?: unknown, input?: AbortSignal) => this.options.request(path, method, body, input ?? active) as Promise<R>};
    if (this.query.pivot === 'authors' || this.query.pivot === 'genres') {
      try {return await (this.query.pivot === 'authors' ? this.readAuthors(api, start, count, signal, active) : this.readGenres(api, start, count, signal, active));}
      catch (error) {if (!this.retired && this.options.current() && !signal.aborted && ended(error)) this.end(error); throw error;}
      finally {lifetime.dispose();}
    }
    try {
      const {libraryId, homeRowId, nodes, sorts} = this.query;
      const home = homeRowId ? homeRowSource(homeRowId, libraryId === '*' ? undefined : libraryId, nodes, sorts) : undefined;
      const list = home ? undefined : libraryItemQuery({id: libraryId, kind: this.query.capabilities?.library?.kind}, this.query.pivot, nodes, sorts);
      // The count is its own request and no page waits for it; until it answers the list is "at least this long".
      if (list) this.wholeSource ??= {api, list};
      this.counting ??= (home ? countHomeRow(api, home, this.life.signal) : countItems(api, list!, this.life.signal))
        .then(total => {if (total !== undefined) {this.total = total; if (this.live()) {this.options.onFacts?.({total});this.publishWhole();}}}, () => undefined);
      // The letter rail, for a list in title order: each first letter and how many titles begin with it.
      const title = this.query.sorts[0]?.field === 'title' ? this.query.sorts[0] : undefined;
      if (title && (!home || nodes.every(node => 'field' in node && node.field === 'library'))) this.lettering ??=
        (home ? readHomeRowFacet(api, home, 'letter', this.life.signal) : readFacet(api, 'letter', list!, this.life.signal))
        .then(facet => {
          const counts = title.direction === 'desc' ? [...facet.values].reverse() : facet.values, letters: Record<string, number> = {};
          let position = 0;
          for (const letter of counts) {letters[letter.value] = position; position += letter.count;}
          this.letters = letters;
          if (this.live()) this.options.onFacts?.({positionIndex: letters});
        }).catch(() => undefined);
      // The next page follows its cursor; anywhere else (a scroll bar, a letter) opens the list at that position.
      const cursor = this.cursors.get(start);
      const range = cursor ? {cursor, limit: count} : {at: start, limit: count};
      if (home) {
        const page = await readHomeRowPage(api, home, range, active);
        if (!this.live() || signal.aborted) throw browseSessionClosed();
        return this.answer(page.entries, start, start + page.entries.length, page.nextCursor, signal);
      }
      const page = await readItems(api, list!, range, active);
      if (this.retired || !this.options.current() || signal.aborted) throw browseSessionClosed();
      return this.answer(entriesFromItems(page.items, this.query.libraryId), start, start + page.items.length, page.nextCursor, signal);
    } catch (error) {
      if (!this.retired && this.options.current() && !signal.aborted && ended(error)) this.end(error);
      throw error;
    } finally {lifetime.dispose();}
  }
  /** An audiobook library's Authors tab: the library's authors by name, from its people list. The
   * list pages by cursor only, so a position past the pages read is reached by reading on to it. */
  private async readAuthors(api: Parameters<typeof readItems>[0], start: number, count: number, signal: AbortSignal, active: AbortSignal) {
    const read = (cursor: string) => callServer(api, 'GET /v1/people', {query: {library: this.query.libraryId, role: 'author', limit: count,
      ...(cursor ? {cursor} : {}), ...(this.total === undefined ? {total: true} : {})}, signal: active});
    let at = Math.max(...[...this.cursors.keys()].filter(position => position <= start));
    let page = await read(this.cursors.get(at) ?? '');
    for (let walked = 0; at + page.items.length <= start && page.nextCursor && page.items.length && walked < 100; walked++) {
      at += page.items.length;
      this.cursors.set(at, page.nextCursor);
      page = await read(page.nextCursor);
    }
    if (typeof page.total === 'number') {this.total = page.total; if (this.live()) this.options.onFacts?.({total: page.total});}
    // A position inside the page read is the rest of that page; the page's next cursor is where it ends.
    const people = page.items.slice(Math.max(0, start - at));
    const entries = people.flatMap(person => {const entry = entryFromPerson(person, this.query.libraryId, 'author'); return entry ? [entry] : [];});
    // A filter opened from an author shows their name, not their id.
    rememberFilterNames(entries.map(entry => ({value: entry.id, label: entry.title})));
    if (this.retired || !this.options.current() || signal.aborted) throw browseSessionClosed();
    return this.answer(entries, start, start + people.length, page.nextCursor, signal);
  }
  /** A music library's Genres tab: every genre of the library the profile may see, by name, read whole
   * (the server lists at most 200) and handed out a page at a time. */
  private async readGenres(api: Parameters<typeof readItems>[0], start: number, count: number, signal: AbortSignal, active: AbortSignal) {
    const answer = await callServer(api, 'GET /v1/genres', {query: {library: this.query.libraryId}, signal: active});
    const all = (answer?.genres ?? []).flatMap(genre => {const entry = genreEntry(genre, this.query.libraryId); return entry ? [entry] : [];});
    if (this.query.sorts[0]?.direction === 'desc') all.reverse();
    this.total = all.length;
    if (this.retired || !this.options.current() || signal.aborted) throw browseSessionClosed();
    return this.answer(all.slice(start, start + count), start, Math.min(all.length, start + count), undefined, signal);
  }
  /** One page as the screens take it, with what is known of the list's length. */
  private answer(entries: readonly ContentEntry[], start: number, end: number, nextCursor: string | undefined, signal: AbortSignal) {
    if (nextCursor && end > start) this.cursors.set(end, nextCursor);
    const counted = this.total ?? (nextCursor ? undefined : end), total = counted ?? end + 1;
    const result: BrowseResult = Object.freeze({pivot: this.query.pivot, applied: {query: null, sort: this.query.sorts, seek: null}, entries,
      pageInfo: {start, total, totalIsLowerBound: counted === undefined, revision: this.pinned ?? '', hasMore: !!nextCursor, nextCursor: nextCursor ?? ''}, positionIndex: []});
    const first = this.pinned === undefined;
    this.pinned ??= 'reading-' + ++readings;
    for (const entry of entries) this.entries.add(entry);
    if (first) {this.options.onRevision?.(this.pinned); this.readWhole();}
    if (counted !== undefined) {this.total = counted;this.publishWhole();}
    this.options.onPage?.(result);
    if (!this.live() || signal.aborted) throw browseSessionClosed();
    const items = entries.map((entry, index) => {
      const item = this.options.item(entry, result, index);
      if (typeof item === 'object' && item !== null) entryOf.set(item, entry);
      return item;
    });
    return {items, total, ...(counted === undefined ? {totalIsLowerBound: true} : {}), positionIndex: this.letters ?? {}};
  }
}
